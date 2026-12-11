import { describe, expect, it, vi } from "vitest";
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: async () => "secret" }));
const { isModelTest, modelTestHeaders } = await import("../../src/sse/services/modelTest.js");
const request = (headers) => new Request("http://localhost/", { headers });

describe("isModelTest", () => {
  it("accepts only a request the dashboard signed", async () => {
    expect(await isModelTest(request(await modelTestHeaders()))).toBe(true);
    expect(await isModelTest(request({ "x-9r-model-test": "1" }))).toBe(false);
    expect(await isModelTest(request({}))).toBe(false);
    expect(await isModelTest(null)).toBe(false);
  });
});
