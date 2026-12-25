// All sandbox data. On a server it's in memory, optionally snapshotted to a JSON file so a restart
// keeps it. On serverless hosting it's kept in Redis (see redis.mjs).
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const empty = () => ({
  // Payments API
  merchants: {}, // merchant_id -> merchant
  payments: {},
  refunds: {},
  referenceRefunds: {},
  customers: {},
  events: {}, // event_id -> webhook event with attempts
  // Obsidian Pay API
  users: {},
  sessions: {}, // access token -> { userId, expiresAt }
  refreshTokens: {},
  grants: {}, // step-up grant -> { userId, expiresAt }
  transactions: {},
  cards: {},
  disputes: {},
  terminals: {},
});

export function createStore(file, redis = null) {
  if (redis) return createRedisStore(redis);
  let data = empty();
  if (file && existsSync(file)) {
    try {
      data = { ...empty(), ...JSON.parse(readFileSync(file, "utf8")) };
    } catch (e) {
      console.warn(`[sandbox] couldn't read ${file}, starting empty: ${e.message}`);
    }
  }
  let dirty = false;
  const save = () => {
    if (!file || !dirty) return;
    dirty = false;
    writeFileSync(`${file}.tmp`, JSON.stringify(data));
    renameSync(`${file}.tmp`, file);
  };
  if (file) {
    setInterval(save, 5_000).unref();
    process.on("SIGTERM", () => { save(); process.exit(0); });
    process.on("SIGINT", () => { save(); process.exit(0); });
  }
  return {
    data,
    touch: () => (dirty = true),
    save,
    shared: false,
    /** One process owns the data, so there's nothing to load or lock. */
    transaction: async (fn) => fn(),
  };
}

/**
 * Several instances may run at once, so each piece of work locks the data, loads it, changes it
 * and writes it back. Work inside one instance is queued, as it shares the `data` object.
 */
function createRedisStore(redis) {
  const data = empty();
  let dirty = false;
  let queue = Promise.resolve();
  async function run(fn) {
    const lock = await redis.lock();
    try {
      const saved = await redis.load();
      for (const k of Object.keys(data)) delete data[k];
      Object.assign(data, empty(), saved);
      dirty = false;
      try {
        return await fn();
      } finally {
        // Also after an error: a refused request can still count, such as a wrong card number.
        if (dirty) await redis.save(data, lock);
      }
    } finally {
      await redis.unlock(lock);
    }
  }
  return {
    data,
    shared: true,
    touch: () => (dirty = true),
    transaction(fn) {
      const result = queue.then(() => run(fn));
      queue = result.catch(() => {});
      return result;
    },
  };
}

/** Drops the oldest entries of a collection past a size, so a public sandbox can't grow forever. */
export function cap(collection, max, dateField = "created") {
  const keys = Object.keys(collection);
  if (keys.length <= max) return;
  keys
    .sort((a, b) => String(collection[a][dateField]).localeCompare(String(collection[b][dateField])))
    .slice(0, keys.length - max)
    .forEach((k) => delete collection[k]);
}
