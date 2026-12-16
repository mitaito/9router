// updateCustomModel replaces the editable fields instead of merging them:
// a capability or limit the user clears in the edit modal must actually
// disappear, while identity and untouched fields survive.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-update-custom-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

const find = async (providerAlias, id) =>
  (await db.getCustomModels()).find((m) => m.providerAlias === providerAlias && m.id === id);

describe("updateCustomModel", () => {
  it("replaces caps so a cleared capability disappears", async () => {
    await db.addCustomModel({
      providerAlias: "oc-test",
      id: "model-a",
      type: "llm",
      name: "Model A",
      caps: { vision: true, reasoning: true, contextWindow: 200000 },
    });

    const updated = await db.updateCustomModel({
      providerAlias: "oc-test",
      id: "model-a",
      type: "llm",
      caps: { reasoning: true, maxOutput: 8192 },
    });
    expect(updated).toBe(true);

    const row = await find("oc-test", "model-a");
    expect(row.name).toBe("Model A");
    expect(row.caps).toStrictEqual({ reasoning: true, maxOutput: 8192 });
  });

  it("drops caps entirely when none are sent", async () => {
    await db.addCustomModel({ providerAlias: "oc-test", id: "model-b", type: "llm", caps: { vision: true } });
    await db.updateCustomModel({ providerAlias: "oc-test", id: "model-b", type: "llm", caps: {} });
    expect((await find("oc-test", "model-b")).caps).toBeUndefined();
  });

  it("returns false for an unknown model and writes nothing", async () => {
    expect(await db.updateCustomModel({ providerAlias: "oc-test", id: "missing", type: "llm", caps: { vision: true } })).toBe(false);
    expect(await find("oc-test", "missing")).toBeUndefined();
  });
});
