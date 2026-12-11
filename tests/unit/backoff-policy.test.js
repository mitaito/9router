// How long an account stays locked after a failure: ladders, reported resets, no hammering.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKOFF_LADDERS, classifyFailure, nextCooldown, withoutBackoff } from "open-sse/services/backoffPolicy.js";
import { checkFallbackError } from "open-sse/services/accountFallback.js";
import { parseResetFromBody } from "open-sse/utils/rateLimitReset.js";
import { parseUpstreamError } from "open-sse/utils/error.js";

const NOW = Date.parse("2026-12-11T00:00:00Z");
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const LOCK = "modelLock_m";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(Math, "random").mockReturnValue(0);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const classify = (status, text, hasReset) => classifyFailure(status, text, checkFallbackError(status, text), hasReset);
const fail = (connection, status, errorText, extra = {}) => nextCooldown({
  connection, lockKey: LOCK, status, errorText, rule: checkFallbackError(status, errorText), ...extra,
});

describe("classifyFailure", () => {
  it.each([
    [429, "Too many requests", "rate_limit"],
    [429, "Quota exceeded: 10 requests per minute", "rate_limit"],
    [429, "GenerateRequestsPerMinutePerProjectPerModel quota exceeded", "rate_limit"],
    [413, "Request too large on tokens per minute (TPM)", "rate_limit"],
    [429, "You exceeded your current quota, please check your plan and billing details", "quota_exhausted"],
    [429, "Rate limit reached: requests per day (RPD)", "quota_exhausted"],
    [402, "Payment required", "quota_exhausted"],
    [403, "insufficient credit", "quota_exhausted"],
    [403, "Monthly usage limit reached", "quota_exhausted"],
    [503, "model is overloaded", "overloaded"],
    [401, "Invalid API key", "auth"],
    [403, "Forbidden", "auth"],
    [404, "model not found", "not_found"],
    [500, "boom", "transient"],
    [400, "improperly formed request", null],
  ])("%s %s is %s", (status, text, expected) => {
    expect(classify(status, text)).toBe(expected);
  });

  it("trusts a reported reset over quota wording, unless the limit is a long one", () => {
    expect(classify(429, "You exceeded your current quota", true)).toBe("rate_limit");
    expect(classify(429, "GenerateRequestsPerDayPerProjectPerModel-FreeTier", true)).toBe("quota_exhausted");
  });
});

describe("nextCooldown", () => {
  // Every lock runs out, then the next request fails the same way.
  const climb = (status, text, times) => {
    let connection = {};
    return Array.from({ length: times }, () => {
      const { cooldownMs, backoffState } = fail(connection, status, text);
      connection = { backoffState, [LOCK]: new Date(Date.now() + cooldownMs).toISOString() };
      vi.setSystemTime(Date.now() + cooldownMs + 1);
      return cooldownMs;
    });
  };

  it("doubles up to the ceiling of each class", () => {
    expect(climb(429, "Too many requests", 3)).toEqual([2 * SECOND, 4 * SECOND, 8 * SECOND]);
    expect(climb(429, "Too many requests", 20).at(-1)).toBe(30 * MINUTE);
    expect(climb(429, "daily limit reached", 3)).toEqual([15 * MINUTE, 30 * MINUTE, HOUR]);
    expect(climb(402, "no credit", 20).at(-1)).toBe(24 * HOUR);
    expect(climb(403, "Forbidden", 20).at(-1)).toBe(6 * HOUR);
    expect(climb(404, "nope", 20).at(-1)).toBe(HOUR);
    expect(climb(500, "boom", 20).at(-1)).toBe(5 * MINUTE);
  });

  it("sends far fewer requests to an account whose daily quota is gone", () => {
    let elapsed = 0;
    const attempts = climb(429, "daily limit reached", 10).filter((ms) => (elapsed += ms) < 24 * HOUR).length;
    expect(attempts).toBeLessThan(8); // about 295 before
  });

  it("climbs one step for requests that were in flight together", () => {
    let connection = {};
    for (let i = 0; i < 10; i++) {
      const { cooldownMs, backoffState } = fail(connection, 429, "Too many requests");
      connection = { backoffState, [LOCK]: new Date(Date.now() + cooldownMs).toISOString() };
    }
    expect(connection.backoffState[LOCK]).toEqual({ rate_limit: 1 });
  });

  it("keeps a ladder per class and per model", () => {
    const connection = { backoffState: { [LOCK]: { auth: 4 }, modelLock_other: { rate_limit: 7 } } };
    const { cooldownMs, backoffState } = fail(connection, 429, "Too many requests");
    expect(cooldownMs).toBe(2 * SECOND);
    expect(backoffState).toEqual({ [LOCK]: { auth: 4, rate_limit: 1 }, modelLock_other: { rate_limit: 7 } });
  });

  it("waits at least as long as the provider asked", () => {
    expect(fail({}, 429, "slow down", { resetsAtMs: NOW + 5 * HOUR }).cooldownMs).toBe(5 * HOUR);
  });

  it("still climbs when the provider keeps asking for one second", () => {
    const connection = { backoffState: { [LOCK]: { rate_limit: 5 } } };
    expect(fail(connection, 429, "slow down", { resetsAtMs: NOW + SECOND }).cooldownMs).toBe(64 * SECOND);
  });

  it("caps a reported reset at 24 hours unless it is exact", () => {
    const resetsAtMs = NOW + 72 * HOUR;
    expect(fail({}, 429, "x", { resetsAtMs }).cooldownMs).toBe(24 * HOUR);
    expect(fail({}, 429, "x", { resetsAtMs, exactReset: true }).cooldownMs).toBe(72 * HOUR);
  });

  it("never shortens a lock already in place", () => {
    const connection = { [LOCK]: new Date(NOW + 2 * HOUR).toISOString() };
    expect(fail(connection, 500, "boom").cooldownMs).toBe(2 * HOUR);
  });

  it("only ever adds jitter", () => {
    Math.random.mockReturnValue(1);
    expect(fail({}, 500, "boom").cooldownMs).toBe(Math.ceil(BACKOFF_LADDERS.transient.baseMs * 1.1));
  });

  it("forgets only the models that answered", () => {
    expect(withoutBackoff({ a: { auth: 1 }, b: { auth: 2 } }, ["a"])).toEqual({ b: { auth: 2 } });
    expect(withoutBackoff(undefined, ["a"])).toEqual({});
  });
});

