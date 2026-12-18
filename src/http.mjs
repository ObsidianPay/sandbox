// Tiny HTTP toolkit: a router with :params, JSON bodies, CORS and error helpers. No dependencies.

export class HttpError extends Error {
  constructor(status, body, headers = {}) {
    super(typeof body === "string" ? body : body?.title || body?.error?.message || "error");
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

export function createRouter() {
  const routes = [];
  const add = (method, pattern, handler) => {
    const keys = [];
    const re = new RegExp(
      "^" + pattern.replace(/\/:([a-zA-Z_]+)/g, (_, k) => (keys.push(k), "/([^/]+)")) + "/?$",
      "i",
    );
    routes.push({ method, re, keys, handler });
  };
  const match = (method, path) => {
    let pathMatched = false;
    for (const r of routes) {
      const m = r.re.exec(path);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      return { handler: r.handler, params };
    }
    return pathMatched ? "method" : null;
  };
  return {
    get: (p, h) => add("GET", p, h),
    post: (p, h) => add("POST", p, h),
    put: (p, h) => add("PUT", p, h),
    delete: (p, h) => add("DELETE", p, h),
    match,
  };
}

export async function readBody(req, limit = 100_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, { title: "Request body too large" });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function parseBody(raw, contentType = "") {
  if (!raw) return {};
  if (contentType.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, { title: "The request body isn't valid JSON." });
  }
}

export function send(res, status, body, headers = {}) {
  if (body === undefined || body === null || status === 204) {
    res.writeHead(status, headers);
    return res.end();
  }
  if (typeof body === "string") {
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", ...headers });
    return res.end(body);
  }
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

export function cors(req, res) {
  const origin = req.headers.origin;
  res.setHeader("Access-Control-Allow-Origin", origin || "*");
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    req.headers["access-control-request-headers"] || "Content-Type, Authorization, api-key, X-Step-Up",
  );
  res.setHeader("Access-Control-Max-Age", "600");
}

/** Per-IP request budget: a sandbox, not a target. */
export function rateLimiter(perMinute) {
  const hits = new Map();
  setInterval(() => hits.clear(), 60_000).unref();
  return (ip) => {
    const n = (hits.get(ip) || 0) + 1;
    hits.set(ip, n);
    return n <= perMinute;
  };
}
