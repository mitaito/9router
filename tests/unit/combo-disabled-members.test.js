import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ disabled: {} }));

vi.mock("@/lib/localDb", () => ({
  getModelAliases: async () => ({}),
  getComboByName: async () => null,
  getProviderNodes: async ({ type }) => type === "openai-compatible"
    ? [{ id: "openai-compatible-chat-3eef", prefix: "kiraai" }]
    : [],
  getProviderConnections: async () => [],
}));

vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: async () => state.disabled,
}));

import { getDisabledComboMembers } from "../../src/sse/services/model.js";

const members = [
  "kiraai/deepseek-v4.1-flash-free",
  "openrouter/nvidia/nemotron-3.5-super-vl:free",
  "openrouter/qwen/qwen3-coder:free",
  "nested-combo",
];

describe("getDisabledComboMembers", () => {
  beforeEach(() => { state.disabled = {}; });

  it("reports nothing when no model is disabled", async () => {
    expect([...await getDisabledComboMembers(members)]).toEqual([]);
  });

  it("matches a compatible node's model stored under the node id", async () => {
    state.disabled = { "openai-compatible-chat-3eef": ["deepseek-v4.1-flash-free"] };
    expect([...await getDisabledComboMembers(members)]).toEqual(["kiraai/deepseek-v4.1-flash-free"]);
  });

  it("matches a built-in provider's model stored under its alias, slashes in the id included", async () => {
    state.disabled = { openrouter: ["nvidia/nemotron-3.5-super-vl:free"] };
    expect([...await getDisabledComboMembers(members)]).toEqual(["openrouter/nvidia/nemotron-3.5-super-vl:free"]);
  });

  it("leaves nested combo names to their own expansion", async () => {
    state.disabled = { openrouter: ["nested-combo"] };
    expect([...await getDisabledComboMembers(members)]).toEqual([]);
  });
});
