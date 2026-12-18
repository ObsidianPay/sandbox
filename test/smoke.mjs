// End-to-end checks against a running sandbox: node test/smoke.mjs [base URL]
// Covers both APIs, the checkout page, signed returns and signed webhooks.
import { createHmac } from "node:crypto";
import { createServer } from "node:http";

const BASE = (process.argv[2] || "http://localhost:5600").replace(/\/$/, "");
let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond ? "" : ` ${extra}`}`);
  if (!cond) failures++;
};
async function call(method, path, { body, headers = {}, form } = {}) {
  const res = await fetch(BASE + path, {
    method,
    redirect: "manual",
    headers: { ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: form ? new URLSearchParams(form).toString() : body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html or empty */ }
  return { status: res.status, json, text, location: res.headers.get("location"), type: res.headers.get("content-type") };
}
const hmac = (key, s) => createHmac("sha512", key).update(s).digest("hex");

// A webhook receiver on a local port.
const received = [];
const sink = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c)).on("end", () => {
    received.push({ raw, sig: req.headers["x-webhook-signature-512"] });
    res.end("ok");
  });
}).listen(0);
const sinkUrl = `http://127.0.0.1:${sink.address().port}/hook`;

// ---- Obsidian Pay API --------------------------------------------------------------------------
{
  const login = await call("POST", "/api/v1/Users/login", { body: { email: "ana@sandbox.obsidianpay.bz", password: "sandbox-password" } });
  check("core: login", login.status === 200 && login.json.data.accessToken, login.text);
  const auth = { Authorization: `Bearer ${login.json.data.accessToken}` };
  // The user's ID is the access token's `sub`, as in production.
  const id = JSON.parse(Buffer.from(login.json.data.accessToken.split(".")[1], "base64url").toString()).sub;
  const bal = await call("GET", `/api/v1/Users/${id}/balance`, { headers: auth });
  check("core: balance in an envelope", bal.json?.success === true && bal.json.data.currency === "BZD", bal.text);
  const before = bal.json.data.availableBalance;
  const p2p = await call("POST", "/api/v1/Transaction/p2p", { headers: auth, body: { toAccountId: "ben", amount: 12.5, note: "lunch" } });
  check("core: p2p settles", p2p.json?.data?.state === "PROCESSED", p2p.text);
  const after = (await call("GET", `/api/v1/Users/${id}/balance`, { headers: auth })).json.data.availableBalance;
  check("core: balance went down", Math.abs(before - after - 12.5) < 0.001, `${before} -> ${after}`);
  const tooMuch = await call("POST", "/api/v1/Transaction/p2p", { headers: auth, body: { toAccountId: "ben", amount: 1e9 } });
  check("core: insufficient balance is a problem document", tooMuch.status === 400 && tooMuch.json?.type === "urn:ocs:error:core::kineto::initiate::fail" && tooMuch.type.includes("problem+json"), tooMuch.text);
  const esc = await call("POST", "/api/v1/Transaction/purchase", { headers: auth, body: { merchantId: "mer_meridian", amount: 20, useEscrow: true, gasTier: "Quick" } });
  check("core: escrowed purchase is held", esc.json?.data?.state === "PROCESSING", esc.text);
  const disp = await call("POST", `/api/v1/Transaction/${esc.json.data.referenceId}/dispute`, { headers: auth, body: { reason: "never arrived" } });
  check("core: dispute opens a case", disp.json?.data?.caseId, disp.text);
  const msg = await call("POST", `/api/v1/Dispute/${disp.json.data.caseId}/messages`, { headers: auth, body: { body: "Tracking says nothing shipped." } });
  check("core: dispute message", msg.json?.data?.body === "Tracking says nothing shipped.", msg.text);
  const hist = await call("GET", `/api/v1/Transaction/account/${id}?pageSize=5`, { headers: auth });
  check("core: history is paged", hist.json?.meta?.pageSize === 5 && hist.json.data.transactions.length > 0, hist.text);
  const cards = await call("GET", "/api/v1/cards", { headers: auth });
  const cardId = cards.json.data.cards[0].id;
  const card = await call("GET", `/api/v1/cards/${cardId}`, { headers: auth });
  const act = await call("POST", `/api/v1/cards/${cardId}/activate`, { headers: auth, body: { cardNumber: card.json.data.cardNumber } });
  check("core: card activates (or was active)", act.json?.data?.status === "ACTIVE" || act.status === 409, act.text);
  const online = await call("PUT", `/api/v1/cards/${cardId}/online`, { headers: auth, body: { enabled: true, mode: "CODE_ONLY", codeByEmail: true, codeByAuthenticator: true } });
  check("core: turning online on needs two-step first", online.status === 403 && online.json.type.endsWith("enrol::required") || online.json?.type?.endsWith("gatekeeper::required"), online.text);
  await call("POST", "/api/v1/Security/totp/enrol", { headers: auth });
  await call("POST", "/api/v1/Security/totp/enrol/confirm", { headers: auth, body: { code: "123456" } });
  const grant = await call("POST", "/api/v1/Security/totp/verify", { headers: auth, body: { code: "123456" } });
  const online2 = await call("PUT", `/api/v1/cards/${cardId}/online`, { headers: { ...auth, "X-Step-Up": grant.json.data.token }, body: { enabled: true, mode: "CODE_ONLY", codeByEmail: true, codeByAuthenticator: false } });
  check("core: with a step-up grant it works", online2.json?.data?.online?.enabled === true, online2.text);
  const paidByCard = await call("POST", "/api/v1/Transaction/purchase", { headers: auth, body: { merchantId: "mer_meridian", amount: 3, cardId } });
  const cardTx = await call("GET", `/api/v1/cards/${cardId}/transactions`, { headers: auth });
  check("core: a card's transactions list its purchase", paidByCard.json?.data?.referenceId &&
    cardTx.json?.data?.transactions?.some((t) => t.referenceId === paidByCard.json.data.referenceId && t.cardId === cardId), cardTx.text);
  await call("DELETE", "/api/v1/Security/totp", { headers: auth, body: { code: "123456" } });
  const noAuth = await call("GET", `/api/v1/Users/${id}`);
  check("core: no token is 401", noAuth.status === 401, noAuth.text);
  const reg = await call("POST", "/api/v1/Users/register", { body: { firstName: "Test", lastName: "Person", email: `t${Date.now()}@example.com`, phoneNumber: "+5016000009", username: `t${Date.now() % 1e6}`, password: "pw" } });
  check("core: register", reg.status === 200, reg.text);
  check("core: status", (await call("GET", "/api/v1/status")).json?.state === "UP");
}

