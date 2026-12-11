import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Principal } from "../access/principal.js";
import {
  startAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";

// PROBE (to become the regression test): a burst of oversized answers must not
// leave anfra unable to answer the next small query.

let fixture: AnfraFixture;

beforeAll(async () => {
  fixture = await startAnfraFixture("engine");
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

const WIDE = "x".repeat(Number(process.env.PROBE_LITERAL ?? 73_000));
const BURST = Number(process.env.PROBE_BURST ?? 16);
const HUGE = `dimension fct_orders_base__order_lines.payload_0 = '${WIDE}'; explore { dimensions { fct_orders_base__order_lines.order_line_id, fct_orders_base__order_lines.payload_0 } }`;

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

test("burst through the engine", async () => {
  console.log(await small("before"));
  const started = performance.now();
  const results = await Promise.allSettled(
    Array.from({ length: BURST }, () =>
      fixture.engine.query(principal, {
        dataset: "ecommerce_sales",
        aql: HUGE,
        limit: 50_000,
        answerMaxBytes: 8 * 1024 * 1024,
      }),
    ),
  );
  console.log(
    `burst of ${String(BURST)} done in ${String(Math.round(performance.now() - started))} ms:`,
    results.map((result) =>
      result.status === "fulfilled"
        ? "ok"
        : `${(result.reason as Error).name}: ${(result.reason as Error).message.slice(0, 80)}`,
    ),
  );
  for (const wait of [0, 2_000, 5_000, 10_000]) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    console.log(await small(`after +${String(wait)} ms`));
    console.log(
      sh([
        "stats",
        "--no-stream",
        "--format",
        "{{.CPUPerc}} {{.MemUsage}} {{.PIDs}}",
        fixture.container,
      ]),
    );
  }
  console.log(sh(["logs", "--tail", "40", fixture.container]));
  console.log(
    sh(["exec", fixture.container, "ps", "-eo", "pid,stat,rss,pcpu,args"]),
  );
  const final = await small("final");
  console.log(final);
  expect(final).toContain("ok");
}, 240_000);
