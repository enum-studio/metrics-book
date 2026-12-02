// @vitest-environment node
import { expect, test } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { runCleanup } from "./check-ui-stack";

test("terminates a child even when disposal fails", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  const exited = once(child, "exit");
  const error = new Error("dispose failed");
  try {
    await expect(
      runCleanup(
        () => {
          throw error;
        },
        async () => {
          child.kill("SIGTERM");
          await exited;
        },
      ),
    ).rejects.toBe(error);
    expect(child.signalCode).toBe("SIGTERM");
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    await exited;
  }
});

test("finishes every cleanup and preserves the initiating failure", async () => {
  const original = new Error("seed delete failed");
  const completed: string[] = [];
  await expect(
    runCleanup(
      () => {
        throw original;
      },
      () => {
        completed.push("anfra");
        throw new Error("docker rm failed");
      },
      () => {
        completed.push("ops");
      },
      () => {
        completed.push("clone");
      },
    ),
  ).rejects.toBe(original);
  expect(completed).toEqual(["anfra", "ops", "clone"]);
});

test("reports a cleanup failure without an initiating error", async () => {
  const error = new Error("migrator end failed");
  let logEnded = false;
  await expect(
    runCleanup(
      () => {
        throw error;
      },
      () => {
        logEnded = true;
      },
    ),
  ).rejects.toBe(error);
  expect(logEnded).toBe(true);
});
