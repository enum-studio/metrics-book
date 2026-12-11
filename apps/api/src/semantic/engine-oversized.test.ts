import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, test } from "vitest";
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

async function restart(): Promise<void> {
  sh(["restart", fixture.container]);
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if ((await small("wait")).includes(": ok")) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("anfra did not come back");
}

async function raw(
  label: string,
  body: Record<string, unknown>,
  accept: string,
  readLimit: number,
): Promise<string> {
  const started = performance.now();
  const controller = new AbortController();
  try {
    const response = await fetch(new URL("/api/core.query", fixture.url), {
      method: "POST",
      headers: { "content-type": "application/json", accept },
      body: JSON.stringify({
        dataset: "ecommerce_sales",
        lang: "aql",
        input: { weekStartDay: "monday" },
        ...body,
      }),
      signal: controller.signal,
    });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    let bytes = 0;
    let lines = 0;
    for (;;) {
      const { value, done } = (await reader.read()) as {
        value: Uint8Array;
        done: boolean;
      };
      if (done) break;
      bytes += value.byteLength;
      for (const byte of value) if (byte === 10) lines += 1;
      if (bytes > readLimit) {
        controller.abort();
        break;
      }
    }
    return `${label}: status ${String(response.status)} bytes ${String(bytes)} lines ${String(lines)} in ${String(Math.round(performance.now() - started))} ms`;
  } catch (error) {
    return `${label}: ${String(error).slice(0, 200)} after ${String(Math.round(performance.now() - started))} ms`;
  }
}

test("what anfra does", async () => {
  const query = (literal: number) =>
    `dimension fct_orders_base__order_lines.payload_0 = '${"x".repeat(literal)}'; explore { dimensions { fct_orders_base__order_lines.order_line_id, fct_orders_base__order_lines.payload_0 } }`;
  const log = (line: string) => {
    console.log(`PROBE ${line} || ${stats()}`);
  };
  log("start");
  // E2: does a stream honour page_size?
  log(
    await raw(
      "stream page_size=5 literal=73000",
      { query: query(73_000), page_size: 5 },
      "application/x-ndjson",
      50_000_000,
    ),
  );
  log(
    await raw(
      "stream page_size=50000 literal=100",
      { query: query(100), page_size: 50_000 },
      "application/x-ndjson",
      50_000_000,
    ),
  );
  log(
    await raw(
      "json page_size=10 literal=73000",
      { query: query(73_000), page_size: 10 },
      "application/json",
      50_000_000,
    ),
  );
  // E4: abort a mid-size stream after 1 MB.
  log(
    await raw(
      "stream no page_size literal=5000 abort at 1MB",
      { query: query(5_000) },
      "application/x-ndjson",
      1_000_000,
    ),
  );
  log(await small("after abort"));
  // E1: the one oversized query, through the engine, with anfra's detail.
  try {
    await fixture.engine.query(principal, {
      dataset: "ecommerce_sales",
      aql: query(73_000),
      limit: 50_000,
      answerMaxBytes: 8 * 1024 * 1024,
    });
  } catch (error) {
    const detail = (error as { detail?: () => unknown }).detail?.();
    log(
      `engine oversized: ${String(error).slice(0, 120)} detail ${JSON.stringify(detail).slice(0, 600)}`,
    );
  }
  log(await small("after first oversized"));
  try {
    await fixture.engine.query(principal, {
      dataset: "ecommerce_sales",
      aql: query(73_000),
      limit: 50_000,
      answerMaxBytes: 8 * 1024 * 1024,
    });
  } catch (error) {
    log(`engine oversized 2: ${String(error).slice(0, 120)}`);
  }
  log(await small("after second oversized"));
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
      .slice(0, 5000),
  );
  await restart();
  log(await small("after restart"));
}, 240_000);
