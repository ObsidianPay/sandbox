// Webhook delivery, signed as Obsidian Pay signs them: X-Webhook-Signature-512 is the hex
// HMAC-SHA512 of the raw body, keyed with the merchant's signing key.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { hmacHex, now, shortId } from "./util.mjs";

const RETRY_DELAYS = [0, 30_000, 120_000, 600_000];

function isPrivate(ip) {
  if (ip.includes(":")) {
    const v = ip.toLowerCase();
    if (v.startsWith("::ffff:")) return isPrivate(v.slice(7));
    return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80");
  }
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

/** A webhook address is refused if it points at a private network, unless the sandbox allows it. */
export async function checkWebhookUrl(raw, allowPrivate) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return "The webhook URL isn't a valid URL.";
  }
  if (!["http:", "https:"].includes(url.protocol)) return "The webhook URL must be http or https.";
  if (allowPrivate) return null;
  if (url.protocol !== "https:") return "The webhook URL must use https.";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [host] : await lookup(host, { all: true }).then((r) => r.map((x) => x.address)).catch(() => []);
  if (addrs.length === 0) return "The webhook URL's host doesn't resolve.";
  if (addrs.some(isPrivate)) return "The webhook URL points at a private network.";
  return null;
}

export function createWebhooks({ store, allowPrivate }) {
  const { data, touch } = store;

  async function attempt(event, merchant) {
    const body = JSON.stringify(event.body);
    const record = { attempt_id: shortId("att_", 16), created: now(), delivery_attempt: event.attempts.length ? "automatic_retry" : "initial_attempt" };
    const problem = await checkWebhookUrl(merchant.webhook_url, allowPrivate);
    if (problem) {
      Object.assign(record, { is_delivery_successful: false, response: { status_code: null, body: problem } });
    } else {
      const headers = {
        "Content-Type": "application/json",
        "User-Agent": "ObsidianPay-Sandbox-Webhook/1.0",
        "X-Webhook-Signature-512": hmacHex(merchant.signing_key, body),
      };
      if (merchant.webhook_username) {
        headers.Authorization = "Basic " + Buffer.from(`${merchant.webhook_username}:${merchant.webhook_password || ""}`).toString("base64");
      }
      try {
        const res = await fetch(merchant.webhook_url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(10_000) });
        const text = (await res.text()).slice(0, 2000);
        Object.assign(record, { is_delivery_successful: res.ok, response: { status_code: res.status, body: text } });
      } catch (e) {
        Object.assign(record, { is_delivery_successful: false, response: { status_code: null, body: e.message } });
      }
    }
    event.attempts.push(record);
    event.is_delivery_successful = record.is_delivery_successful;
    touch();
    return record;
  }

  function schedule(event, merchant, index = 0) {
    if (index >= RETRY_DELAYS.length) return;
    setTimeout(async () => {
      const rec = await attempt(event, merchant);
      if (!rec.is_delivery_successful) schedule(event, merchant, index + 1);
    }, RETRY_DELAYS[index]).unref();
  }

  return {
    /** Records an event for the merchant and delivers it if they have a webhook URL. */
    emit(merchant, eventType, contentType, object) {
      const event = {
        event_id: shortId("evt_", 24),
        merchant_id: merchant.merchant_id,
        event_type: eventType,
        event_class: contentType === "refund_details" ? "refunds" : "payments",
        object_id: object.refund_id || object.payment_id,
        created: now(),
        is_delivery_successful: null,
        attempts: [],
        body: {
          merchant_id: merchant.merchant_id,
          event_id: null,
          event_type: eventType,
          content: { type: contentType, object },
          timestamp: now(),
        },
      };
      event.body.event_id = event.event_id;
      data.events[event.event_id] = event;
      touch();
      if (merchant.webhook_url) schedule(event, merchant);
      return event;
    },
    retry(event, merchant) {
      if (!merchant.webhook_url) return null;
      return attempt(event, merchant).then((r) => ({ ...r, delivery_attempt: "manual_retry" }));
    },
  };
}
