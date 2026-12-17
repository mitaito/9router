// Keep client-facing SSE responses alive through reverse proxies.
//
// Proxies in front of the gateway drop a response that sends no byte for too
// long (Cloudflare 524 after ~120s, nginx proxy_read_timeout 60s). Two gaps hit that:
//  1. Before headers: the route awaits upstream headers, and account/combo
//     fallback can chain several upstream attempts before anything is returned.
//  2. Mid-stream: thinking, prefill or a buffering translator can stay silent.
//
// SSE comment lines (`: ...`) are ignored by spec-compliant parsers (Anthropic
// and OpenAI SDKs included), so they carry no content. A comment is only written
// at an event boundary, never inside a partially written event.
import { FORMATS } from "../translator/formats.js";
import { HTTP_STATUS, SSE_EARLY_COMMIT_MS, SSE_KEEPALIVE_INTERVAL_MS } from "../config/runtimeConfig.js";
import { buildStreamErrorBytes, formatSSE } from "./streamHelpers.js";
import { buildErrorBody } from "./error.js";
import { SSE_HEADERS_CORS } from "./sseConstants.js";

const encoder = new TextEncoder();
export const KEEPALIVE_BYTES = encoder.encode(": keepalive\n\n");
const TIMED_OUT = Symbol("timedOut");

export function isSseResponse(response) {
  return (response?.headers?.get?.("content-type") || "").toLowerCase().includes("text/event-stream");
}

const toBytes = (chunk) => (typeof chunk === "string" ? encoder.encode(chunk) : chunk);

// True when the bytes end a complete SSE event ("\n\n" or "\r\n\r\n").
export function endsAtEventBoundary(chunk) {
  const bytes = toBytes(chunk);
  const n = bytes?.length || 0;
  if (n < 2 || bytes[n - 1] !== 10) return false;
  return bytes[n - 2] === 10 || (n >= 4 && bytes[n - 2] === 13 && bytes[n - 3] === 10 && bytes[n - 4] === 13);
}

// Last <=4 output bytes across chunks: passthrough emits an event's closing
// "\n" as its own 1-byte chunk, so a per-chunk check never sees a boundary.
export function appendTail(tail, chunk) {
  const bytes = toBytes(chunk);
  if (!bytes?.length) return tail;
  if (bytes.length >= 4) return bytes.slice(-4);
  const merged = new Uint8Array(tail.length + bytes.length);
  merged.set(tail);
  merged.set(bytes, tail.length);
  return merged.slice(-4);
}

// Terminal error frame in the client's wire format, for after 200 was committed.
export function buildCommittedErrorBytes(statusCode, message, clientFormat) {
  if (clientFormat !== FORMATS.OPENAI_RESPONSES) return buildStreamErrorBytes(statusCode, message, clientFormat);
  const { error } = buildErrorBody(statusCode, message);
  const failed = formatSSE({
    event: "response.failed",
    data: {
      type: "response.failed",
      response: { id: `resp_${Date.now()}`, status: "failed", error: { type: error.type, code: error.code || "upstream_error", message: error.message } },
    },
  }, FORMATS.OPENAI_RESPONSES);
  return encoder.encode(`${failed}data: [DONE]\n\n`);
}

async function readErrorMessage(response) {
  const text = await response.text().catch(() => "");
  try {
    const json = JSON.parse(text);
    const msg = json?.error?.message || json?.message || json?.error;
    if (typeof msg === "string" && msg) return msg;
  } catch { /* not JSON */ }
  return text.replace(/<[^>]*>/g, "").trim().slice(0, 500) || "Upstream request failed";
}

// Resolve the late result of an early-committed request into what to stream:
// the SSE body on success, otherwise one terminal error frame.
async function toStreamSource(response, clientFormat) {
  if (response?.ok && response.body && isSseResponse(response)) return { body: response.body };
  if (!response) {
    return { bytes: buildCommittedErrorBytes(HTTP_STATUS.BAD_GATEWAY, "Empty upstream response", clientFormat) };
  }
  const status = response.ok ? HTTP_STATUS.BAD_GATEWAY : response.status;
  const message = response.ok ? "Upstream returned a non-streaming response" : await readErrorMessage(response);
  return { bytes: buildCommittedErrorBytes(status, message, clientFormat) };
}

