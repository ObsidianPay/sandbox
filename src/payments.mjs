// The Payments API (Orion), as merchants and the web SDK see it. Errors use the gateway's shape:
// { "error": { "type", "message", "code" } }.
import { HttpError } from "./http.mjs";
import { cap } from "./store.mjs";
import { hmacHex, now, safeEqual, shortId, token } from "./util.mjs";

const CURRENCIES = new Set(["BZD", "USD"]);
const SESSION_MINUTES = 15;

const fail = (status, code, message, type = "invalid_request") => new HttpError(status, { error: { type, message, code } });
const badRequest = (message) => fail(400, "IR_06", message);
const notFound = (what) => fail(404, "HE_02", `${what} does not exist in our records`, "invalid_request");

export function newMerchant(store, { name, webhook_url, return_url, keys = {} }) {
  const merchant = {
    merchant_id: keys.merchant_id || shortId("merchant_", 16),
    name: name || "Sandbox merchant",
    api_key: keys.api_key || token("snd_", 24),
    publishable_key: keys.publishable_key || token("pk_snd_", 24),
    signing_key: keys.signing_key || token("whsec_", 24),
    webhook_url: webhook_url || null,
    webhook_username: null,
    webhook_password: null,
    return_url: return_url || null,
    profile_id: shortId("pro_", 20),
    created: now(),
  };
  store.data.merchants[merchant.merchant_id] = merchant;
  cap(store.data.merchants, 2000);
  store.touch();
  return merchant;
}