// ---- Payments API ----------------------------------------------------------------------------------
{
  // A public deployment refuses webhooks to private addresses like this test's receiver: then
  // the webhook check is skipped.
  let keys = (await call("POST", "/sandbox/merchants", { body: { name: "Smoke Test Store", webhook_url: sinkUrl } })).json;
  const webhooksLocal = !!keys?.api_key;
  if (!webhooksLocal) keys = (await call("POST", "/sandbox/merchants", { body: { name: "Smoke Test Store" } })).json;
  check("payments: own keys", keys?.api_key?.startsWith("snd_"), JSON.stringify(keys));
  const sk = { "api-key": keys.api_key };
  const pk = { "api-key": keys.publishable_key };

  const flat = await call("POST", "/payments", { headers: sk, body: { amount: 500, currency: "BZD", billing: { line1: "x" } } });
  check("payments: flat billing refused", flat.status === 400, flat.text);
  const created = await call("POST", "/payments", {
    headers: sk,
    body: { amount: 1500, currency: "BZD", confirm: false, capture_method: "automatic", return_url: "https://shop.example/return?order=42",
      customer: { id: "cus_1", email: "a@example.com" }, order_details: [{ product_name: "Lamp", quantity: 1, amount: 1500 }], metadata: { order: "42" } },
  });
  const p = created.json;
  check("payments: created", p?.status === "requires_payment_method" && p.client_secret, created.text);

  const list = await call("GET", `/account/payment_methods?client_secret=${p.client_secret}`, { headers: pk });
  check("sdk: Pay with Obsidian offered", list.json?.payment_methods?.[0]?.payment_method_types?.[0]?.payment_method_type === "local_bank_redirect", list.text);
  const viaPk = await call("GET", `/payments/${p.payment_id}?client_secret=${p.client_secret}`, { headers: pk });
  check("sdk: retrieve with publishable key + secret", viaPk.json?.payment_id === p.payment_id, viaPk.text);
  const wrong = await call("GET", `/payments/${p.payment_id}?client_secret=nope`, { headers: pk });
  check("sdk: wrong client secret refused", wrong.status === 401, wrong.text);

  const conf = await call("POST", `/payments/${p.payment_id}/confirm`, {
    headers: pk,
    body: { client_secret: p.client_secret, payment_method: "bank_redirect", payment_method_type: "local_bank_redirect", payment_method_data: { bank_redirect: { local_bank_redirect: {} } } },
  });
  check("sdk: confirm redirects", conf.json?.status === "requires_customer_action" && conf.json.next_action?.type === "redirect_to_url", conf.text);
  const pageUrl = new URL(conf.json.next_action.redirect_to_url);
  const pagePath = pageUrl.pathname + pageUrl.search;
  const page = await call("GET", pagePath);
  check("checkout page renders", page.status === 200 && page.text.includes("Test values"), String(page.status));
  const paid = await call("POST", pagePath, { form: { action: "pay", card_number: "1234567890", holder_name: "Ana", method: "email", code: "123456" } });
  check("checkout page redirects to the return URL", paid.status === 303 && paid.location.startsWith("https://shop.example/return?order=42"), `${paid.status} ${paid.location}`);
  const ret = new URL(paid.location);
  const sig = ret.searchParams.get("signature");
  const signed = [...ret.searchParams].filter(([k]) => k !== "signature" && k !== "signature_algorithm")
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("&");
  check("return URL is signed", sig === hmac(keys.signing_key, signed) && ret.searchParams.get("status") === "succeeded", paid.location);
  const final = await call("GET", `/payments/${p.payment_id}`, { headers: sk });
  check("payment succeeded with a reference", final.json?.status === "succeeded" && final.json.reference_id, final.text);

  await new Promise((r) => setTimeout(r, 700));
  const hook = received.find((x) => x.raw.includes(p.payment_id) && x.raw.includes("payment_succeeded"));
  if (webhooksLocal) check("webhook delivered and signed", hook && hook.sig === hmac(keys.signing_key, hook.raw), JSON.stringify(received.map((x) => x.raw.slice(0, 80))));
  else console.log("skip webhook delivery (private webhook addresses refused here)");

  const r1 = await call("POST", "/refunds", { headers: sk, body: { payment_id: p.payment_id, amount: 500, reason: "damaged" } });
  check("refund: partial succeeds", r1.json?.status === "succeeded", r1.text);
  const r2 = await call("POST", "/refunds", { headers: sk, body: { payment_id: p.payment_id, amount: 1500 } });
  check("refund: more than what's left fails", r2.json?.status === "failed" && r2.json.error_code === "exceeds_remaining", r2.text);
  const r3 = await call("POST", "/refunds", { headers: sk, body: { payment_id: p.payment_id, amount: 100, reason: "insufficient test" } });
  check("refund: insufficient balance trigger", r3.json?.error_code === "insufficient_balance", r3.text);
  const rr = await call("POST", "/refunds/reference", { headers: sk, body: { reference_id: "abc", amount: 300, currency: "BZD" } });
  check("refund by reference", rr.json?.status === "succeeded", rr.text);

  const p2 = (await call("POST", "/payments", { headers: sk, body: { amount: 700, currency: "USD", return_url: "https://shop.example/r" } })).json;
  const c2 = (await call("POST", `/payments/${p2.payment_id}/confirm`, { headers: sk, body: {} })).json;
  const u2 = new URL(c2.next_action.redirect_to_url);
  const declined = await call("POST", u2.pathname + u2.search, { form: { action: "pay", card_number: "1", holder_name: "x", code: "000000" } });
  const p2final = (await call("GET", `/payments/${p2.payment_id}`, { headers: sk })).json;
  check("declined code fails the payment", declined.status === 303 && p2final.status === "failed" && p2final.error_code === "declined", JSON.stringify(p2final));

  const events = await call("GET", `/events/${keys.merchant_id}`, { headers: sk });
  check("events listed", Array.isArray(events.json) && events.json.length >= 3, events.text);
  const shared = await call("GET", "/payments/list", { headers: { "api-key": "snd_shared_sandbox_key" } });
  check("shared key works", shared.status === 200, shared.text);
  const cors = await fetch(BASE + "/payments", { method: "OPTIONS", headers: { Origin: "https://websdk.obsidianpay.bz", "Access-Control-Request-Headers": "api-key,content-type" } });
  check("CORS preflight", cors.status === 204 && cors.headers.get("access-control-allow-origin") === "https://websdk.obsidianpay.bz");
}

sink.close();
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
