// The account locking around the backoff policy: what is stored, and when it is forgotten.
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ getProviderConnections: vi.fn(), updateProviderConnection: vi.fn() }));
vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/network/connectionProxy", () => ({ pickProxyPoolId: vi.fn(), resolveConnectionProxyConfig: vi.fn() }));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const { markAccountUnavailable, clearAccountError } = await import("../../src/sse/services/auth.js");

let conn;
const saved = () => db.updateProviderConnection.mock.calls.at(-1)?.[1];
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  conn = { id: "c", provider: "openrouter", name: "c" };
  db.getProviderConnections.mockImplementation(async () => [conn]);
});

describe("markAccountUnavailable", () => {
  it("stores the ladder next to the lock", async () => {
    const { cooldownMs } = await markAccountUnavailable("c", 429, "daily limit reached", "openrouter", "m");
    expect(cooldownMs).toBeGreaterThanOrEqual(15 * 60_000);
    expect(saved()).toMatchObject({ backoffState: { modelLock_m: { quota_exhausted: 1 } }, backoffLevel: 1 });
  });

  it("locks until the time the provider reported, past the old 30 minute cap", async () => {
    const { cooldownMs } = await markAccountUnavailable("c", 429, "slow down", "openrouter", "m", Date.now() + 5 * 3_600_000);
    expect(cooldownMs).toBeGreaterThan(4.9 * 3_600_000);
  });

  it("leaves the account alone when the request was at fault", async () => {
    expect(await markAccountUnavailable("c", 400, "Bad request", "openrouter", "m")).toMatchObject({ shouldFallback: false });
    expect(db.updateProviderConnection).not.toHaveBeenCalled();
  });
});

describe("clearAccountError", () => {
  const past = new Date(Date.now() - 1000).toISOString();

  it("restarts only the model that answered", async () => {
    const backoffState = { modelLock_a: { quota_exhausted: 3 }, modelLock_b: { rate_limit: 2 } };
    await clearAccountError("c", { testStatus: "unavailable", lastError: "x", modelLock_a: past, modelLock_b: past, backoffState }, "b");
    expect(saved()).toMatchObject({ testStatus: "active", backoffState: { modelLock_a: { quota_exhausted: 3 } } });
  });

  it("restarts a model whose lock another model already cleaned up", async () => {
    await clearAccountError("c", { testStatus: "active", backoffState: { modelLock_a: { auth: 2 } } }, "a");
    expect(saved()).toMatchObject({ backoffState: {} });
  });

  it("writes nothing for a healthy account", async () => {
    await clearAccountError("c", { testStatus: "active", backoffState: {} }, "a");
    expect(db.updateProviderConnection).not.toHaveBeenCalled();
  });
});
