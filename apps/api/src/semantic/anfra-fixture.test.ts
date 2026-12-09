import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  prepareAnfraFixture,
  STATE,
  startAnfraFixture,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";

test("serves the core's AQL compiler v2, as the project image does", async () => {
  const { engine } = await warmAnfraFixture();
  // Compiler v1 names a constant itself; v2 refuses it unnamed.
  await expect(
    engine.compile({
      dataset: "ecommerce_sales",
      aql: "explore { measures { 1 } }",
    }),
  ).rejects.toMatchObject({ status: 422, code: "query_invalid" });
  const named = await engine.compile({
    dataset: "ecommerce_sales",
    aql: "explore { measures { one: 1 } }",
  });
  expect(named.sql).not.toBe("");
});

test("replaces an inherited semantic state before assigning workers", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "./apps/api/node_modules/tsx/dist/loader.mjs",
      "--input-type=module",
      "-e",
      `
delete process.env.MB_API_PARALLEL;
const { default: setup } = await import('./apps/api/test/global-setup.ts');
await setup();
console.log(process.env.MB_API_SEMANTIC_STATE);
`,
    ],
    {
      cwd: new URL("../../../../", import.meta.url),
      encoding: "utf8",
      env: { ...process.env, MB_API_SEMANTIC_STATE: "/stale/old-build" },
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim().split("\n").at(-1)).toMatch(
    /\/test\/semantic\/[a-f0-9]+\/entry$/u,
  );
});

test("refuses a fixture with an empty served catalog", async () => {
  expect(process.env.MB_API_SEMANTIC_STATE).toBeDefined();
  // The same state serves the healthy warm anfra in warm-anfra.test.ts.
  prepareAnfraFixture();
  const root = join(STATE, "../../empty-anfra-config");
  mkdirSync(root, { recursive: true });
  const empty = mkdtempSync(join(root, "config-"));
  chmodSync(empty, 0o755);
  try {
    const prepared = spawnSync(
      "uv",
      [
        "run",
        "python",
        "-c",
        `import sys
from pathlib import Path

from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

state, config = map(Path, sys.argv[1:])
DuckdbWarehouse(
    build_path=state / "build/build.duckdb",
    marts=state / "build/marts",
    anfra_config=config,
).prepare_serving(state / "build/manifest.json", config)
`,
        STATE,
        empty,
      ],
      { encoding: "utf8" },
    );
    expect(prepared.status, prepared.stderr).toBe(0);
    await expect(async () => {
      const fixture = await startAnfraFixture(
        "engine",
        join(empty, "data_sources.yml"),
        false,
        { anfraConfig: empty },
      );
      fixture.close();
    }).rejects.toThrow("empty served catalog; rebuild with uv run python");
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
}, 300_000);
