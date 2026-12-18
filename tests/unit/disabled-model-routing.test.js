// A model disabled on the provider page is never sent upstream: a combo skips it,
// and a direct call (by name or through the capacity adapter) is refused.
import { describe, it, expect, vi, beforeEach } from "vitest";

const fx = vi.hoisted(() => ({
  combos: [
    { id: "c1", name: "Main", models: ["openai/model-a", "openai/model-b"] },
    { id: "c2", name: "Outer", models: ["Main"] },
  ],
  disabled: {},
}));
const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  handleChatCore: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback" }),
  getModelAliases: async () => ({}),
  getComboByName: async (name) => fx.combos.find((c) => c.name === name) || null,
  getProviderNodes: async () => [],
  getCombos: async () => fx.combos,
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => fx.disabled }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => fx.combos }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => null }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(),
  extractApiKey: () => null,
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_p, c) => c,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));

const { handleChat } = await import("../../src/sse/handlers/chat.js");

const chat = (model) => handleChat(new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
}));
const calledModels = () => mocks.handleChatCore.mock.calls.map(([{ modelInfo }]) => modelInfo.model);

beforeEach(() => {
  vi.clearAllMocks();
  fx.disabled = {};
  mocks.getProviderCredentials.mockResolvedValue({ connectionId: "conn", connectionName: "mock" });
  mocks.handleChatCore.mockImplementation(async () => ({
    success: true,
    response: Response.json({ choices: [{ message: { content: "ok" } }] }),
  }));
});

describe("disabled models", () => {
  it("a combo skips its disabled member without calling it", async () => {
    fx.disabled = { openai: ["model-a"] };
    const res = await chat("Main");
    expect(res.status).toBe(200);
    expect(calledModels()).toEqual(["model-b"]);
  });

  it("a nested combo skips its disabled member too", async () => {
    fx.disabled = { openai: ["model-a"] };
    const res = await chat("Outer");
    expect(res.status).toBe(200);
    expect(calledModels()).toEqual(["model-b"]);
  });

  it("a combo whose members are all disabled answers 503 without any upstream call", async () => {
    fx.disabled = { openai: ["model-a", "model-b"] };
    const res = await chat("Main");
    expect(res.status).toBe(503);
    expect((await res.json()).error.message).toContain('All models in combo "Main" are disabled');
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });

  it("a direct call to a disabled model is refused before credential lookup", async () => {
    fx.disabled = { openai: ["model-a"] };
    const res = await chat("openai/model-a");
    expect(res.status).toBe(404);
    expect((await res.json()).error.message).toContain("Model openai/model-a is disabled");
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
    expect(mocks.handleChatCore).not.toHaveBeenCalled();
  });

  it("an enabled model is served as before", async () => {
    fx.disabled = { openai: ["model-a"] };
    const res = await chat("openai/model-b");
    expect(res.status).toBe(200);
    expect(calledModels()).toEqual(["model-b"]);
  });
});
