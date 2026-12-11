/**
 * When a provider will accept requests again, read from an error body.
 * The header side is parseRateLimitResetMs() in error.js.
 */
const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

const DURATION = /(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)(?![a-z])/gi;
const RETRY_PHRASE = /(?:try again|retry|resets?|available|wait)\s+(?:again\s+)?(?:in|after|for)\s+(?:about\s+)?((?:\d+(?:\.\d+)?\s*[a-z]+[\s,]*(?:and\s+)?)+)/i;

function durationMs(text) {
  let total = 0;
  for (const [, amount, unit] of String(text).matchAll(DURATION)) {
    const key = /^(ms|milli)/i.test(unit) ? "ms" : unit[0].toLowerCase();
    total += Number(amount) * UNIT_MS[key];
  }
  return total > 0 ? Math.ceil(total) : null;
}

// Unix time in seconds or milliseconds, or a date string.
function timestampMs(value) {
  if (typeof value === "number" || /^\d+(\.\d+)?$/.test(String(value))) {
    const number = Number(value);
    if (number < 1e9) return null;
    return number >= 1e12 ? number : number * 1000;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

const secondsFromNow = (value, now) => {
  const number = Number(value);
  if (Number.isFinite(number)) return number > 0 ? now + number * 1000 : null;
  const ms = durationMs(value);
  return ms ? now + ms : timestampMs(value);
};

const FIELDS = {
  retrydelay: secondsFromNow,
  retryafter: secondsFromNow,
  retryafterseconds: secondsFromNow,
  resetsinseconds: secondsFromNow,
  resetinseconds: secondsFromNow,
  retryafterms: (value, now) => (Number(value) > 0 ? now + Number(value) : null),
  resetsat: timestampMs,
  resetat: timestampMs,
  quotaresettimestamp: timestampMs,
  xratelimitreset: timestampMs,
};

function fromFields(node, now, depth = 0) {
  if (!node || typeof node !== "object" || depth > 6) return null;
  let earliest = null;
  for (const [key, value] of Object.entries(node)) {
    const read = FIELDS[key.toLowerCase().replace(/[^a-z]/g, "")];
    const at = read && (typeof value === "string" || typeof value === "number")
      ? read(value, now)
      : fromFields(value, now, depth + 1);
    // A body may list several windows. The backoff ladder covers a guess that is too short.
    if (at && at > now && (!earliest || at < earliest)) earliest = at;
  }
  return earliest;
}

/**
 * @param {string} bodyText
 * @param {number} [now]
 * @returns {number|null} ms epoch, or null when the body does not say
 */
export function parseResetFromBody(bodyText, now = Date.now()) {
  if (!bodyText) return null;
  try {
    const at = fromFields(JSON.parse(bodyText), now);
    if (at) return Math.ceil(at);
  } catch { /* not JSON: read the text */ }

  const phrase = String(bodyText).slice(0, 4000).match(RETRY_PHRASE);
  const ms = phrase && durationMs(phrase[1]);
  return ms ? now + ms : null;
}
