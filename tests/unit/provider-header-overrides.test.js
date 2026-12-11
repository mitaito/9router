// Custom headers a user sets for a provider: every provider, custom ones included.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ settings: {}, fetch: vi.fn() }));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => mocks.settings,
  updateSettings: async (patch) => Object.assign(mocks.settings, patch),
}));
vi.mock("@/models", () => ({
  getProviderNodeById: async (id) => ({ id }),
  deleteProviderNode: vi.fn(),
  deleteProviderConnectionsByProvider: vi.fn(),
}));
vi.mock("open-sse/utils/proxyFetch.js", async (original) => ({ ...(await original()), proxyAwareFetch: mocks.fetch }));

const { applyHeaderOverrides, supportsHeaderOverrides } = await import("open-sse/utils/headerOverrides.js");
const { DefaultExecutor } = await import("open-sse/executors/default.js");
const overrides = await import("../../src/app/api/providers/[id]/overrides/route.js");
const node = await import("../../src/app/api/provider-nodes/[id]/route.js");

const NODE = "openai-compatible-chat-1";
const params = (id) => ({ params: Promise.resolve({ id }) });
const read = async (id) => (await overrides.GET(null, params(id))).json();
const save = (id, headers) => overrides.PUT({ json: async () => ({ headers }) }, params(id));

beforeEach(() => {
  mocks.settings = {};
  mocks.fetch.mockReset().mockImplementation(async () => new Response("{}", { status: 200 }));
});

describe("applyHeaderOverrides", () => {
  it("replaces a header whatever its case", () => {
    expect(applyHeaderOverrides({ "User-Agent": "built-in", Accept: "a" }, { headers: { "user-agent": "mine" } }))
      .toEqual({ "user-agent": "mine", Accept: "a" });
  });

  it("leaves the headers alone without overrides", () => {
    expect(applyHeaderOverrides({ Accept: "a" }, null)).toEqual({ Accept: "a" });
  });
});

describe("sending", () => {
  it.each([
    [NODE, "X-Team", "Authorization"],
    ["anthropic-compatible-1", "X-Team", "x-api-key"],
  ])("sends them for a model of the custom provider %s", async (provider, name, authHeader) => {
    await new DefaultExecutor(provider).execute({
      model: "m",
      body: { messages: [] },
      stream: false,
      credentials: { apiKey: "k", providerSpecificData: { baseUrl: "https://example.test/v1" } },
      providerOverrides: { headers: { [name]: "core" } },
    });
    const { headers } = mocks.fetch.mock.calls[0][1];
    expect(headers[name]).toBe("core");
    expect(headers[authHeader]).toContain("k");
  });

  // An executor with its own execute() skips the base one, where overrides are applied.
  it("no executor drops them without being listed as unsupported", () => {
    const dir = join(__dirname, "../../open-sse/executors");
    const dropped = readdirSync(dir)
      .filter((file) => file.endsWith(".js"))
      .filter((file) => {
        const source = readFileSync(join(dir, file), "utf8");
        return /async execute\(/.test(source) && !/super\.execute\(|providerOverrides/.test(source);
      })
      .map((file) => file.slice(0, -3));
    expect(dropped.filter(supportsHeaderOverrides)).toEqual([]);
  });
});

describe("/api/providers/[id]/overrides", () => {
  it("is empty and editable for a custom provider", async () => {
    expect(await read(NODE)).toEqual({ supported: true, headers: {}, builtinHeaders: {} });
    expect((await save(NODE, { "X-Team": "core" })).status).toBe(200);
    expect((await read(NODE)).headers).toEqual({ "X-Team": "core" });
  });

  it("still refuses auth headers", async () => {
    expect((await save(NODE, { Authorization: "x" })).status).toBe(400);
  });

  it("is unsupported where 9Router sends no request of its own", async () => {
    expect((await read("devin-cli")).supported).toBe(false);
  });

  it("forgets the headers of a deleted custom provider only", async () => {
    await save(NODE, { "X-Team": "core" });
    await save("openai", { "X-Other": "kept" });
    await node.DELETE(null, params(NODE));
    expect(mocks.settings.providerOverrides).toEqual({ openai: { headers: { "X-Other": "kept" } } });
  });
});
