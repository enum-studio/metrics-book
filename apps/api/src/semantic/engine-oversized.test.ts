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

function quietLogs(): string {
  return sh(["logs", fixture.container])
    .split("\n")
    .filter((line) => !/"event":"(rpc|http)\.request"/u.test(line))
    .filter((line) => !line.includes('"level":"INFO","method":"aql'))
    .join("\n");
}

async function oversized(count: number): Promise<string[]> {
  const results = await Promise.allSettled(
    Array.from({ length: count }, () =>
      fixture.engine.query(principal, {
        dataset: "ecommerce_sales",
        aql: HUGE,
        limit: 50_000,
        answerMaxBytes: 8 * 1024 * 1024,
      }),
    ),
  );
  return results.map((result) =>
    result.status === "fulfilled"
      ? "ok"
      : `${(result.reason as Error).name}: ${(result.reason as Error).message.slice(0, 60)}`,
  );
}

test("burst through the engine", async () => {
  console.log(await small("before"));
  for (const count of [1, 1, 4, BURST]) {
    const started = performance.now();
    const outcome = await oversized(count);
    console.log(
      `${String(count)} oversized in ${String(Math.round(performance.now() - started))} ms:`,
      JSON.stringify([...new Set(outcome)]),
    );
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const after = await small(`after ${String(count)}`);
    console.log(after);
    console.log(
      sh(["top", fixture.container, "-eo", "pid,stat,rss,args"]).slice(0, 1500),
    );
    if (!after.includes(": ok")) break;
  }
  console.log(
    "ANFRA LOG (without request lines):\n",
    quietLogs().slice(0, 6000),
  );
  for (const wait of [5_000, 15_000]) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    console.log(await small(`recovery +${String(wait)} ms`));
  }
  const final = await small("final");
  console.log(final);
  expect(final).toContain(": ok");
}, 240_000);
