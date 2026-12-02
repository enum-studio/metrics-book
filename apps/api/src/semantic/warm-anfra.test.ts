import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { removeWarmAnfra, warmAnfraFixture } from "../../test/anfra-fixture.js";

function running(container: string): boolean {
  const inspected = spawnSync(
    "docker",
    ["inspect", "--format", "{{.State.Running}}", container],
    { encoding: "utf8" },
  );
  return inspected.status === 0 && inspected.stdout.trim() === "true";
}

it("hands every caller in a worker the same container and an engine of its own", async () => {
  const first = await warmAnfraFixture();
  const second = await warmAnfraFixture();
  expect(second.container).toBe(first.container);
  expect(second.engine).not.toBe(first.engine);
  first.close();
  expect(running(first.container)).toBe(true);
  expect((await second.engine.status()).ok).toBe(true);
});

it("refuses outside a Vitest worker of an API run", async () => {
  vi.stubEnv("VITEST_POOL_ID", "");
  vi.resetModules();
  try {
    const { warmAnfraFixture: outside } =
      await import("../../test/anfra-fixture.js");
    await expect(outside()).rejects.toThrow(
      "warm anfra belongs to a Vitest worker of an API run",
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it("removes one run's warm anfra by its label and leaves another run's", async () => {
  const mine = await warmAnfraFixture();
  const other = randomUUID().replaceAll("-", "");
  vi.stubEnv("MB_API_RUN_ID", other);
  vi.resetModules();
  try {
    const fixture = await import("../../test/anfra-fixture.js");
    const theirs = await fixture.warmAnfraFixture();
    expect(theirs.container).not.toBe(mine.container);
    removeWarmAnfra(other);
    expect(running(theirs.container)).toBe(false);
    expect(running(mine.container)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    removeWarmAnfra(other);
  }
}, 180_000);