describe("parseResetFromBody", () => {
  it.each([
    ['{"error":{"details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"23.5s"}]}}', 23.5 * SECOND],
    ['{"error":{"resets_in_seconds":3600}}', HOUR],
    [`{"error":{"resets_at":${NOW / 1000 + 7200}}}`, 2 * HOUR],
    ['{"reset_at":"2026-12-11T05:00:00Z"}', 5 * HOUR],
    [`{"error":{"metadata":{"headers":{"X-RateLimit-Reset":"${NOW + HOUR}"}}}}`, HOUR],
    ['{"retry_after":30}', 30 * SECOND],
    ['{"error":{"message":"Please retry in 10h23m5s."}}', 10 * HOUR + 23 * MINUTE + 5 * SECOND],
    ["Rate limit reached. Please try again in 7m12.5s. Upgrade for more", 7 * MINUTE + 12.5 * SECOND],
    ["Usage limit reached, try again in 2 hours and 5 minutes", 2 * HOUR + 5 * MINUTE],
    ["all accounts locked (reset after 2m 30s)", 150 * SECOND],
  ])("%s", (body, expected) => {
    expect(parseResetFromBody(body, NOW)).toBe(NOW + expected);
  });

  it.each([
    "", "Too many requests", '{"error":{"message":"limit 10 requests per minute"}}',
    '{"reset_at":"2020-01-01T00:00:00Z"}', '{"resets_in_seconds":0}', '{"retry_after":null}',
    "retry later in the models 3 section",
  ])("says nothing for %s", (body) => {
    expect(parseResetFromBody(body, NOW)).toBeNull();
  });
});

describe("parseUpstreamError", () => {
  const parse = (status, headers, body = "{}") => parseUpstreamError(new Response(body, { status, headers }));

  it("reads Retry-After on every status that can carry it", async () => {
    for (const status of [402, 403, 413, 429, 503]) {
      expect((await parse(status, { "retry-after": "120" })).resetsAtMs).toBe(NOW + 120 * SECOND);
    }
  });

  it("ignores rate limit headers that do not explain the failure", async () => {
    for (const status of [400, 401, 403, 500, 503]) {
      expect((await parse(status, { "x-ratelimit-reset": "3600" })).resetsAtMs).toBeUndefined();
    }
  });

  it("falls back to the body", async () => {
    expect((await parse(429, {}, '{"error":{"message":"try again in 5s"}}')).resetsAtMs).toBe(NOW + 5 * SECOND);
  });
});
