// The Obsidian Pay API (ObsidianCore), under /api/v1. Same paths, envelopes and error codes as the
// real one; the data is test data. Success: { data, meta, success, message }. Errors: RFC 7807 with
// type urn:ocs:error:<code>.
import { HttpError } from "./http.mjs";
import { cap } from "./store.mjs";
import { createHmac, randomBytes } from "node:crypto";

import { now, safeEqual, shortId, token, uuid } from "./util.mjs";

// Access tokens are JWTs like production's, so apps can read the user's ID from `sub`. Signed
// with a key made at start-up: they're checked by looking them up, not by their signature.
const JWT_KEY = randomBytes(32);
const b64url = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
function accessTokenFor(user, expiresIn) {
  const iat = Math.floor(Date.now() / 1000);
  const body = `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url({
    iss: "https://sandbox.obsidianpay.bz", aud: "obsidianpay-sandbox", sub: user.id, iat, exp: iat + expiresIn,
    email: user.email, preferred_username: user.username, given_name: user.firstName, family_name: user.lastName,
    roles: ["customer", "merchant"], jti: uuid(),
  })}`;
  return `${body}.${createHmac("sha256", JWT_KEY).update(body).digest("base64url")}`;
}

export const SANDBOX_CODE = "123456"; // the authenticator code that always works here
const START_BALANCE = 500;
const TIERS = [
  { tierName: "Quick", feePercent: "0.5", estimatedProcessingTime: "2 minutes", escrowWindowSeconds: 120 },
  { tierName: "Normal", feePercent: "1.0", estimatedProcessingTime: "5 minutes", escrowWindowSeconds: 300 },
  { tierName: "Immediate", feePercent: "2.0", estimatedProcessingTime: "10 minutes", escrowWindowSeconds: 600 },
];

const ok = (data, message = null, meta = null) => ({ data, meta, success: true, message });
const problem = (status, code, title, extra = {}) =>
  new HttpError(
    status,
    { type: `urn:ocs:error:${code}`, title, status, detail: title, traceId: `00-${uuid().replace(/-/g, "")}-sandbox-00`, ...extra },
    { "Content-Type": "application/problem+json" },
  );
const round2 = (n) => Math.round(n * 100) / 100;

