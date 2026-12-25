// The sandbox's data in Upstash Redis, over its REST API: one gzipped JSON value and a lock.
import { randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

const LOCK_MS = 15_000;
const UNLOCK = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end return 0`;
// Writes only while the lock is still ours, so a stalled instance can't overwrite newer data.
const SAVE = `if redis.call("get", KEYS[1]) ~= ARGV[1] then return 0 end redis.call("set", KEYS[2], ARGV[2]) return 1`;

/** Null unless the Redis REST settings are there. */
export function redisFromEnv(env = process.env) {
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  const secret = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !secret) return null;
  // Preview deployments get their own data.
  const prefix = `sandbox:${env.VERCEL_ENV || "local"}`;
  const DATA = `${prefix}:data`;
  const LOCK = `${prefix}:lock`;

  async function command(...args) {
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(8_000),
    });
    const body = await res.json();
    if (!res.ok || body.error) throw new Error(`Redis ${args[0]}: ${body.error || res.status}`);
    return body.result;
  }

  return {
    async lock() {
      const owner = randomUUID();
      const giveUp = Date.now() + LOCK_MS;
      while (!(await command("SET", LOCK, owner, "NX", "PX", LOCK_MS))) {
        if (Date.now() > giveUp) throw new Error("Redis: the data stayed locked");
        await new Promise((r) => setTimeout(r, 25 + Math.random() * 50));
      }
      return owner;
    },
    unlock: (owner) => command("EVAL", UNLOCK, 1, LOCK, owner),
    async load() {
      const packed = await command("GET", DATA);
      return packed ? JSON.parse(gunzipSync(Buffer.from(packed, "base64"))) : {};
    },
    async save(data, owner) {
      const packed = gzipSync(JSON.stringify(data)).toString("base64");
      if (!(await command("EVAL", SAVE, 2, LOCK, DATA, owner, packed))) throw new Error("Redis: lost the lock before saving");
    },
  };
}
