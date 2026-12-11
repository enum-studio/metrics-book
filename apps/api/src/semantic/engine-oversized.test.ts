import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import type { Principal } from "../access/principal.js";
import {
  prepareAnfraFixture,
  startAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";

// PROBE (to become the regression test): a burst of oversized answers must not
// leave anfra unable to answer the next small query.

let fixture: AnfraFixture;

beforeAll(async () => {
  const state = prepareAnfraFixture();
  const original = readFileSync(
    join(state, "anfra_config/data_sources.yml"),
    "utf8",
  );
  const limit = process.env.PROBE_MEMORY_LIMIT;
  const changed =
    limit === undefined
      ? original
      : original.replace(
          "access_mode=read_only",
          `access_mode=read_only&memory_limit=${limit}`,
        );
  console.log(
    "PROBE data source path line:",
    changed
      .split("\n")
      .filter((line) => line.includes("path"))
      .join(" | "),
  );
  const folder = mkdtempSync(join(tmpdir(), "oversized-"));
  const file = join(folder, "data_sources.yml");
  writeFileSync(file, changed);
  chmodSync(file, 0o644);
  fixture = await startAnfraFixture("engine", file);
}, 300_000);

afterAll(() => {
  fixture.close();
});

const principal: Principal = {
  kind: "person",
  id: "user_1",
  roles: ["viewer"],
  attributes: {},
  via: "api",
  client_id: null,
};

function sh(dockerArguments: string[]): string {
  const done = spawnSync("docker", dockerArguments, { encoding: "utf8" });
  return `${done.stdout}${done.stderr}`;
}

async function small(label: string): Promise<string> {
  const started = performance.now();
  try {
    const answer = await fixture.engine.query(principal, {
      dataset: "ecommerce_sales",
      aql: "explore { measures { number_of_orders } }",
      limit: 10,
      answerMaxBytes: 64 * 1024,
      signal: AbortSignal.timeout(20_000),
    });
    return `${label}: ok ${String(answer.result.records.length)} rows in ${String(Math.round(performance.now() - started))} ms`;
  } catch (error) {
    return `${label}: FAILED after ${String(Math.round(performance.now() - started))} ms: ${String(error).slice(0, 300)}`;
  }
}

function stats(): string {
  return `${sh(["exec", fixture.container, "cat", "/sys/fs/cgroup/memory.events"]).replaceAll("\n", " ")} | ${sh(
    ["top", fixture.container, "-eo", "pid,rss,args"],
  )
    .split("\n")
    .filter((line) => /canal|anfra-node/u.test(line))
    .map((line) => line.trim().slice(0, 60))
    .join(" ; ")}`;
}

test("memory limit holds", async () => {
  const query = (literal: number) =>
    `dimension fct_orders_base__order_lines.payload_0 = '${"x".repeat(literal)}'; explore { dimensions { fct_orders_base__order_lines.order_line_id, fct_orders_base__order_lines.payload_0 } }`;
  const log = (line: string) => {
    console.log(`PROBE ${line} || ${stats()}`);
  };
  const ask = (literal: number) =>
    fixture.engine
      .query(principal, {
        dataset: "ecommerce_sales",
        aql: query(literal),
        limit: 50_000,
        answerMaxBytes: 8 * 1024 * 1024,
      })
      .then(
        () => "ok",
        (error: unknown) => {
          const detail = (error as { detail?: () => unknown }).detail?.();
          return `${String(error).slice(0, 90)} ${JSON.stringify(detail).slice(0, 160)}`;
        },
      );
  log("start");
  log(`single: ${await ask(73_000)}`);
  log(await small("after single"));
  log(`second: ${await ask(73_000)}`);
  log(await small("after second"));
  for (const count of [4, 16, 28]) {
    const outcomes = await Promise.all(
      Array.from({ length: count }, () => ask(73_000)),
    );
    log(
      `${String(count)} concurrent: ${JSON.stringify([...new Set(outcomes)])}`,
    );
    log(await small(`after ${String(count)}`));
  }
  const final = await small("final");
  console.log(final);
  console.log(
    "ANFRA LOG:",
    sh(["logs", fixture.container])
      .split("\n")
      .filter(
        (line) =>
          !/"event":"(rpc|http)\.request"/u.test(line) &&
          !line.includes('"method":"aql'),
      )
      .join("\n")
      .slice(0, 3000),
  );
  if (!final.includes(": ok")) throw new Error(final);
}, 280_000);