export function registerCore(router, { store }) {
  const { data, touch } = store;

  // ---- people ---------------------------------------------------------------------------------
  function createUser(input, { balance = START_BALANCE, system = false } = {}) {
    const id = uuid();
    const user = {
      id,
      username: input.username,
      firstName: input.firstName,
      lastName: input.lastName,
      email: String(input.email).toLowerCase(),
      phoneNumber: input.phoneNumber,
      password: input.password,
      createdAt: now(),
      updatedAt: now(),
      system,
      merchantId: shortId("mer_", 12),
      totp: { enrolled: false, pending: false, enrolledAt: null },
    };
    data.users[id] = user;
    if (balance) {
      ledger({ type: "DEPOSIT", from: null, to: id, amount: balance, state: "PROCESSED", note: "Sandbox starting balance", channel: "SYSTEM" });
    }
    issueCard(user);
    cap(data.users, 5000, "createdAt");
    touch();
    return user;
  }

  function issueCard(user) {
    const number = String(Math.floor(1e9 + Math.random() * 9e9));
    const card = {
      id: uuid(),
      userId: user.id,
      cardNumber: number,
      last4: number.slice(-4),
      cardType: 1,
      cardTypeName: "STANDARD",
      printedName: `${user.firstName} ${user.lastName}`.toUpperCase(),
      status: "UNISSUED",
      frozen: false,
      issuedAt: now(),
      activatedAt: null,
      frozenAt: null,
      perTxnCap: null,
      dailyCap: null,
      lifetimeCap: null,
      online: {
        enabled: false, mode: null, codeByEmail: false, codeByAuthenticator: false,
        perOnlineTxnCap: null, perOnlineEmailTxnCap: null, frozen: false, frozenAt: null, frozenReason: null,
      },
      activationFailures: 0,
    };
    data.cards[card.id] = card;
    return card;
  }

  const userView = (u) => ({
    id: u.id,
    username: u.username,
    walletPublicKey: `0x${u.id.replace(/-/g, "").slice(0, 40)}`,
    createdAt: u.createdAt,
    firstName: u.firstName,
    lastName: u.lastName,
    email: u.email,
    phoneNumber: u.phoneNumber,
    isKycVerified: true,
    isEmailVerified: true,
    kycStatus: "VERIFIED",
    isVerified: true,
    isDisabled: false,
    isLocked: false,
    updatedAt: u.updatedAt,
  });

  // The shared accounts the docs mention, and a merchant to pay. Recreated when missing.
  const SHARED = [
    { firstName: "Ana", lastName: "Mendez", email: "ana@sandbox.obsidianpay.bz", phoneNumber: "+5016000001", username: "ana" },
    { firstName: "Ben", lastName: "Castillo", email: "ben@sandbox.obsidianpay.bz", phoneNumber: "+5016000002", username: "ben" },
  ];
  function seed() {
    const find = (email) => Object.values(data.users).find((u) => u.email === email);
    for (const s of SHARED) if (!find(s.email)) createUser({ ...s, password: "sandbox-password" }, { system: true });
    if (!find("shop@sandbox.obsidianpay.bz")) {
      const shop = createUser(
        { firstName: "Meridian", lastName: "Supply", email: "shop@sandbox.obsidianpay.bz", phoneNumber: "+5016000003", username: "meridian", password: "sandbox-password" },
        { balance: 0, system: true },
      );
      shop.merchantId = "mer_meridian";
    }
  }
  // The shared accounts are rebuilt every hour, so one visitor can't spoil them for the next.
  function rebuild() {
    for (const u of Object.values(data.users).filter((x) => x.system)) delete data.users[u.id];
    for (const [k, t] of Object.entries(data.transactions)) if (!data.users[t.from] && !data.users[t.to]) delete data.transactions[k];
    for (const [k, c] of Object.entries(data.cards)) if (!data.users[c.userId]) delete data.cards[k];
    seed();
    data.sharedBuiltAt = now();
    touch();
  }

  // ---- auth -----------------------------------------------------------------------------------
  function caller(req) {
    const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ""));
    const s = m && data.sessions[m[1]];
    if (!s || Date.parse(s.expiresAt) < Date.now() || !data.users[s.userId]) {
      throw new HttpError(
        401,
        { type: "urn:ocs:error:core::auth::unauthorized", title: "Missing, expired or invalid access token.", status: 401 },
        { "Content-Type": "application/problem+json", "WWW-Authenticate": "Bearer" },
      );
    }
    return data.users[s.userId];
  }

  function issueTokens(user) {
    const accessToken = accessTokenFor(user, 3600);
    const refreshToken = token("sbx_rt_", 32);
    data.sessions[accessToken] = { userId: user.id, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), created: now() };
    data.refreshTokens[refreshToken] = { userId: user.id, created: now() };
    cap(data.sessions, 20000);
    cap(data.refreshTokens, 20000);
    touch();
    return { accessToken, refreshToken, expiresIn: 3600 };
  }

  /** Sensitive actions need a fresh step-up grant in X-Step-Up. */
  function requireStepUp(req, user, { enrolment = false } = {}) {
    if (!user.totp.enrolled) {
      if (enrolment) throw problem(403, "core::gatekeeper::enrol::required", "Set up two-step verification first.");
      return;
    }
    const g = data.grants[String(req.headers["x-step-up"] || "")];
    if (!g || g.userId !== user.id || Date.parse(g.expiresAt) < Date.now()) {
      throw problem(403, "core::gatekeeper::required", "This action needs a step-up grant: POST /Security/totp/verify, then send it as X-Step-Up.");
    }
  }

  // ---- ledger ---------------------------------------------------------------------------------
  function ledger({ type, from, to, amount, state, note, channel = "APP", escrowUntil = null, parent = null, cardId = null }) {
    const t = {
      transactionId: uuid(),
      referenceId: uuid(),
      from,
      to,
      amount: round2(amount),
      transactionType: type,
      state,
      chainReferenceId: `0x${uuid().replace(/-/g, "")}`,
      createdAt: now(),
      settledAt: state === "PROCESSED" ? now() : null,
      note: note || null,
      failReason: null,
      channel,
      escrowUntil,
      parentReferenceId: parent,
      cardId,
    };
    data.transactions[t.referenceId] = t;
    cap(data.transactions, 50000, "createdAt");
    touch();
    return t;
  }

  function balances(userId) {
    let total = 0;
    let held = 0;
    for (const t of Object.values(data.transactions)) {
      if (t.state === "FAIL") continue;
      if (t.to === userId && t.state !== "QUEUED" && t.state !== "PENDING") {
        total += t.amount;
        if (t.state !== "PROCESSED") held += t.amount;
      }
      if (t.from === userId) total -= t.amount;
    }
    return { total: round2(total), available: round2(total - held) };
  }

  const txView = (t, viewer) => ({
    transactionId: t.transactionId,
    referenceId: t.referenceId,
    fromAccountId: t.from,
    toAccountId: t.to,
    credit: t.to === viewer ? t.amount.toFixed(2) : "0.00",
    debit: t.from === viewer ? t.amount.toFixed(2) : "0.00",
    transactionType: t.transactionType,
    state: t.state,
    chainReferenceId: t.chainReferenceId,
    txContractAddress: null,
    txContractVersion: null,
    createdAt: t.createdAt,
    settledAt: t.settledAt,
    note: t.note,
    failReason: t.failReason,
    channel: t.channel,
    cardId: t.cardId || null,
  });

  function spend(user, amount) {
    if (!(amount > 0)) {
      throw problem(400, "core::request::invalid", "One or more validation errors occurred.", { errors: { amount: ["Amount must be more than zero."] } });
    }
    if (balances(user.id).available < amount) throw problem(400, "core::kineto::initiate::fail", "Insufficient balance.");
  }

  function tierFor(name) {
    const tier = TIERS.find((x) => x.tierName === (name || "Normal"));
    if (!tier) throw problem(400, "core::kineto::gas::invalid", `Unknown gas tier. Use one of: ${TIERS.map((x) => x.tierName).join(", ")}.`);
    return tier;
  }

  /** A payment from one account to another: instant, or held in escrow for a fee. */
  function transfer(user, { to, amount, note, useEscrow, gasTier, type, cardId = null }) {
    spend(user, amount);
    if (to === user.id) throw problem(400, "core::kineto::p2p::self", "You can't send money to yourself.");
    if (!useEscrow) return ledger({ type, from: user.id, to, amount, state: "PROCESSED", note, cardId });
    const tier = tierFor(gasTier);
    const fee = round2((amount * Number(tier.feePercent)) / 100);
    spend(user, amount + fee);
    const until = new Date(Date.now() + tier.escrowWindowSeconds * 1000).toISOString();
    const t = ledger({ type, from: user.id, to, amount, state: "PROCESSING", note, escrowUntil: until, cardId });
    ledger({ type: "FEE", from: user.id, to: null, amount: fee, state: "PROCESSED", note: `Escrow fee (${tier.tierName})`, channel: "SYSTEM", parent: t.referenceId });
    return t;
  }

  // Escrow windows end; deposits arrive; expired tokens are dropped.
  function tick() {
    seed();
    if (!data.sharedBuiltAt) {
      data.sharedBuiltAt = now();
      touch();
    } else if (Date.now() - Date.parse(data.sharedBuiltAt) > 3_600_000) rebuild();
    let changed = false;
    for (const collection of [data.sessions, data.grants]) {
      for (const [k, v] of Object.entries(collection)) {
        if (Date.parse(v.expiresAt) < Date.now()) {
          delete collection[k];
          changed = true;
        }
      }
    }
    for (const t of Object.values(data.transactions)) {
      if (t.state === "PROCESSING" && t.escrowUntil && Date.parse(t.escrowUntil) < Date.now()) {
        Object.assign(t, { state: "PROCESSED", settledAt: now() });
        changed = true;
      }
      if (t.transactionType === "DEPOSIT" && t.state === "PENDING" && Date.now() - Date.parse(t.createdAt) > 5_000) {
        Object.assign(t, { state: "PROCESSED", settledAt: now() });
        changed = true;
      }
    }
    if (changed) touch();
  }

  const initiated = (t, message) => ok({ referenceId: t.referenceId, state: t.state, message, accepted: true });

  // ---- platform -------------------------------------------------------------------------------
  router.get("/api/v1/status", () => ({ state: "UP", reason: null, message: null, timeline: [], nextChangeAt: null }));
  router.get("/api/v1/Lightswitch", () => ({
    status: "Up", timestampUtc: now(), environment: "Sandbox", version: "sandbox", uptimeSeconds: Math.round(process.uptime()), checks: {},
  }));

  // ---- accounts -------------------------------------------------------------------------------
  router.post("/api/v1/Users/register", ({ body }) => {
    const errors = {};
    for (const f of ["firstName", "lastName", "email", "phoneNumber", "username", "password"]) {
      if (!body[f]) errors[f] = [`The ${f} field is required.`];
    }
    if (body.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) errors.email = ["The Email field is not a valid e-mail address."];
    if (body.username && String(body.username).length > 16) errors.username = ["Username must be 16 characters or fewer."];
    if (Object.keys(errors).length) throw problem(400, "core::request::invalid", "One or more validation errors occurred.", { errors });
    const email = String(body.email).toLowerCase();
    if (Object.values(data.users).some((u) => u.email === email || u.username === body.username)) {
      throw problem(409, "core::users::conflict", "That email or username is already registered.");
    }
    createUser(body);
    return ok({ message: "Registered. In the sandbox the account is verified straight away, with a BZ$500 balance.", callback: null });
  });

  router.post("/api/v1/Users/login", ({ body }) => {
    const u = Object.values(data.users).find((x) => x.email === String(body.email || "").toLowerCase());
    if (!u || !safeEqual(u.password, body.password)) throw problem(401, "core::users::login::fail", "Wrong email or password.");
    return ok(issueTokens(u));
  });

  router.post("/api/v1/Users/refresh-token", ({ body }) => {
    const r = data.refreshTokens[body.refreshToken];
    if (!r || !data.users[r.userId]) throw problem(401, "core::users::refresh::fail", "The refresh token is invalid or expired.");
    delete data.refreshTokens[body.refreshToken];
    return ok(issueTokens(data.users[r.userId]));
  });

  const self = (req, id) => {
    const u = caller(req);
    if (id !== u.id) throw problem(404, "core::users::not_found", "User not found.");
    return u;
  };

  function deletionBlockers(u) {
    const b = balances(u.id);
    const blockers = [];
    if (b.total >= 0.01) blockers.push({ reason: "balance", message: "Withdraw your balance first." });
    if (Object.values(data.transactions).some((t) => (t.from === u.id || t.to === u.id) && ["PROCESSING", "PENDING", "DISPUTED"].includes(t.state))) {
      blockers.push({ reason: "transactions_in_progress", message: "Wait for your payments in progress to finish." });
    }
    if (Object.values(data.disputes).some((d) => d.status === "OPEN" && (d.raisedByUserId === u.id || d.counterpartyUserId === u.id))) {
      blockers.push({ reason: "open_disputes", message: "Wait for your open disputes to close." });
    }
    if (u.totp.enrolled) blockers.push({ reason: "totp_enrolled", message: "Turn off two-step verification first." });
    return { blockers, writeOff: b.total > 0 && b.total < 0.01 ? b.total : 0 };
  }

  router.get("/api/v1/Users/me/deletion", ({ req }) => {
    const { blockers, writeOff } = deletionBlockers(caller(req));
    return ok({ canDelete: blockers.length === 0, blockers, writeOff });
  });

  router.delete("/api/v1/Users/me", ({ req, body }) => {
    const u = caller(req);
    if (u.system) throw problem(409, "core::users::delete::blocked", "The shared sandbox accounts can't be deleted. Register your own to try this.");
    if (!safeEqual(u.password, body.password)) throw problem(401, "core::users::login::fail", "Wrong password.");
    if (deletionBlockers(u).blockers.length) throw problem(409, "core::users::delete::blocked", "Settle everything GET /Users/me/deletion lists first.");
    delete data.users[u.id];
    touch();
    return null;
  });

  router.get("/api/v1/Users/:id/balance", ({ req, params }) => {
    const b = balances(self(req, params.id).id);
    return ok({ totalBalance: b.total, availableBalance: b.available, currency: "BZD" });
  });

  router.get("/api/v1/Users/:id/scopes", ({ req, params }) => {
    self(req, params.id);
    return ok({
      roles: ["customer", "merchant"],
      scopes: [
        "transactions:create", "transactions:read", "transactions:dispute", "cards:read", "cards:activate", "cards:freeze",
        "cards:limits", "disputes:read", "disputes:message", "merchant_terminals:read", "merchant_terminals:create",
        "merchant_terminals:disable", "users:read",
      ],
    });
  });

  router.get("/api/v1/Users/:id", ({ req, params }) => ok(userView(self(req, params.id))));

  // ---- two-step verification --------------------------------------------------------------------
  router.get("/api/v1/Security/totp", ({ req }) => {
    const u = caller(req);
    return ok({ enrolled: u.totp.enrolled, enrolledAt: u.totp.enrolledAt, lockedUntil: null });
  });

  router.post("/api/v1/Security/totp/enrol", ({ req }) => {
    const u = caller(req);
    if (u.totp.enrolled) throw problem(409, "core::gatekeeper::totp::already_enrolled", "Two-step verification is already on.");
    u.totp.pending = true;
    touch();
    const url = `otpauth://totp/Obsidian%20Pay%20Sandbox:${encodeURIComponent(u.email)}?secret=SANDBOXSANDBOXSA&issuer=Obsidian%20Pay%20Sandbox`;
    return ok({ url, barcode: null }, `Sandbox: confirm with the code ${SANDBOX_CODE}.`);
  });

  const checkCode = (body) => {
    if (String(body.code || "") !== SANDBOX_CODE) {
      throw problem(400, "core::gatekeeper::code::invalid", `That code isn't right. In the sandbox the code is always ${SANDBOX_CODE}.`);
    }
  };

  router.post("/api/v1/Security/totp/enrol/confirm", ({ req, body }) => {
    const u = caller(req);
    if (!u.totp.pending) throw problem(400, "core::gatekeeper::code::invalid", "Start with POST /Security/totp/enrol.");
    checkCode(body);
    Object.assign(u.totp, { enrolled: true, pending: false, enrolledAt: now() });
    touch();
    return null;
  });

  router.post("/api/v1/Security/totp/verify", ({ req, body }) => {
    const u = caller(req);
    if (!u.totp.enrolled) throw problem(400, "core::gatekeeper::code::invalid", "That code isn't right.");
    checkCode(body);
    const grant = token("sbx_su_", 24);
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    data.grants[grant] = { userId: u.id, expiresAt, created: now() };
    cap(data.grants, 20000);
    touch();
    return ok({ token: grant, expiresAt });
  });

  router.delete("/api/v1/Security/totp", ({ req, body }) => {
    const u = caller(req);
    if (!u.totp.enrolled) throw problem(400, "core::gatekeeper::code::invalid", "That code isn't right.");
    checkCode(body);
    u.totp = { enrolled: false, pending: false, enrolledAt: null };
    touch();
    return null;
  });

  // ---- transactions ---------------------------------------------------------------------------
  router.post("/api/v1/Transaction/deposit", ({ req, body }) => {
    const u = caller(req);
    if (!(Number(body.amount) > 0)) throw problem(400, "core::request::invalid", "Amount must be more than zero.");
    const t = ledger({ type: "DEPOSIT", from: null, to: u.id, amount: Number(body.amount), state: "PENDING", note: body.note });
    return initiated(t, "Deposit started. In the sandbox the bank transfer arrives after about 5 seconds.");
  });

  router.post("/api/v1/Transaction/p2p", ({ req, body }) => {
    const u = caller(req);
    const to = data.users[body.toAccountId] || Object.values(data.users).find((x) => x.username === body.toAccountId);
    if (!to) throw problem(404, "core::kineto::account::not_found", "No such account. In the sandbox, try the username ben.");
    const t = transfer(u, { to: to.id, amount: Number(body.amount), note: body.note, useEscrow: !!body.useEscrow, gasTier: body.gasTier, type: "P2P" });
    return initiated(t, t.state === "PROCESSED" ? "Sent." : "Sent, and held in escrow until its window ends.");
  });

  router.post("/api/v1/Transaction/purchase", ({ req, body }) => {
    const u = caller(req);
    const m = Object.values(data.users).find((x) => x.merchantId === body.merchantId);
    if (!m) throw problem(400, "core::kineto::purchase::merchant::invalid", "Unknown merchant. In the sandbox, try mer_meridian.");
    let cardId = null;
    if (body.cardId) {
      const card = data.cards[body.cardId];
      if (!card || card.userId !== u.id) throw problem(404, "core::tessera::not_found", "Card not found.");
      if (card.status !== "ACTIVE" || card.frozen) throw problem(400, "core::tessera::unusable", "This card can't pay right now.");
      cardId = card.id;
    }
    const t = transfer(u, { to: m.id, amount: Number(body.amount), note: body.note, useEscrow: !!body.useEscrow, gasTier: body.gasTier, type: "PURCHASE", cardId });
    return initiated(t, "Paid.");
  });

  router.post("/api/v1/Transaction/withdraw", ({ req, body }) => {
    const u = caller(req);
    spend(u, Number(body.amount));
    const t = ledger({ type: "WITHDRAWAL", from: u.id, to: null, amount: Number(body.amount), state: "PROCESSED", note: body.note });
    return ok({ referenceId: t.referenceId, chainReferenceId: t.chainReferenceId, state: t.state, message: "Sandbox: no bank transfer is made." });
  });

  router.get("/api/v1/Transaction/gas-tiers", ({ req }) => {
    caller(req);
    return ok({ tiers: TIERS });
  });

  router.get("/api/v1/Transaction/account/:accountId", ({ req, params, query }) => {
    const u = caller(req);
    if (params.accountId !== u.id) throw problem(404, "core::kineto::account::not_found", "No such account.");
    const all = Object.values(data.transactions)
      .filter((t) => t.from === u.id || t.to === u.id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    return ok(
      { transactions: all.slice((page - 1) * pageSize, page * pageSize).map((t) => txView(t, u.id)), totalCount: all.length },
      null,
      { total: all.length, page, pageSize, totalPages: Math.ceil(all.length / pageSize) },
    );
  });

  const ownTx = (req, ref) => {
    const u = caller(req);
    const t = data.transactions[ref];
    if (!t || (t.from !== u.id && t.to !== u.id)) throw problem(404, "core::kineto::not_found", "Transaction not found.");
    return { u, t };
  };

  router.get("/api/v1/Transaction/:ref", ({ req, params }) => {
    const { u, t } = ownTx(req, params.ref);
    return ok(txView(t, u.id));
  });

  router.post("/api/v1/Transaction/:ref/dispute", ({ req, params, body }) => {
    const { u, t } = ownTx(req, params.ref);
    if (t.state !== "PROCESSING" || !t.escrowUntil) {
      throw problem(400, "core::kineto::dispute::invalid", "Only a protected payment can be disputed, during its window.");
    }
    if (Object.values(data.disputes).some((d) => d.referenceId === t.referenceId && d.status === "OPEN")) {
      throw problem(409, "core::tribunal::case::already_open", "A dispute is already open for this transaction.");
    }
    t.state = "DISPUTED";
    const id = uuid();
    data.disputes[id] = {
      id,
      referenceId: t.referenceId,
      raisedByUserId: u.id,
      counterpartyUserId: t.from === u.id ? t.to : t.from,
      status: "OPEN",
      reason: String(body.reason || ""),
      resolutionOutcome: null,
      resolutionReason: null,
      resolvedByUserId: null,
      createdAt: now(),
      resolvedAt: null,
      messages: [
        { id: uuid(), disputeCaseId: id, senderUserId: null, isSystemMessage: true, body: "Dispute opened. An arbitrator will review it.", createdAt: now() },
      ],
    };
    touch();
    return ok({ referenceId: t.referenceId, chainReferenceId: t.chainReferenceId, state: "DISPUTED", message: "Dispute raised.", caseId: id });
  });

  // ---- disputes -------------------------------------------------------------------------------
  const caseView = (d, withMessages = true) => ({ ...d, messages: withMessages ? d.messages.slice(0, 50) : [] });
  const ownCase = (req, id) => {
    const u = caller(req);
    const d = data.disputes[id];
    if (!d || (d.raisedByUserId !== u.id && d.counterpartyUserId !== u.id)) {
      throw problem(404, "core::tribunal::case::not_found", "Dispute not found.");
    }
    return { u, d };
  };

  router.get("/api/v1/Dispute", ({ req, query }) => {
    const u = caller(req);
    const cases = Object.values(data.disputes).filter(
      (d) => (d.raisedByUserId === u.id || d.counterpartyUserId === u.id) && (!query.status || d.status === query.status),
    );
    return ok({ cases: cases.map((d) => caseView(d, false)), totalCount: cases.length });
  });

  router.get("/api/v1/Dispute/:id/messages", ({ req, params, query }) => {
    const { d } = ownCase(req, params.id);
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 50));
    return ok({ messages: d.messages.slice((page - 1) * pageSize, page * pageSize), totalCount: d.messages.length });
  });

  router.post("/api/v1/Dispute/:id/messages", ({ req, params, body }) => {
    const { u, d } = ownCase(req, params.id);
    if (d.status !== "OPEN") throw problem(409, "core::tribunal::case::closed", "This dispute is closed.");
    const text = String(body.body || "").trim();
    if (!text || text.length > 4000) throw problem(400, "core::tribunal::message::invalid", "A message is 1 to 4,000 characters.");
    const msg = { id: uuid(), disputeCaseId: d.id, senderUserId: u.id, isSystemMessage: false, body: text, createdAt: now() };
    d.messages.push(msg);
    touch();
    return ok(msg);
  });

  router.get("/api/v1/Dispute/:id", ({ req, params }) => ok(caseView(ownCase(req, params.id).d)));

  // ---- cards ----------------------------------------------------------------------------------
  const emailCap = (c) => c.online.perOnlineEmailTxnCap ?? 125;
  const cardView = (c, full = true) => ({
    id: c.id,
    userId: c.userId,
    cardNumber: full ? c.cardNumber : null,
    last4: c.last4,
    cardType: c.cardType,
    cardTypeName: c.cardTypeName,
    printedName: c.printedName,
    status: c.status,
    frozen: c.frozen,
    issuedAt: c.issuedAt,
    activatedAt: c.activatedAt,
    frozenAt: c.frozenAt,
    perTxnCap: c.perTxnCap,
    dailyCap: c.dailyCap,
    lifetimeCap: c.lifetimeCap,
    online: { ...c.online, emailCodeCapInForce: emailCap(c) },
  });
  const ownCard = (req, id) => {
    const u = caller(req);
    const c = data.cards[id];
    if (!c || c.userId !== u.id) throw problem(404, "core::tessera::not_found", "Card not found.");
    return { u, c };
  };
  const saved = (c) => {
    touch();
    return ok(cardView(c));
  };

  router.get("/api/v1/cards", ({ req }) => {
    const u = caller(req);
    return ok({ cards: Object.values(data.cards).filter((c) => c.userId === u.id).map((c) => cardView(c, false)) });
  });

  router.post("/api/v1/cards", () => {
    throw problem(403, "core::auth::forbidden", "Cards are issued by Obsidian Pay staff. Every sandbox account starts with one.");
  });

  router.get("/api/v1/cards/:id/transactions", ({ req, params, query }) => {
    const { u, c } = ownCard(req, params.id);
    const own = new Set(Object.values(data.transactions).filter((t) => t.cardId === c.id).map((t) => t.referenceId));
    const all = Object.values(data.transactions)
      .filter((t) => own.has(t.referenceId) || (t.parentReferenceId && own.has(t.parentReferenceId)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    return ok({ transactions: all.slice((page - 1) * pageSize, page * pageSize).map((t) => txView(t, u.id)), totalCount: all.length });
  });

  router.get("/api/v1/cards/:id", ({ req, params }) => ok(cardView(ownCard(req, params.id).c)));

  router.post("/api/v1/cards/:id/activate", ({ req, params, body }) => {
    const { c } = ownCard(req, params.id);
    if (c.status !== "UNISSUED") throw problem(409, "core::tessera::request::invalid", "This card is already activated.");
    if (c.activationFailures >= 5) throw problem(429, "core::tessera::activate::locked", "Too many wrong numbers. Try again in 15 minutes.");
    if (String(body.cardNumber || "").replace(/\D/g, "") !== c.cardNumber) {
      c.activationFailures += 1;
      touch();
      throw problem(404, "core::tessera::not_found", "That number doesn't match the card. (Sandbox: GET the card to read its number.)");
    }
    Object.assign(c, { status: "ACTIVE", activatedAt: now(), activationFailures: 0 });
    return saved(c);
  });

  router.post("/api/v1/cards/:id/freeze", ({ req, params }) => {
    const { c } = ownCard(req, params.id);
    if (!c.frozen) Object.assign(c, { frozen: true, frozenAt: now() });
    return saved(c);
  });

  router.post("/api/v1/cards/:id/unfreeze", ({ req, params }) => {
    const { u, c } = ownCard(req, params.id);
    requireStepUp(req, u);
    Object.assign(c, { frozen: false, frozenAt: null });
    return saved(c);
  });

  router.put("/api/v1/cards/:id/limits", ({ req, params, body }) => {
    const { u, c } = ownCard(req, params.id);
    const next = { perTxnCap: body.perTxnCap ?? null, dailyCap: body.dailyCap ?? null, lifetimeCap: body.lifetimeCap ?? null };
    if (next.perTxnCap != null && next.dailyCap != null && next.perTxnCap > next.dailyCap) {
      throw problem(400, "core::tessera::limits::invalid", "The per-transaction cap cannot exceed the 24-hour cap.");
    }
    const loosens = Object.entries(next).some(([k, v]) => c[k] != null && (v == null || v > c[k]));
    if (loosens) requireStepUp(req, u, { enrolment: true });
    Object.assign(c, next);
    return saved(c);
  });

  router.put("/api/v1/cards/:id/online", ({ req, params, body }) => {
    const { u, c } = ownCard(req, params.id);
    const o = c.online;
    if (body.enabled && body.mode !== "CODE_ONLY") throw problem(400, "core::tessera::online::invalid", "mode must be CODE_ONLY.");
    if (body.enabled && !body.codeByEmail && !body.codeByAuthenticator) {
      throw problem(400, "core::tessera::online::invalid", "Allow at least one way to confirm.");
    }
    const widens =
      (body.enabled && !o.enabled) || (body.mode && body.mode !== o.mode) ||
      (body.codeByEmail && !o.codeByEmail) || (body.codeByAuthenticator && !o.codeByAuthenticator);
    if (widens) requireStepUp(req, u, { enrolment: true });
    Object.assign(o, { enabled: !!body.enabled, mode: body.mode ?? o.mode, codeByEmail: !!body.codeByEmail, codeByAuthenticator: !!body.codeByAuthenticator });
    return saved(c);
  });

  router.put("/api/v1/cards/:id/online/limits", ({ req, params, body }) => {
    const { u, c } = ownCard(req, params.id);
    const o = c.online;
    const per = body.perOnlineTxnCap ?? null;
    const em = body.perOnlineEmailTxnCap ?? null;
    if (per != null && em != null && em > per) {
      throw problem(400, "core::tessera::online::invalid", "The emailed-code limit can't be above the online limit.");
    }
    const raises = (per ?? Infinity) > (o.perOnlineTxnCap ?? Infinity) || (em ?? 125) > emailCap(c);
    if (raises) requireStepUp(req, u, { enrolment: true });
    Object.assign(o, { perOnlineTxnCap: per, perOnlineEmailTxnCap: em });
    return saved(c);
  });

  router.post("/api/v1/cards/:id/online/unfreeze", ({ req, params }) => {
    const { u, c } = ownCard(req, params.id);
    requireStepUp(req, u);
    Object.assign(c.online, { frozen: false, frozenAt: null, frozenReason: null });
    return saved(c);
  });

  // ---- merchant terminals and taps --------------------------------------------------------------
  const terminalView = ({ ownerId, ...t }) => t; // eslint-disable-line no-unused-vars

  router.get("/api/v1/merchant-terminals", ({ req, query }) => {
    const u = caller(req);
    if (query.merchantId && query.merchantId !== u.merchantId) throw problem(404, "core::merchants::not_found", "Merchant not found.");
    return ok({ terminals: Object.values(data.terminals).filter((t) => t.ownerId === u.id).map(terminalView) });
  });

  router.post("/api/v1/merchant-terminals", ({ req, body }) => {
    const u = caller(req);
    if (body.merchantId !== u.merchantId) {
      throw problem(404, "core::merchants::not_found", `Merchant not found. In the sandbox, your merchant is ${u.merchantId}.`);
    }
    if (!body.terminalUid || !body.label) throw problem(400, "core::tessera::terminal::invalid", "terminalUid and label are required.");
    if (Object.values(data.terminals).some((t) => t.terminalUid === body.terminalUid)) {
      throw problem(409, "core::tessera::terminal::already_registered", "That UID is registered already.");
    }
    const t = {
      id: uuid(), merchantId: u.merchantId, terminalUid: body.terminalUid, label: body.label, status: "ACTIVE",
      registeredAt: now(), updatedAt: now(), serviceAccountBound: false, ownerId: u.id,
    };
    data.terminals[t.id] = t;
    cap(data.terminals, 5000, "registeredAt");
    touch();
    return ok(terminalView(t));
  });

  const terminalOnly = () => {
    throw problem(403, "core::tessera::tap::terminal_required",
      "Only a terminal's own credential can call this, with a real card's chip. The sandbox doesn't simulate terminals.");
  };
  router.get("/api/v1/merchant-terminals/me", terminalOnly);
  router.post("/api/v1/cards/tap/challenge", terminalOnly);
  router.post("/api/v1/cards/tap", terminalOnly);

  const ownTerminal = (req, id) => {
    const u = caller(req);
    const t = data.terminals[id];
    if (!t || t.ownerId !== u.id) throw problem(404, "core::tessera::terminal::not_found", "Terminal not found.");
    return t;
  };
  router.get("/api/v1/merchant-terminals/:id", ({ req, params }) => ok(terminalView(ownTerminal(req, params.id))));
  router.post("/api/v1/merchant-terminals/:id/disable", ({ req, params }) => {
    const t = ownTerminal(req, params.id);
    Object.assign(t, { status: "DISABLED", updatedAt: now() });
    touch();
    return ok(terminalView(t));
  });

  return { tick };
}
