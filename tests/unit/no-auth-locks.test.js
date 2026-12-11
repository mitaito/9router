// Free providers without an account back off too, one lock per way out to the provider.
import { beforeEach, describe, expect, it, vi } from "vitest";

const kv = vi.hoisted(() => new Map());
const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(async () => []), updateProviderConnection: vi.fn(),
  getSettings: vi.fn(), getProxyPools: vi.fn(async () => []),
}));
vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/db/helpers/kvStore.js", () => ({
  makeKv: () => ({
    get: async (key, fallback) => kv.get(key) ?? fallback,
    set: async (key, value) => { kv.set(key, value); },
    remove: async (key) => { kv.delete(key); },
  }),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  pickProxyPoolId: (ids) => ids[0],
  resolveConnectionProxyConfig: vi.fn(async ({ proxyPoolId }) => ({ proxyPoolId })),
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const { getProviderCredentials, markAccountUnavailable, clearAccountError } = await import("../../src/sse/services/auth.js");

const pick = (model, options, excluded) => getProviderCredentials("opencode", excluded, model, options);
const fail = (cred, model, status = 429, text = "Too many requests", reset = null) =>
  markAccountUnavailable(cred.lockId, status, text, "opencode", model, reset);
const usePools = (...ids) => {
  db.getSettings.mockResolvedValue({ providerStrategies: { opencode: { rotateStrategy: "round-robin" } } });
  db.getProxyPools.mockResolvedValue(ids.map((id) => ({ id, proxyUrl: "http://p" })));
};

beforeEach(() => {
  kv.clear();
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  db.getSettings.mockResolvedValue({});
});

describe("free providers", () => {
  it("stops calling the provider until the time it reported", async () => {
    const cred = await pick("m");
    expect(await fail(cred, "m", 429, "slow down", Date.now() + 3_600_000)).toMatchObject({ shouldFallback: true });

    const locked = await pick("m");
    expect(locked).toMatchObject({ allRateLimited: true, lastErrorCode: 429 });
    expect(new Date(locked.retryAfter).getTime()).toBeGreaterThan(Date.now() + 3_500_000);
  });

  it("locks only the model that failed", async () => {
    await fail(await pick("a"), "a");
    expect((await pick("b")).connectionName).toBe("Public");
  });

  it("climbs the same ladder as an account", async () => {
    await fail(await pick("m"), "m", 429, "daily limit reached");
    expect(kv.get("noauth:opencode:direct").backoffState).toEqual({ modelLock_m: { quota_exhausted: 1 } });
  });

  it("never touches the connections table", async () => {
    await fail(await pick("m"), "m");
    expect(db.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("moves to another proxy pool, then reports the one that opens first", async () => {
    usePools("p1", "p2");
    const first = await pick("m");
    expect(first.lockId).toBe("noauth:opencode:p1");
    await fail(first, "m", 429, "x", Date.now() + 7_200_000);

    const second = await pick("m");
    expect(second.lockId).toBe("noauth:opencode:p2");
    await fail(second, "m", 429, "x", Date.now() + 60_000);

    const locked = await pick("m");
    expect(locked.allRateLimited).toBe(true);
    expect(new Date(locked.retryAfter).getTime()).toBeLessThan(Date.now() + 120_000);
  });

  it("does not try the same way out twice in one request", async () => {
    usePools("p1");
    expect(await pick("m", {}, new Set(["noauth:opencode:p1"]))).toBeNull();
  });

  it("forgets everything once the model answers", async () => {
    await fail(await pick("m"), "m");
    const test = await pick("m", { ignoreLocks: true });
    await clearAccountError(test.lockId, { ...test, unlockOnSuccess: false }, "m");
    expect(kv.size).toBe(0);
  });

  it("is reached by a model test while locked, which unlocks every model", async () => {
    await fail(await pick("a"), "a");
    await fail(await pick("b"), "b");
    const test = await pick("a", { ignoreLocks: true });
    expect(test.unlockOnSuccess).toBe(true);
    await clearAccountError(test.lockId, test, "a");
    expect((await pick("b")).connectionName).toBe("Public");
  });
});

describe("a model test of an account", () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  beforeEach(() => db.getProviderConnections.mockResolvedValue([
    { id: "c", provider: "openai", isActive: true, testStatus: "unavailable", modelLock_m: future, modelLock_other: future },
  ]));

  it("is the only request that reaches a locked account", async () => {
    expect(await getProviderCredentials("openai", null, "m")).toMatchObject({ allRateLimited: true });
    expect(await getProviderCredentials("openai", null, "m", { ignoreLocks: true })).toMatchObject({ connectionId: "c" });
  });

  it("unlocks the account when it passes", async () => {
    const cred = await getProviderCredentials("openai", null, "m", { ignoreLocks: true });
    await clearAccountError("c", cred, "m");
    // The repo drops every lock and ladder of a connection that becomes active.
    expect(db.updateProviderConnection).toHaveBeenCalledWith("c", { testStatus: "active" });
  });

  it("neither shortens the lock nor climbs when it fails", async () => {
    db.getProviderConnections.mockResolvedValue([{ id: "c", provider: "openai", modelLock_m: future, backoffState: { modelLock_m: { quota_exhausted: 2 } } }]);
    const { cooldownMs } = await markAccountUnavailable("c", 429, "daily limit reached", "openai", "m");
    expect(cooldownMs).toBeGreaterThan(3_500_000);
    expect(db.updateProviderConnection.mock.calls[0][1].backoffState).toEqual({ modelLock_m: { quota_exhausted: 2 } });
  });
});
