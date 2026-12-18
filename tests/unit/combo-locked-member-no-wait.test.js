import { describe, expect, it, vi, afterEach } from "vitest";
import { handleComboChat, markAnsweredLocally } from "../../open-sse/services/combo.js";

// "overloaded" earns a 2s backoff: short enough that the combo waits before the next member.
const overloaded = () => Response.json({ error: { message: "[or/m] Model overloaded" } }, { status: 503 });

async function runCombo(first) {
  const success = Response.json({ choices: [{ message: { content: "Hello" } }] });
  const handleSingleModel = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(success);
  const log = { info: vi.fn(), warn: vi.fn() };
  const pending = handleComboChat({
    body: { messages: [{ role: "user", content: "Hello" }] },
    models: ["or/m", "kr/n"],
    handleSingleModel, log,
    comboName: "locked-member", comboStrategy: "fallback",
  });
  return { pending, success, handleSingleModel, log };
}

describe("combo wait before the next member", () => {
  afterEach(() => vi.useRealTimers());

  it("moves on at once when the member answered without calling upstream", async () => {
    vi.useFakeTimers();
    const { pending, success, handleSingleModel, log } = await runCombo(markAnsweredLocally(overloaded()));
    await vi.advanceTimersByTimeAsync(0);
    expect(handleSingleModel).toHaveBeenCalledTimes(2);
    await expect(pending).resolves.toBe(success);
    expect(log.info.mock.calls.flat().join(" ")).not.toMatch(/waiting/);
  });

  it("still waits after an upstream transient failure", async () => {
    vi.useFakeTimers();
    const { pending, success, handleSingleModel } = await runCombo(overloaded());
    await vi.advanceTimersByTimeAsync(0);
    expect(handleSingleModel).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(handleSingleModel).toHaveBeenCalledTimes(2);
    await expect(pending).resolves.toBe(success);
  });
});
