import { describe, expect, it } from "vitest";

import { PROVIDERS } from "../../open-sse/providers/index.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { resolveTransport } from "../../open-sse/services/provider.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";

const headersFor = (format) => {
  const credentials = { apiKey: "or-test", runtimeTransport: resolveTransport("openrouter", format) };
  const executor = new DefaultExecutor("openrouter");
  return { url: executor.buildUrl("openai/gpt-6-astra", true, 0, credentials), headers: executor.buildHeaders(credentials, true) };
};

describe("OpenRouter transports", () => {
  it("routes through the shared DefaultExecutor", () => {
    expect(getExecutor("openrouter")).toBeInstanceOf(DefaultExecutor);
  });

  it("keeps the Chat endpoint as the default", () => {
    expect(PROVIDERS.openrouter.baseUrl).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(PROVIDERS.openrouter.format).toBe("openai");
  });

  it("sends each client format to its own endpoint", () => {
    expect(resolveTransport("openrouter", "openai")?.baseUrl).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(resolveTransport("openrouter", "openai-responses")?.baseUrl).toBe("https://openrouter.ai/api/v1/responses");
    expect(resolveTransport("openrouter", "claude")?.baseUrl).toBe("https://openrouter.ai/api/v1/messages");
    // No Gemini endpoint: other formats still translate to the default Chat transport.
    expect(resolveTransport("openrouter", "gemini")).toBeNull();
  });

  it("sends bearer auth and the attribution headers on every endpoint", () => {
    for (const format of ["openai", "openai-responses", "claude"]) {
      const { headers } = headersFor(format);
      expect(headers.Authorization).toBe("Bearer or-test");
      expect(headers["HTTP-Referer"]).toBe(PROVIDERS.openrouter.headers["HTTP-Referer"]);
      expect(headers["X-Title"]).toBe(PROVIDERS.openrouter.headers["X-Title"]);
    }
  });

  it("adds anthropic-version only on the Messages endpoint", () => {
    const { url, headers } = headersFor("claude");
    expect(url).toBe("https://openrouter.ai/api/v1/messages");
    expect(headers["anthropic-version"]).toBeTruthy();
    expect(headers["x-api-key"]).toBeUndefined();
    expect(headersFor("openai-responses").headers["anthropic-version"]).toBeUndefined();
  });

  it("nests reasoning effort for the Responses endpoint", () => {
    // The provider-wide thinkingFormat is "openai" (top-level reasoning_effort); /responses needs it nested.
    const body = applyThinking("openai-responses", "openai/gpt-6-astra", { input: "hi", reasoning: { effort: "high" } }, "openrouter");
    expect(body.reasoning).toMatchObject({ effort: "high" });
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("sends Claude-shaped thinking on the Messages endpoint", () => {
    const body = applyThinking("claude", "openai/gpt-6-astra", { messages: [], thinking: { type: "enabled", budget_tokens: 4096 } }, "openrouter");
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(body.output_config?.effort).toBeTruthy();
  });

  it("keeps Chat requests on the provider-wide reasoning_effort", () => {
    const body = applyThinking("openai", "openai/gpt-6-astra", { messages: [], reasoning_effort: "high" }, "openrouter");
    expect(body.reasoning_effort).toBe("high");
  });
});