export function registerPayments(router, { store, webhooks, publicUrl }) {
  const { data, touch } = store;

  // ---- authentication --------------------------------------------------------------------
  const keyOf = (req) => String(req.headers["api-key"] || "");
  function merchantBySecret(req) {
    const key = keyOf(req);
    const m = key && !key.startsWith("pk_") && Object.values(data.merchants).find((x) => safeEqual(x.api_key, key));
    if (!m) throw fail(401, "IR_01", "API key not provided or invalid API key used", "invalid_request");
    return m;
  }
  /** Secret key, or publishable key plus the payment's client_secret (the SDK's calls). */
  function authPayment(req, paymentId, clientSecret) {
    const key = keyOf(req);
    if (key.startsWith("pk_")) {
      const m = Object.values(data.merchants).find((x) => safeEqual(x.publishable_key, key));
      if (!m) throw fail(401, "IR_01", "API key not provided or invalid API key used");
      const p = findPayment(paymentId, clientSecret);
      if (!p || p.merchant_id !== m.merchant_id || !safeEqual(p.client_secret, clientSecret)) {
        throw fail(401, "IR_01", "The client_secret provided does not match the client_secret associated with the Payment");
      }
      return { merchant: m, payment: p };
    }
    const m = merchantBySecret(req);
    if (clientSecret) throw badRequest("client_secret is not allowed with a secret API key");
    const p = data.payments[paymentId];
    if (!p || p.merchant_id !== m.merchant_id) throw notFound("Payment");
    return { merchant: m, payment: p };
  }
  function findPayment(paymentId, clientSecret) {
    if (paymentId && data.payments[paymentId]) return data.payments[paymentId];
    const id = String(clientSecret || "").split("_secret_")[0];
    return data.payments[id] || null;
  }

  // ---- views -------------------------------------------------------------------------------
  function view(p) {
    const refunds = Object.values(data.refunds).filter((r) => r.payment_id === p.payment_id).map(refundView);
    return {
      payment_id: p.payment_id,
      merchant_id: p.merchant_id,
      status: p.status,
      amount: p.amount,
      net_amount: p.amount,
      amount_capturable: p.status === "succeeded" ? 0 : p.amount,
      amount_received: p.status === "succeeded" ? p.amount : null,
      connector: p.attempted ? "obsidian" : null,
      client_secret: p.client_secret,
      created: p.created,
      currency: p.currency,
      customer_id: p.customer?.id || null,
      customer: p.customer || null,
      description: p.description || null,
      refunds: refunds.length ? refunds : null,
      capture_method: "automatic",
      payment_method: p.attempted ? "bank_redirect" : null,
      payment_method_type: p.attempted ? "local_bank_redirect" : null,
      payment_method_data: null,
      return_url: p.return_url,
      authentication_type: "no_three_ds",
      billing: p.billing || null,
      shipping: p.shipping || null,
      order_details: p.order_details || null,
      email: p.customer?.email || null,
      name: p.customer?.name || null,
      next_action: p.next_action || null,
      error_code: p.error_code || null,
      error_message: p.error_message || null,
      metadata: p.metadata || null,
      profile_id: data.merchants[p.merchant_id]?.profile_id,
      attempt_count: p.attempted ? 1 : 0,
      reference_id: p.reference_id || null,
      connector_transaction_id: p.session_id || null,
      expires_on: p.expires_on,
      updated: p.updated,
    };
  }
  function refundView(r) {
    return {
      refund_id: r.refund_id, payment_id: r.payment_id, amount: r.amount, currency: r.currency,
      status: r.status, reason: r.reason || null, metadata: r.metadata || null,
      error_message: r.error_message || null, error_code: r.error_code || null,
      created_at: r.created, updated_at: r.updated, connector: "obsidian",
      profile_id: data.merchants[r.merchant_id]?.profile_id, merchant_connector_id: null,
    };
  }

  // ---- state changes -------------------------------------------------------------------------
  const FAILURES = {
    card_not_verified: "The card could not be verified for this payment",
    declined: "The payment was declined",
    expired: "The payment was not completed in time",
  };
  function settle(p, outcome) {
    if (!["requires_customer_action", "requires_payment_method", "requires_confirmation"].includes(p.status)) return;
    const merchant = data.merchants[p.merchant_id];
    if (outcome === "succeeded") {
      Object.assign(p, { status: "succeeded", reference_id: shortId("sbx_ref_", 16), error_code: null, error_message: null });
    } else {
      Object.assign(p, { status: "failed", error_code: outcome, error_message: FAILURES[outcome] || "The payment failed" });
    }
    p.next_action = null;
    p.updated = now();
    touch();
    if (merchant) webhooks.emit(merchant, p.status === "succeeded" ? "payment_succeeded" : "payment_failed", "payment_details", view(p));
  }

  /** The return URL with payment_id and status, signed as the gateway signs it. */
  function returnUrl(p) {
    const merchant = data.merchants[p.merchant_id];
    const url = new URL(p.return_url);
    url.searchParams.set("payment_id", p.payment_id);
    url.searchParams.set("status", p.status);
    if (merchant?.signing_key) {
      const signed = [...url.searchParams]
        .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : x > y ? 1 : 0) : a < b ? -1 : 1))
        .map(([k, v]) => `${k}=${v}`)
        .join("&");
      url.searchParams.set("signature", hmacHex(merchant.signing_key, signed));
      url.searchParams.set("signature_algorithm", "HMAC-SHA512");
    }
    return url.toString();
  }

  // Payments waiting on the customer fail as expired after 15 minutes; pending refunds settle.
  function tick() {
    for (const r of Object.values(data.refunds)) {
      if (r.status !== "pending" || !(Date.parse(r.settles_at) <= Date.now())) continue;
      Object.assign(r, { status: "succeeded", updated: now() });
      touch();
      const merchant = data.merchants[r.merchant_id];
      if (merchant) webhooks.emit(merchant, "refund_succeeded", "refund_details", refundView(r));
    }
    const cutoff = Date.now();
    for (const p of Object.values(data.payments)) {
      if (p.status === "requires_customer_action" && Date.parse(p.expires_on) < cutoff) settle(p, "expired");
    }
  }

  // ---- validation ----------------------------------------------------------------------------
  function validateCreate(b) {
    const allowed = new Set([
      "amount", "currency", "confirm", "capture_method", "return_url", "customer", "customer_id", "email", "name",
      "phone", "description", "billing", "shipping", "order_details", "metadata", "profile_id", "payment_method",
      "payment_method_type", "payment_method_data", "authentication_type", "statement_descriptor_name",
      "statement_descriptor_suffix", "session_expiry", "merchant_order_reference_id", "business_country", "business_label",
    ]);
    const unknown = Object.keys(b).filter((k) => !allowed.has(k));
    if (b.merchant_id) throw badRequest("merchant_id is not accepted: your API key identifies you");
    if (unknown.length) throw badRequest(`Json deserialize error: unknown field \`${unknown[0]}\``);
    if (!Number.isInteger(b.amount) || b.amount <= 0) throw badRequest("amount must be a positive integer in minor units");
    if (!CURRENCIES.has(b.currency)) throw badRequest("currency must be BZD or USD");
    if (b.capture_method && b.capture_method !== "automatic") throw badRequest("Only automatic capture is supported");
    for (const which of ["billing", "shipping"]) {
      const a = b[which];
      if (a && typeof a === "object" && ("line1" in a || "city" in a)) {
        throw badRequest(`Json deserialize error: unknown field \`${"line1" in a ? "line1" : "city"}\` in ${which}: put it under ${which}.address`);
      }
    }
    if (b.metadata && Object.keys(b.metadata).length > 50) throw badRequest("metadata can have at most 50 keys");
    if (b.return_url) {
      try { new URL(b.return_url); } catch { throw badRequest("return_url must be an absolute URL"); }
    }
  }

  // ---- payments --------------------------------------------------------------------------------
  router.post("/payments", ({ req, body }) => {
    const merchant = merchantBySecret(req);
    validateCreate(body);
    const id = shortId("pay_", 20);
    const p = {
      payment_id: id,
      merchant_id: merchant.merchant_id,
      client_secret: `${id}_secret_${shortId("", 20)}`,
      status: "requires_payment_method",
      amount: body.amount,
      currency: body.currency,
      return_url: body.return_url || merchant.return_url || null,
      customer: body.customer || (body.customer_id ? { id: body.customer_id, email: body.email, name: body.name } : null),
      description: body.description,
      billing: body.billing,
      shipping: body.shipping,
      order_details: body.order_details,
      metadata: body.metadata,
      created: now(),
      updated: now(),
      expires_on: new Date(Date.now() + SESSION_MINUTES * 60_000).toISOString(),
    };
    data.payments[id] = p;
    cap(data.payments, 20000);
    touch();
    if (body.confirm) return confirm(p, body);
    return view(p);
  });

  function confirm(p, body) {
    if (p.status !== "requires_payment_method" && p.status !== "requires_confirmation") {
      throw badRequest(`You cannot confirm this payment because it has status ${p.status}`);
    }
    if (body.payment_method && body.payment_method !== "bank_redirect") {
      throw badRequest("This merchant accepts Pay with Obsidian only (payment_method bank_redirect)");
    }
    if (body.return_url) p.return_url = body.return_url;
    if (!p.return_url) throw badRequest("return_url is required to confirm");
    p.attempted = true;
    p.session_id = shortId("cs_", 20);
    p.status = "requires_customer_action";
    p.expires_on = new Date(Date.now() + SESSION_MINUTES * 60_000).toISOString();
    p.next_action = { type: "redirect_to_url", redirect_to_url: `${publicUrl}/checkout/pay/${p.payment_id}?s=${p.session_id}` };
    p.updated = now();
    touch();
    return view(p);
  }

  router.get("/payments/list", ({ req, query }) => listPayments(req, query));
  router.post("/payments/list", ({ req, body }) => listPayments(req, body));
  function listPayments(req, q) {
    const m = merchantBySecret(req);
    const all = Object.values(data.payments).filter((p) => p.merchant_id === m.merchant_id && (!q.status || p.status === q.status))
      .sort((a, b) => b.created.localeCompare(a.created));
    const limit = Math.min(Number(q.limit) || 10, 100);
    const offset = Number(q.offset) || 0;
    return { count: Math.min(limit, Math.max(all.length - offset, 0)), total_count: all.length, data: all.slice(offset, offset + limit).map((p) => view(p)) };
  }

  router.post("/payments/session_tokens", ({ req, body }) => {
    authPayment(req, body.payment_id, body.client_secret);
    return { payment_id: body.payment_id, client_secret: body.client_secret, session_token: [] };
  });

  router.get("/payments/:id", ({ req, params, query }) => {
    const { payment } = authPayment(req, params.id, query.client_secret);
    return view(payment);
  });

  router.post("/payments/:id", ({ req, params, body }) => {
    const { payment } = authPayment(req, params.id, body.client_secret);
    if (payment.status !== "requires_payment_method") throw badRequest(`You cannot update this payment because it has status ${payment.status}`);
    const { client_secret, ...changes } = body; // eslint-disable-line no-unused-vars
    validateCreate({ amount: payment.amount, currency: payment.currency, ...changes });
    for (const k of ["amount", "currency", "description", "metadata", "return_url", "billing", "shipping", "order_details", "customer"]) {
      if (k in changes) payment[k] = changes[k];
    }
    payment.updated = now();
    touch();
    return view(payment);
  });

  router.post("/payments/:id/confirm", ({ req, params, body }) => {
    const { payment } = authPayment(req, params.id, body.client_secret);
    return confirm(payment, body);
  });

  router.post("/payments/:id/cancel", ({ req, params, body }) => {
    const { payment, merchant } = authPayment(req, params.id, body.client_secret);
    if (!["requires_payment_method", "requires_confirmation", "requires_customer_action"].includes(payment.status)) {
      throw badRequest(`You cannot cancel this payment because it has status ${payment.status}`);
    }
    Object.assign(payment, { status: "cancelled", next_action: null, updated: now(), cancellation_reason: body.cancellation_reason || null });
    touch();
    webhooks.emit(merchant, "payment_cancelled", "payment_details", view(payment));
    return view(payment);
  });

  router.post("/payments/:id/capture", () => {
    throw badRequest("Capture is automatic: there's nothing to capture");
  });

  // ---- what the web SDK reads -----------------------------------------------------------------
  router.get("/account/payment_methods", ({ req, query }) => {
    const p = findPayment(null, query.client_secret);
    const key = keyOf(req);
    const merchant = key.startsWith("pk_")
      ? Object.values(data.merchants).find((x) => safeEqual(x.publishable_key, key))
      : merchantBySecret(req);
    if (!merchant) throw fail(401, "IR_01", "API key not provided or invalid API key used");
    if (query.client_secret && (!p || !safeEqual(p.client_secret, query.client_secret) || p.merchant_id !== merchant.merchant_id)) {
      throw fail(401, "IR_01", "The client_secret provided does not match the client_secret associated with the Payment");
    }
    return {
      redirect_url: p?.return_url || merchant.return_url || null,
      currency: p?.currency || "BZD",
      payment_methods: [
        {
          payment_method: "bank_redirect",
          payment_method_types: [
            {
              payment_method_type: "local_bank_redirect",
              payment_experience: null,
              card_networks: null,
              bank_names: null,
              bank_debits: null,
              bank_transfers: null,
              required_fields: {},
              surcharge_details: null,
              pm_auth_connector: null,
            },
          ],
        },
      ],
      mandate_payment: null,
      merchant_name: merchant.name,
      show_surcharge_breakup_screen: false,
      payment_type: "normal",
      request_external_three_ds_authentication: false,
      collect_shipping_details_from_wallets: false,
      collect_billing_details_from_wallets: false,
    };
  });

  router.get("/customers/payment_methods", () => ({ customer_payment_methods: [], is_guest_customer: true }));

  // ---- refunds -----------------------------------------------------------------------------------
  function refundable(p) {
    const done = Object.values(data.refunds)
      .filter((r) => r.payment_id === p.payment_id && ["succeeded", "pending"].includes(r.status))
      .reduce((s, r) => s + r.amount, 0);
    return p.amount - done;
  }
  router.post("/refunds", ({ req, body }) => {
    const m = merchantBySecret(req);
    const p = data.payments[body.payment_id];
    if (!p || p.merchant_id !== m.merchant_id) throw notFound("Payment");
    if (p.status !== "succeeded") throw fail(400, "IR_14", "This Payment could not be refund because it has a status of " + p.status);
    if (body.refund_id && data.refunds[body.refund_id]) {
      const existing = data.refunds[body.refund_id];
      if (existing.merchant_id !== m.merchant_id) throw fail(400, "HE_01", "Duplicate refund request. Refund already attempted with the refund ID");
      return refundView(existing);
    }
    const amount = body.amount ?? refundable(p);
    if (!Number.isInteger(amount) || amount <= 0) throw badRequest("amount must be a positive integer in minor units");
    const reason = String(body.reason || "");
    const r = {
      refund_id: body.refund_id || shortId("ref_", 20),
      payment_id: p.payment_id,
      merchant_id: m.merchant_id,
      amount,
      currency: p.currency,
      reason: reason || null,
      metadata: body.metadata || null,
      created: now(),
      updated: now(),
    };
    // Test triggers, in the reason: "insufficient" fails for lack of balance; "pending" settles after 10 seconds.
    if (amount > refundable(p)) Object.assign(r, { status: "failed", error_code: "exceeds_remaining", error_message: "The refund is more than what's left of the payment" });
    else if (/insufficient/i.test(reason)) Object.assign(r, { status: "failed", error_code: "insufficient_balance", error_message: "Your Obsidian Pay balance doesn't cover this refund" });
    else if (/pending/i.test(reason)) r.status = "pending";
    else r.status = "succeeded";
    data.refunds[r.refund_id] = r;
    cap(data.refunds, 20000);
    touch();
    if (r.status === "pending") r.settles_at = new Date(Date.now() + 10_000).toISOString();
    else webhooks.emit(m, r.status === "succeeded" ? "refund_succeeded" : "refund_failed", "refund_details", refundView(r));
    return refundView(r);
  });
  router.post("/refunds/list", ({ req, body }) => {
    const m = merchantBySecret(req);
    const all = Object.values(data.refunds).filter((r) => r.merchant_id === m.merchant_id && (!body.payment_id || r.payment_id === body.payment_id))
      .sort((a, b) => b.created.localeCompare(a.created));
    const limit = Math.min(Number(body.limit) || 10, 100);
    const offset = Number(body.offset) || 0;
    return { count: Math.min(limit, Math.max(all.length - offset, 0)), total_count: all.length, data: all.slice(offset, offset + limit).map(refundView) };
  });

  // Refunds by ledger reference (card taps and in-app purchases).
  const refView = (r) => ({ refund_id: r.refund_id, status: r.status, error_code: r.error_code || null, error_message: r.error_message || null });
  router.post("/refunds/reference", ({ req, body }) => {
    const m = merchantBySecret(req);
    const known = new Set(["reference_id", "amount", "currency", "reason", "refund_id", "profile_id"]);
    const unknown = Object.keys(body).find((k) => !known.has(k));
    if (unknown) throw badRequest(`Json deserialize error: unknown field \`${unknown}\``);
    if (!body.reference_id) throw badRequest("Missing required param: reference_id");
    if (!Number.isInteger(body.amount) || body.amount <= 0) throw badRequest("amount must be a positive integer in minor units");
    if (!CURRENCIES.has(body.currency)) throw badRequest("currency must be BZD or USD");
    const id = body.refund_id || shortId("rref_", 20);
    if (data.referenceRefunds[id]) return refView(data.referenceRefunds[id]);
    const r = { refund_id: id, merchant_id: m.merchant_id, reference_id: body.reference_id, amount: body.amount, created: now() };
    // Test triggers, in the reference: "missing" -> purchase_not_found, "unsettled" -> purchase_not_settled.
    if (/missing/i.test(body.reference_id)) Object.assign(r, { status: "failed", error_code: "purchase_not_found", error_message: "No such purchase was paid to you" });
    else if (/unsettled/i.test(body.reference_id)) Object.assign(r, { status: "failed", error_code: "purchase_not_settled", error_message: "The purchase is still held" });
    else if (/insufficient/i.test(String(body.reason || ""))) Object.assign(r, { status: "failed", error_code: "insufficient_balance", error_message: "Your Obsidian Pay balance doesn't cover this refund" });
    else r.status = "succeeded";
    data.referenceRefunds[id] = r;
    cap(data.referenceRefunds, 10000);
    touch();
    return refView(r);
  });
  router.get("/refunds/reference/:id", ({ req, params }) => {
    const m = merchantBySecret(req);
    const r = data.referenceRefunds[params.id];
    if (!r || r.merchant_id !== m.merchant_id) throw notFound("Refund");
    return refView(r);
  });
  router.get("/refunds/:id", ({ req, params }) => {
    const m = merchantBySecret(req);
    const r = data.refunds[params.id];
    if (!r || r.merchant_id !== m.merchant_id) throw notFound("Refund");
    return refundView(r);
  });

  // ---- customers -------------------------------------------------------------------------------
  const customerView = (c) => {
    const { merchant_id, ...rest } = c; // eslint-disable-line no-unused-vars
    return rest;
  };
  router.post("/customers", ({ req, body }) => {
    const m = merchantBySecret(req);
    const id = body.customer_id || shortId("cus_", 20);
    const c = { customer_id: id, merchant_id: m.merchant_id, name: body.name || null, email: body.email || null, phone: body.phone || null,
      phone_country_code: body.phone_country_code || null, description: body.description || null, address: body.address || null,
      metadata: body.metadata || null, created_at: now() };
    data.customers[`${m.merchant_id}:${id}`] = c;
    cap(data.customers, 20000, "created_at");
    touch();
    return customerView(c);
  });
  router.get("/customers/list", ({ req }) => {
    const m = merchantBySecret(req);
    return Object.values(data.customers).filter((c) => c.merchant_id === m.merchant_id).map(customerView);
  });
  const customerOf = (req, id) => {
    const m = merchantBySecret(req);
    const c = data.customers[`${m.merchant_id}:${id}`];
    if (!c) throw notFound("Customer");
    return { m, c };
  };
  router.get("/customers/:id", ({ req, params }) => customerView(customerOf(req, params.id).c));
  router.post("/customers/:id", ({ req, params, body }) => {
    const { c } = customerOf(req, params.id);
    for (const k of ["name", "email", "phone", "phone_country_code", "description", "address", "metadata"]) if (k in body) c[k] = body[k];
    touch();
    return customerView(c);
  });
  router.delete("/customers/:id", ({ req, params }) => {
    const { m } = customerOf(req, params.id);
    delete data.customers[`${m.merchant_id}:${params.id}`];
    touch();
    return { customer_id: params.id, customer_deleted: true, address_deleted: true, payment_methods_deleted: true };
  });

  // ---- webhook events -----------------------------------------------------------------------------
  const eventView = (e) => ({
    event_id: e.event_id, merchant_id: e.merchant_id, profile_id: data.merchants[e.merchant_id]?.profile_id,
    object_id: e.object_id, event_type: e.event_type, event_class: e.event_class,
    is_delivery_successful: e.is_delivery_successful, initial_attempt_id: e.attempts[0]?.attempt_id || null, created: e.created,
  });
  const ownEvents = (req, mid) => {
    const m = merchantBySecret(req);
    if (mid !== m.merchant_id && mid !== m.profile_id) throw notFound("Merchant account");
    return m;
  };
  router.get("/events/:mid", ({ req, params, query }) => {
    const m = ownEvents(req, params.mid);
    return Object.values(data.events).filter((e) => e.merchant_id === m.merchant_id && (!query.object_id || e.object_id === query.object_id))
      .sort((a, b) => b.created.localeCompare(a.created)).slice(0, Math.min(Number(query.limit) || 50, 100)).map(eventView);
  });
  router.get("/events/:mid/:eid/attempts", ({ req, params }) => {
    const m = ownEvents(req, params.mid);
    const e = data.events[params.eid];
    if (!e || e.merchant_id !== m.merchant_id) throw notFound("Event");
    return e.attempts.map((a) => ({ ...a, event_id: e.event_id, event_type: e.event_type, request: { body: JSON.stringify(e.body) } }));
  });
  router.post("/events/:mid/:eid/retry", async ({ req, params }) => {
    const m = ownEvents(req, params.mid);
    const e = data.events[params.eid];
    if (!e || e.merchant_id !== m.merchant_id) throw notFound("Event");
    const retry = webhooks.retry(e, m);
    if (!retry) throw badRequest("Set a webhook URL for this merchant first");
    const { event_id, event_type } = e;
    return { after: async () => ({ ...(await retry()), event_id, event_type }) };
  });

  return { settle, returnUrl, view, findPayment, tick };
}
