// @vitest-environment node
import { expect, it, vi } from "vitest";
import { awaitCleanup, seedFailure } from "./stack-global-setup";

it("keeps the seed refusal readable without asking Vite to map a startup stack", () => {
  const error = seedFailure("The sample order query returned no row");
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toBe("The sample order query returned no row");
  expect(error.stack).toBe("Error: The sample order query returned no row");
});

it("kills a seed whose cleanup outlives the deadline and says so", async () => {
  const kill = vi.fn(() => true);
  const never = new Promise<unknown[]>(() => undefined);

  await expect(awaitCleanup({ kill }, never, 10)).rejects.toThrow(
    "Web seed cleanup did not exit within 0.01 s",
  );
  expect(kill).toHaveBeenCalledWith("SIGKILL");
});

it("accepts a seed that exits cleanly before the deadline", async () => {
  const kill = vi.fn(() => true);

  await awaitCleanup({ kill }, Promise.resolve([0, null]), 10_000);
  expect(kill).not.toHaveBeenCalled();
});

it("refuses a seed whose cleanup exits with a failure", async () => {
  const kill = vi.fn(() => true);

  await expect(
    awaitCleanup({ kill }, Promise.resolve([1, null]), 10_000),
  ).rejects.toThrow("Web seed cleanup exited with 1");
  expect(kill).not.toHaveBeenCalled();
});