/**
 * ReadableStream that forwards `source` and writes `: keepalive` whenever
 * nothing was written for `intervalMs` and the output sits at an event boundary.
 * @param {Promise<{body?: ReadableStream, bytes?: Uint8Array}>} source
 */
export function createKeepaliveStream(source, { intervalMs, sendInitial = false } = {}) {
  let reader = null;
  let timer = null;
  let closed = false;
  let lastWriteAt = Date.now();
  // Nothing written yet counts as a boundary.
  let tail = encoder.encode("\n\n");

  const stop = () => {
    closed = true;
    if (timer) { clearInterval(timer); timer = null; }
  };

  return new ReadableStream({
    start(controller) {
      if (sendInitial) controller.enqueue(KEEPALIVE_BYTES);
      if (intervalMs > 0) {
        timer = setInterval(() => {
          if (closed || !endsAtEventBoundary(tail) || Date.now() - lastWriteAt < intervalMs) return;
          try {
            controller.enqueue(KEEPALIVE_BYTES);
            lastWriteAt = Date.now();
          } catch { stop(); }
        }, Math.max(100, Math.floor(intervalMs / 3)));
        timer.unref?.();
      }
    },

    async pull(controller) {
      try {
        if (!reader) {
          const resolved = await source;
          if (closed) { resolved?.body?.cancel?.().catch?.(() => {}); return; }
          if (!resolved?.body) {
            stop();
            if (resolved?.bytes) controller.enqueue(resolved.bytes);
            controller.close();
            return;
          }
          reader = resolved.body.getReader();
        }
        const { done, value } = await reader.read();
        if (closed) return;
        if (done) {
          stop();
          controller.close();
          return;
        }
        controller.enqueue(value);
        lastWriteAt = Date.now();
        tail = appendTail(tail, value);
      } catch (error) {
        stop();
        try { controller.error(error); } catch { /* already closed */ }
      }
    },

    cancel(reason) {
      stop();
      if (reader) return reader.cancel(reason).catch(() => {});
      Promise.resolve(source)
        .then((resolved) => resolved?.body?.cancel?.(reason))
        .catch(() => {});
    },
  });
}

// Wrap a successful SSE response so idle gaps get keepalive comments.
export function withIdleKeepalive(response, intervalMs = SSE_KEEPALIVE_INTERVAL_MS) {
  if (!(intervalMs > 0) || !response?.ok || !response.body || !isSseResponse(response)) return response;
  return new Response(createKeepaliveStream(Promise.resolve({ body: response.body }), { intervalMs }), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Keep a streaming request alive while `work` (Promise<Response>) is pending.
 * If it settles within `commitAfterMs`, its response is returned as is (status
 * codes intact, so client retry logic still sees 429/5xx), plus idle keepalive.
 * Otherwise a 200 SSE response is committed now and keepalives flow until the
 * result arrives; a late error becomes a terminal error event in `clientFormat`.
 */
export async function withSseKeepalive(work, {
  clientFormat = FORMATS.OPENAI,
  commitAfterMs = SSE_EARLY_COMMIT_MS,
  intervalMs = SSE_KEEPALIVE_INTERVAL_MS,
  onCommit = null,
} = {}) {
  const pending = Promise.resolve(work);
  if (!(commitAfterMs > 0) || !(intervalMs > 0)) return withIdleKeepalive(await pending, intervalMs);

  let commitTimer;
  const first = await Promise.race([
    pending.then((response) => ({ response }), (error) => ({ error })),
    new Promise((resolve) => { commitTimer = setTimeout(() => resolve(TIMED_OUT), commitAfterMs); }),
  ]);
  clearTimeout(commitTimer);

  if (first !== TIMED_OUT) {
    if (first.error) throw first.error;
    return withIdleKeepalive(first.response, intervalMs);
  }

  onCommit?.();
  const source = pending.then(
    (response) => toStreamSource(response, clientFormat),
    (error) => ({ bytes: buildCommittedErrorBytes(HTTP_STATUS.SERVER_ERROR, error?.message || "Internal error", clientFormat) }),
  );
  return new Response(createKeepaliveStream(source, { intervalMs, sendInitial: true }), {
    status: 200,
    headers: { ...SSE_HEADERS_CORS, "X-Accel-Buffering": "no" },
  });
}
