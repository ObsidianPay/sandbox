// Obsidian Pay Sandbox: test copies of the Payments API (Orion) and the Obsidian Pay API
// (ObsidianCore) in one small process, plus the checkout page the web SDK sends customers to.
// Node 22+, no dependencies. Run it as a server, or import `handler` on serverless hosting.
import { createServer } from "node:http";

import { registerCore } from "./core.mjs";
import { cors, createRouter, HttpError, parseBody, rateLimiter, readBody, send } from "./http.mjs";
import { checkoutPage, consolePage, messagePage } from "./pages.mjs";
import { newMerchant, registerPayments } from "./payments.mjs";
import { redisFromEnv } from "./redis.mjs";
import { createStore } from "./store.mjs";
import { checkWebhookUrl, createWebhooks } from "./webhooks.mjs";

const PORT = Number(process.env.PORT || 5600);
const VERCEL_HOST = process.env.VERCEL_ENV === "production" ? process.env.VERCEL_PROJECT_PRODUCTION_URL : process.env.VERCEL_URL;
const PUBLIC_URL = (process.env.PUBLIC_URL || (VERCEL_HOST ? `https://${VERCEL_HOST}` : `http://localhost:${PORT}`)).replace(/\/$/, "");
const ALLOW_PRIVATE_WEBHOOKS = process.env.ALLOW_PRIVATE_WEBHOOKS === "1";
const redis = redisFromEnv();
// Without shared storage, serverless instances would each have their own payments and sign-ins.
if (process.env.VERCEL && !redis) throw new Error("Set KV_REST_API_URL and KV_REST_API_TOKEN: the sandbox needs Redis on Vercel.");
const store = createStore(process.env.DATA_FILE || null, redis);
const { data } = store;

// The shared merchant whose keys are published, plus any fixed merchants from SANDBOX_MERCHANTS
// (a JSON array of { merchant_id, name, api_key, publishable_key, signing_key, webhook_url }).
const SHARED_KEYS = {
  merchant_id: "merchant_sandbox_shared",
  api_key: "snd_shared_sandbox_key",
  publishable_key: "pk_snd_shared_sandbox_key",
  signing_key: "whsec_shared_sandbox_signing_key",
};
const FIXED_MERCHANTS = JSON.parse(process.env.SANDBOX_MERCHANTS || "[]");
function seedMerchants() {
  if (!data.merchants[SHARED_KEYS.merchant_id]) newMerchant(store, { name: "Sandbox Shared Store", keys: SHARED_KEYS });
  for (const m of FIXED_MERCHANTS) {
    const existing = data.merchants[m.merchant_id];
    if (!existing) newMerchant(store, { name: m.name, webhook_url: m.webhook_url, return_url: m.return_url, keys: m });
    else if (Object.entries(m).some(([k, v]) => existing[k] !== v)) {
      Object.assign(existing, m);
      store.touch();
    }
  }
}

const router = createRouter();
const webhooks = createWebhooks({ store, allowPrivate: ALLOW_PRIVATE_WEBHOOKS });
const payments = registerPayments(router, { store, webhooks, publicUrl: PUBLIC_URL });
const core = registerCore(router, { store });

/** Seeds what's missing and does whatever has come due. */
function tick() {
  seedMerchants();
  core.tick();
  payments.tick();
  if (store.shared) webhooks.tick();
}
if (!store.shared) {
  tick();
  setInterval(tick, 1_000).unref();
}

// ---- the console ------------------------------------------------------------------------------
router.get("/", () => consolePage({ publicUrl: PUBLIC_URL, shared: data.merchants[SHARED_KEYS.merchant_id] }));
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240"><polygon points="120,120 120,20 206.6,70" fill="#7e1dfb"/><polygon points="120,120 206.6,70 206.6,170" fill="#a266fc"/><polygon points="120,120 206.6,170 120,220" fill="#5b13c0"/><polygon points="120,120 120,220 33.4,170" fill="#7e1dfb"/><polygon points="120,120 33.4,170 33.4,70" fill="#5b13c0"/><polygon points="120,120 33.4,70 120,20" fill="#a266fc"/></svg>`;
router.get("/favicon.ico", () => ({ raw: FAVICON, type: "image/svg+xml" }));
router.get("/health", () => ({ ok: true, payments: Object.keys(data.payments).length, users: Object.keys(data.users).length }));

/** New test keys. JSON in, JSON out; a form post gets the console back with the keys on it. */
router.post("/sandbox/merchants", async ({ req, body }) => {
  const name = String(body.name || "").trim().slice(0, 60) || "Sandbox merchant";
  for (const field of ["webhook_url", "return_url"]) {
    if (!body[field]) continue;
    const problem = field === "webhook_url" ? await checkWebhookUrl(body[field], ALLOW_PRIVATE_WEBHOOKS) : null;
    if (problem) throw new HttpError(400, { error: { type: "invalid_request", code: "IR_06", message: problem } });
  }
  const m = newMerchant(store, { name, webhook_url: body.webhook_url || null, return_url: body.return_url || null });
  const result = { merchant_id: m.merchant_id, name: m.name, api_key: m.api_key, publishable_key: m.publishable_key, signing_key: m.signing_key, webhook_url: m.webhook_url };
  if (String(req.headers["content-type"] || "").includes("application/json")) return result;
  return consolePage({ publicUrl: PUBLIC_URL, shared: data.merchants[SHARED_KEYS.merchant_id], created: result });
});

