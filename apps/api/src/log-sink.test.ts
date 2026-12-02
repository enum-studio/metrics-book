import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { logger } from "../test/log-sink.js";

vi.setConfig({ testTimeout: 30_000 });

function failWithLogSinkProbe(): never {
  logger.error("log sink probe line");
  throw new Error("intentional log sink probe failure");
}

function passAfterLoggingProbe(): string {
  logger.error("log sink probe line");
  return "passed";
}

// One nested run holds both probes, so the run pays its global setup once.
if (process.env.MB_TEST_LOG_SINK_PROBE === "1") {
  it("fails inside the log sink probe helper", () => {
    failWithLogSinkProbe();
  });
  it("passes after logging inside the log sink probe helper", () => {
    expect(passAfterLoggingProbe()).toBe("passed");
  });
}

it("prints a helper's error log beside its failure and nothing extra for a passing test", () => {
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "src/log-sink.test.ts",
      "-t",
      "log sink probe helper",
    ],
    {
      cwd: process.cwd(),
      // The nested run is a run of its own: its global setup makes and drops its databases.
      env: {
        ...process.env,
        MB_API_PARALLEL: undefined,
        MB_TEST_LOG_SINK_PROBE: "1",
        // A plain summary line, whatever the outer run's terminal.
        NO_COLOR: "1",
        FORCE_COLOR: undefined,
      },
      encoding: "utf8",
    },
  );
  if (result.error !== undefined) throw result.error;
  const output = result.stdout + result.stderr;
  expect(result.status, output).toBe(1);
  expect(output).toMatch(/Tests\s+1 failed \| 1 passed/);
  expect(output).toContain(
    "API error logs for fails inside the log sink probe helper:\n",
  );
  expect(output).toContain("log sink probe line");
  expect(output.split("API error logs").length - 1).toBe(1);
});
