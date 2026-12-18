import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export const now = () => new Date().toISOString();
export const uuid = () => randomUUID();
export const token = (prefix, bytes = 16) => `${prefix}${randomBytes(bytes).toString("base64url")}`;
export const shortId = (prefix, len = 20) =>
  prefix + randomBytes(len).toString("base64").replace(/[^a-zA-Z0-9]/g, "").slice(0, len);
export const hmacHex = (key, data, algo = "sha512") => createHmac(algo, key).update(data).digest("hex");
export function safeEqual(a, b) {
  if (!a || !b) return false;
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
export const money = (cents, currency) => `${currency === "USD" ? "US$" : "BZ$"}${(cents / 100).toFixed(2)}`;
export const escapeHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
