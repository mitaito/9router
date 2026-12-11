/**
 * How long a connection stays locked after an upstream failure.
 *
 * checkFallbackError() decides WHETHER an account is at fault; this module decides
 * for HOW LONG. Each class of failure climbs its own ladder (base, x2, ... max) and
 * starts over when the model succeeds. Without it an exhausted daily quota is retried
 * every few minutes all day, which looks like abuse to the provider.
 */
import { COOLDOWN_MS, MAX_RATE_LIMIT_COOLDOWN_MS, TRANSIENT_COOLDOWN_MS } from "../config/errorConfig.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

export const BACKOFF_LADDERS = {
  rate_limit: { baseMs: 2 * SECOND, maxMs: 30 * MINUTE },
  overloaded: { baseMs: 2 * SECOND, maxMs: 5 * MINUTE },
  quota_exhausted: { baseMs: 15 * MINUTE, maxMs: 24 * HOUR },
  auth: { baseMs: 2 * MINUTE, maxMs: 6 * HOUR },
  not_found: { baseMs: 2 * MINUTE, maxMs: HOUR },
  transient: { baseMs: TRANSIENT_COOLDOWN_MS, maxMs: 5 * MINUTE },
};

// Spread the unlock of accounts that were locked together. Only ever longer.
const JITTER = 0.1;

const SHORT_WINDOW = /per[ -]?(second|minute)|\b[rt]p[sm]\b/i;
const LONG_WINDOW = /per[ -]?(day|week|month)|daily|weekly|monthly|\b[rt]pd\b/i;
const QUOTA = /quota|usage.?limit|credit|billing|insufficient.{0,10}(balance|funds)/i;
const OVERLOADED = /capacity|overloaded/i;

/**
 * @param {number} status
 * @param {string|object} errorText
 * @param {object} rule - result of checkFallbackError()
 * @param {boolean} hasReset - the provider said when it will accept requests again
 * @returns {string|null} a BACKOFF_LADDERS key, or null to keep the rule's fixed cooldown
 */
export function classifyFailure(status, errorText, rule, hasReset = false) {
  if (rule.modelScoped) return null;

  const text = typeof errorText === "string" ? errorText : JSON.stringify(errorText || "");
  const limited = rule.newBackoffLevel != null;
  const byStatus = rule.cooldownMs === COOLDOWN_MS.unauthorized;

  if (hasReset || limited || (byStatus && (status === 402 || status === 403))) {
    if (SHORT_WINDOW.test(text)) return "rate_limit";
    // Some providers (Gemini) ask for a retry in seconds even when the daily quota is gone.
    if (LONG_WINDOW.test(text)) return "quota_exhausted";
    if (hasReset) return "rate_limit";
    if (status === 402 || QUOTA.test(text)) return "quota_exhausted";
  }
  if (limited) return OVERLOADED.test(text) ? "overloaded" : "rate_limit";
  if (byStatus && (status === 401 || status === 403)) return "auth";
  if (byStatus && status === 404) return "not_found";
  if (rule.cooldownMs === TRANSIENT_COOLDOWN_MS) return "transient";
  return null;
}

/**
 * @param {object} args
 * @param {object} args.connection - connection record the failure happened on
 * @param {string} args.lockKey - modelLock_* field about to be set
 * @param {number} args.status
 * @param {string|object} args.errorText
 * @param {object} args.rule - result of checkFallbackError()
 * @param {number|null} [args.resetsAtMs] - when the provider said it will accept requests again
 * @param {boolean} [args.exactReset] - trust resetsAtMs beyond MAX_RATE_LIMIT_COOLDOWN_MS
 * @returns {{ cooldownMs: number, level: number, backoffState: object }}
 */
export function nextCooldown({ connection, lockKey, status, errorText, rule, resetsAtMs = null, exactReset = false }) {
  const now = Date.now();
  const state = connection?.backoffState || {};
  const levels = state[lockKey] || {};
  const lockedMs = Math.max(0, (new Date(connection?.[lockKey] || 0).getTime() || 0) - now);
  const resetMs = resetsAtMs ? Math.max(0, resetsAtMs - now) : 0;
  const failure = classifyFailure(status, errorText, rule, resetMs > 0);

  let level = 0;
  let cooldownMs = rule.cooldownMs || 0;
  if (failure) {
    const { baseMs, maxMs } = BACKOFF_LADDERS[failure];
    // Requests already in flight when the lock was set fail together: one step, not one each.
    const previous = levels[failure] || 0;
    level = lockedMs > 0 ? Math.max(previous, 1) : previous + 1;
    const topLevel = Math.ceil(Math.log2(maxMs / baseMs)) + 1;
    level = Math.min(level, topLevel);
    cooldownMs = Math.min(baseMs * 2 ** (level - 1), maxMs) * (1 + Math.random() * JITTER);
  }

  const reported = exactReset ? resetMs : Math.min(resetMs, MAX_RATE_LIMIT_COOLDOWN_MS);
  // Never retry before the provider said to, and never shorten a lock already in place.
  cooldownMs = Math.ceil(Math.max(cooldownMs, reported, lockedMs));

  return {
    cooldownMs,
    level,
    backoffState: failure ? { ...state, [lockKey]: { ...levels, [failure]: level } } : state,
  };
}

/** Forget the ladders of locks a successful request proved wrong. */
export function withoutBackoff(backoffState, lockKeys) {
  return Object.fromEntries(Object.entries(backoffState || {}).filter(([key]) => !lockKeys.includes(key)));
}
