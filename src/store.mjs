// All sandbox data, in memory, optionally snapshotted to a JSON file so a restart keeps it.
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

export function createStore(file) {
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
    reset() {
      Object.assign(data, empty());
      dirty = true;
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
