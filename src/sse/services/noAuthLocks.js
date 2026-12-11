/**
 * Locks of the free providers that need no account. They have no connection record to
 * keep modelLock_* on, so the same fields live in the kv table, one row per way out to
 * the provider (direct, or a proxy pool): their limits follow the IP address.
 */
import { makeKv } from "@/lib/db/helpers/kvStore.js";
import { MODEL_LOCK_PREFIX } from "open-sse/services/accountFallback.js";

const PREFIX = "noauth:";
const store = makeKv("noAuthLocks");

export const noAuthLockId = (providerId, proxyPoolId) => `${PREFIX}${providerId}:${proxyPoolId || "direct"}`;
export const isNoAuthLockId = (id) => typeof id === "string" && id.startsWith(PREFIX);

export async function readNoAuthLocks(id) {
  return { ...(await store.get(id, {})), id };
}

export async function updateNoAuthLocks(id, patch) {
  const merged = { ...(await store.get(id, {})), ...patch };
  const kept = Object.fromEntries(Object.entries(merged).filter(([, value]) => value != null));
  const locked = Object.keys(kept).some((key) => key.startsWith(MODEL_LOCK_PREFIX));
  if (!locked && Object.keys(kept.backoffState || {}).length === 0) return store.remove(id);
  return store.set(id, kept);
}

export async function clearNoAuthLocks(id) {
  return store.remove(id);
}
