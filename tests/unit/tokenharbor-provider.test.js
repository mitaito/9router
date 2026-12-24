import { describe, expect, it } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS, PROVIDER_MODELS } from "../../open-sse/providers/index.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { resolveTransport } from "../../open-sse/services/provider.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";

describe("Token Harbor provider", () => {
  const entry = REGISTRY.find((e) => e.id === "tokenharbor");

  it("is registered as an OpenAI-compatible apikey provider", () => {
    expect(entry).toBeDefined();
    expect(entry.category).toBe("apikey");
    expect(entry.authType).toBe("apikey");
    expect(entry.alias).toBe("tokenharbor");
    expect(entry.aliases).toContain("th");
  });

  it("points at the verified OpenAI-compatible base URL", () => {
    expect(PROVIDERS.tokenharbor.baseUrl).toBe("https://tokenharbor.ai/v1/chat/completions");
    expect(PROVIDERS.tokenharbor.validateUrl).toBe("https://tokenharbor.ai/v1/models");
    // transport.format defaults to "openai" via the shared provider default
    expect(PROVIDERS.tokenharbor.format).toBe("openai");
  });

  it("declares no provider-wide thinkingFormat so each model resolves its own", () => {
    // Token Harbor forwards bodies verbatim. A provider-wide thinkingFormat
    // would override capabilities.js and force one wire format (e.g.
    // claude-adaptive) onto every model, which an OpenAI endpoint rejects.
    expect(PROVIDERS.tokenharbor.thinkingFormat).toBeUndefined();
  });

  it("enables dynamic model discovery and passthrough", () => {
    expect(entry.passthroughModels).toBe(true);
    expect(entry.modelsFetcher).toMatchObject({
      url: "https://tokenharbor.ai/v1/models",
      type: "openai",
    });
  });

  it("exposes a small seed of bare (unprefixed) model ids", () => {
    const ids = (PROVIDER_MODELS.tokenharbor || []).map((m) => m.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids).toContain("claude-opus-5.5");
    // Token Harbor does not prefix ids by upstream vendor
    expect(ids.every((id) => !id.includes("/"))).toBe(true);
  });

  it("routes through the shared DefaultExecutor (no custom adapter)", () => {
    expect(getExecutor("tokenharbor")).toBeInstanceOf(DefaultExecutor);
  });

  it("resolves per-model capabilities from the shared tables", () => {
    // Bare ids must still reach the canonical family patterns.
    expect(getCapabilitiesForModel("tokenharbor", "claude-opus-5.5")).toMatchObject({
      vision: true,
      reasoning: true,
      thinkingFormat: "claude-adaptive",
    });
    expect(getCapabilitiesForModel("tokenharbor", "gpt-6-astra")).toMatchObject({
      reasoning: true,
      thinkingFormat: "openai",
    });
  });

  it("does not invent capabilities for an uncatalogued model", () => {
    // Vision/reasoning must not be blanket-granted across the provider.
    const caps = getCapabilitiesForModel("tokenharbor", "some-unknown-model-x");
    expect(caps.vision).toBe(false);
    expect(caps.reasoning).toBe(false);
    expect(caps.thinkingFormat).toBeNull();
  });

  it("sends each client format to its own endpoint", () => {
    expect(resolveTransport("tokenharbor", "openai")?.baseUrl).toBe("https://tokenharbor.ai/v1/chat/completions");
    expect(resolveTransport("tokenharbor", "openai-responses")?.baseUrl).toBe("https://tokenharbor.ai/v1/responses");
    expect(resolveTransport("tokenharbor", "claude")?.baseUrl).toBe("https://tokenharbor.ai/v1/messages");
    // No Gemini endpoint: other formats still translate to the default Chat transport.
    expect(resolveTransport("tokenharbor", "gemini")).toBeNull();
  });

  it("sends the key as x-api-key with anthropic-version on the Messages endpoint", () => {
    const credentials = { apiKey: "th-test", runtimeTransport: resolveTransport("tokenharbor", "claude") };
    const executor = new DefaultExecutor("tokenharbor");
    expect(executor.buildUrl("deepseek-v4.1-flash", true, 0, credentials)).toBe("https://tokenharbor.ai/v1/messages");
    const headers = executor.buildHeaders(credentials, true);
    expect(headers["x-api-key"]).toBe("th-test");
    expect(headers["anthropic-version"]).toBeTruthy();
    expect(headers.Authorization).toBeUndefined();
  });

  it("sends Claude-shaped thinking on the Messages endpoint", () => {
    // gpt-6-astra's own thinkingFormat is Chat-shaped ("openai"); a Messages body cannot carry reasoning_effort.
    const body = applyThinking("claude", "gpt-6-astra", { messages: [], thinking: { type: "enabled", budget_tokens: 4096 } }, "tokenharbor");
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(body.output_config?.effort).toBeTruthy();
  });

  it("builds the Responses URL with bearer auth on the executor", () => {
    const credentials = { apiKey: "th-test", runtimeTransport: resolveTransport("tokenharbor", "openai-responses") };
    const executor = new DefaultExecutor("tokenharbor");
    expect(executor.buildUrl("gpt-6-astra", true, 0, credentials)).toBe("https://tokenharbor.ai/v1/responses");
    expect(executor.buildHeaders(credentials, true).Authorization).toBe("Bearer th-test");
  });

  it("nests reasoning effort for the Responses endpoint", () => {
    // gpt-6-astra resolves to the Chat-shaped "openai" thinkingFormat; on /responses the
    // transport's own thinkingFormat must win, or upstream gets a top-level reasoning_effort.
    const body = applyThinking("openai-responses", "gpt-6-astra", { input: "hi", reasoning: { effort: "high" } }, "tokenharbor");
    expect(body.reasoning).toMatchObject({ effort: "high" });
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("keeps every registry id unique after adding tokenharbor", () => {
    const ids = REGISTRY.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