/** Change your merchant's webhook, signed in with its secret key. */
router.post("/sandbox/merchant", async ({ req, body }) => {
  const m = Object.values(data.merchants).find((x) => x.api_key === req.headers["api-key"]);
  if (!m || m.merchant_id === SHARED_KEYS.merchant_id) {
    throw new HttpError(401, { error: { type: "invalid_request", code: "IR_01", message: "Use your own merchant's secret API key." } });
  }
  if (body.webhook_url) {
    const problem = await checkWebhookUrl(body.webhook_url, ALLOW_PRIVATE_WEBHOOKS);
    if (problem) throw new HttpError(400, { error: { type: "invalid_request", code: "IR_06", message: problem } });
  }
  for (const k of ["webhook_url", "webhook_username", "webhook_password", "return_url", "name"]) if (k in body) m[k] = body[k] || null;
  store.touch();
  return { merchant_id: m.merchant_id, name: m.name, webhook_url: m.webhook_url, return_url: m.return_url };
});

// ---- the checkout page the SDK redirects to -------------------------------------------------------
function checkoutFor(params, query) {
  const p = data.payments[params.id];
  if (!p || p.session_id !== query.s) return { missing: true };
  return { p, merchant: data.merchants[p.merchant_id] };
}
router.get("/checkout/pay/:id", ({ params, query }) => {
  const { p, merchant, missing } = checkoutFor(params, query);
  if (missing) return messagePage("This payment link isn't valid", "Go back to the store and start the payment again.");
  if (p.status !== "requires_customer_action") return { redirect: payments.returnUrl(p) };
  return checkoutPage({ payment: p, merchant });
});
router.post("/checkout/pay/:id", ({ params, query, body }) => {
  const { p, merchant, missing } = checkoutFor(params, query);
  if (missing) return messagePage("This payment link isn't valid", "Go back to the store and start the payment again.");
  if (p.status === "requires_customer_action") {
    if (body.action === "cancel") payments.settle(p, "card_not_verified");
    else {
      if (!String(body.card_number || "").trim() || !String(body.holder_name || "").trim()) {
        return checkoutPage({ payment: p, merchant, error: "Enter the card number and the name on the card." });
      }
      const code = String(body.code || "").trim();
      payments.settle(p, code === "123456" ? "succeeded" : code === "000000" ? "declined" : code === "999999" ? "expired" : "card_not_verified");
    }
  }
  return { redirect: payments.returnUrl(p) };
});

// ---- the server ----------------------------------------------------------------------------------------
const allowed = rateLimiter(Number(process.env.RATE_LIMIT_PER_MINUTE || 600));

export async function handler(req, res) {
  cors(req, res);
  if (req.method === "OPTIONS") return send(res, 204);
  const ip = String(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",")[0].trim();
  if (!allowed(ip)) return send(res, 429, { error: { type: "rate_limit", code: "RE_01", message: "Too many requests. Slow down a little." } });

  const url = new URL(req.url, PUBLIC_URL);
  const found = router.match(req.method, url.pathname);
  if (!found || found === "method") {
    const status = found === "method" ? 405 : 404;
    const body = url.pathname.startsWith("/api/v1")
      ? { type: "urn:ocs:error:core::not_found", title: "No such endpoint in the sandbox.", status }
      : { error: { type: "invalid_request", code: "IR_02", message: "Unrecognized request URL" } };
    return send(res, status, body);
  }
  const started = Date.now();
  try {
    const raw = ["POST", "PUT", "DELETE"].includes(req.method) ? await readBody(req) : "";
    const body = parseBody(raw, String(req.headers["content-type"] || ""));
    let result;
    try {
      result = await store.transaction(() => {
        if (store.shared) tick();
        return found.handler({ req, params: found.params, query: Object.fromEntries(url.searchParams), body });
      });
    } finally {
      // Before responding: a serverless instance may freeze once the response is out.
      if (store.shared) await webhooks.flush();
    }
    // Slow work, done with the data unlocked.
    if (result?.after) result = await result.after();
    if (result && typeof result === "object" && "raw" in result) {
      res.writeHead(200, { "Content-Type": result.type, "Cache-Control": "public, max-age=86400" });
      return res.end(result.raw);
    }
    if (result && typeof result === "object" && "redirect" in result && Object.keys(result).length === 1) {
      res.writeHead(303, { Location: result.redirect });
      return res.end();
    }
    send(res, result === null ? 204 : 200, result ?? undefined);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, e.body, e.headers);
    console.error("[sandbox]", req.method, url.pathname, e);
    send(res, 500, { error: { type: "server_error", code: "HE_00", message: "Something went wrong in the sandbox." } });
  } finally {
    if (process.env.LOG_REQUESTS === "1") console.log(`${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - started}ms`);
  }
}

if (!process.env.VERCEL) {
  createServer(handler).listen(PORT, () => {
    const where = store.shared ? "data in Redis" : process.env.DATA_FILE ? `data in ${process.env.DATA_FILE}` : "in memory";
    console.log(`[sandbox] ${PUBLIC_URL} (port ${PORT}, ${where})`);
  });
}
