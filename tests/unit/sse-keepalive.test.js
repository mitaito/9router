// Client-facing SSE keepalive: proxies (Cloudflare 524, nginx) drop a response
// that is silent for too long. Slow upstreams get headers committed early, and
// idle streams get `: keepalive` comments — only between events, never inside one.
import { describe, it, expect } from "vitest";
import {
  withSseKeepalive,
  withIdleKeepalive,
  endsAtEventBoundary,
  appendTail,
  buildCommittedErrorBytes,
} from "../../open-sse/utils/sseKeepalive.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEEPALIVE = ": keepalive\n\n";

// SSE body that emits each [delayMs, text] step in order
function sseBody(steps) {
  return new ReadableStream({
    async start(controller) {
      for (const [delay, text] of steps) {
        if (delay) await sleep(delay);
        controller.enqueue(enc.encode(text));
      }
      controller.close();
    },
  });
}

const sseResponse = (steps) => new Response(sseBody(steps), { headers: { "Content-Type": "text/event-stream" } });
const jsonError = (status, message) => new Response(JSON.stringify({ error: { message } }), { status, headers: { "Content-Type": "application/json" } });
const later = (ms, value) => sleep(ms).then(() => value);

describe("endsAtEventBoundary", () => {
  it("detects complete events only", () => {
    expect(endsAtEventBoundary(enc.encode("data: {}\n\n"))).toBe(true);
    expect(endsAtEventBoundary(enc.encode("data: {}\r\n\r\n"))).toBe(true);
    expect(endsAtEventBoundary(enc.encode("event: content_block_delta\n"))).toBe(false);
    expect(endsAtEventBoundary(enc.encode("data: {\"a\""))).toBe(false);
    expect(endsAtEventBoundary(new Uint8Array())).toBe(false);
  });

  it("tracks the tail across chunks", () => {
    let tail = new Uint8Array();
    tail = appendTail(tail, enc.encode("data: {}\n"));
    expect(endsAtEventBoundary(tail)).toBe(false);
    tail = appendTail(tail, enc.encode("\n"));
    expect(endsAtEventBoundary(tail)).toBe(true);
    tail = appendTail(tail, enc.encode("event: x\n"));
    expect(endsAtEventBoundary(tail)).toBe(false);
  });
});

describe("withSseKeepalive", () => {
  it("returns a fast error untouched so status codes still reach the client", async () => {
    const res = await withSseKeepalive(Promise.resolve(jsonError(429, "rate limited")), { commitAfterMs: 200, intervalMs: 50 });
    expect(res.status).toBe(429);
    expect((await res.json()).error.message).toBe("rate limited");
  });

  it("passes a fast stream through byte-for-byte when it never goes idle", async () => {
    const res = await withSseKeepalive(Promise.resolve(sseResponse([[0, "data: a\n\n"], [5, "data: b\n\n"]])), { commitAfterMs: 200, intervalMs: 500 });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("data: a\n\ndata: b\n\n");
  });

  it("commits headers early and keeps the connection alive while upstream is slow", async () => {
    let committed = false;
    const res = await withSseKeepalive(later(250, sseResponse([[0, "data: done\n\n"]])), {
      commitAfterMs: 50, intervalMs: 60, onCommit: () => { committed = true; },
    });
    expect(committed).toBe(true);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text.startsWith(KEEPALIVE)).toBe(true);
    expect(text.split(KEEPALIVE).length - 1).toBeGreaterThanOrEqual(2);
    expect(text.endsWith("data: done\n\n")).toBe(true);
  });

  it("turns a late upstream error into a Claude error event", async () => {
    const res = await withSseKeepalive(later(80, jsonError(503, "All accounts unavailable")), {
      clientFormat: FORMATS.CLAUDE, commitAfterMs: 20, intervalMs: 1000,
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("event: error\n");
    expect(text).toContain("All accounts unavailable");
  });

  it("turns a late error into response.failed for Responses clients", async () => {
    const res = await withSseKeepalive(later(80, jsonError(502, "boom")), {
      clientFormat: FORMATS.OPENAI_RESPONSES, commitAfterMs: 20, intervalMs: 1000,
    });
    const text = await res.text();
    expect(text).toContain("event: response.failed\n");
    expect(text).toContain("boom");
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
  });

  it("turns a late rejection into an OpenAI error frame + [DONE]", async () => {
    const res = await withSseKeepalive(sleep(80).then(() => { throw new Error("exploded"); }), {
      clientFormat: FORMATS.OPENAI, commitAfterMs: 20, intervalMs: 1000,
    });
    const text = await res.text();
    expect(text).toContain("exploded");
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
  });

  it("rethrows a fast rejection like before", async () => {
    await expect(withSseKeepalive(Promise.reject(new Error("fast")), { commitAfterMs: 200, intervalMs: 50 })).rejects.toThrow("fast");
  });

  it("is a no-op wrapper when disabled", async () => {
    const original = jsonError(500, "x");
    expect(await withSseKeepalive(Promise.resolve(original), { commitAfterMs: 0, intervalMs: 0 })).toBe(original);
  });
});

describe("withIdleKeepalive", () => {
  it("writes keepalive during an idle gap between events", async () => {
    const res = withIdleKeepalive(sseResponse([[0, "data: a\n\n"], [200, "data: b\n\n"]]), 40);
    const text = await res.text();
    expect(text.startsWith("data: a\n\n")).toBe(true);
    expect(text).toContain(KEEPALIVE);
    expect(text.endsWith("data: b\n\n")).toBe(true);
    expect(text.replaceAll(KEEPALIVE, "")).toBe("data: a\n\ndata: b\n\n");
  });

  it("finds the boundary when an event's closing newline is its own chunk", async () => {
    // Passthrough enqueues "data: ...\n" then "\n" separately.
    const res = withIdleKeepalive(sseResponse([[0, "data: a\n"], [0, "\n"], [200, "data: b\n"], [0, "\n"]]), 40);
    const text = await res.text();
    expect(text).toContain(KEEPALIVE);
    expect(text.replaceAll(KEEPALIVE, "")).toBe("data: a\n\ndata: b\n\n");
  });

  it("never splits an event that arrives in pieces", async () => {
    const res = withIdleKeepalive(sseResponse([[0, "event: content_block_delta\n"], [200, "data: {\"x\":1}\n\n"]]), 40);
    expect(await res.text()).toBe("event: content_block_delta\ndata: {\"x\":1}\n\n");
  });

  it("leaves non-SSE and error responses alone", () => {
    const json = new Response("{}", { headers: { "Content-Type": "application/json" } });
    expect(withIdleKeepalive(json, 40)).toBe(json);
    const err = jsonError(500, "x");
    expect(withIdleKeepalive(err, 40)).toBe(err);
  });
});

describe("buildCommittedErrorBytes", () => {
  it("uses the Claude error event shape", () => {
    const text = dec.decode(buildCommittedErrorBytes(529, "overloaded", FORMATS.CLAUDE));
    expect(text.startsWith("event: error\ndata: ")).toBe(true);
    expect(JSON.parse(text.split("data: ")[1]).type).toBe("error");
  });
});
