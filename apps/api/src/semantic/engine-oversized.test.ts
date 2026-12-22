import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { parse } from "yaml";
import type { Principal } from "../access/principal.js";
import {
  startAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import {
  AnswerTooLarge,
  SemanticRefusal,
  type SemanticEngine,
} from "./engine.js";
import { AQL_LITERAL_MAX_BYTES } from "./aql-literals.js";

// An answer that is wide inside DuckDB (a literal repeated on every row) is
// built whole by anfra's canal-query worker before any paging. On 11 December
// 2026 a burst of such queries took the worker past the container's memory
// limit: the kernel killed it, anfra never started it again, and every later
// query answered 503 sidecar_unavailable until the container was restarted.
// This file starts anfra containers of its own, since a failing run leaves one
// unable to answer and the worker's shared warm anfra must not be left that way.

const principal: Principal = {
  kind: "person",
  id: "user_1",
  roles: ["viewer"],
  attributes: {},
  via: "api",
  client_id: null,
};

function docker(...dockerArguments: string[]): string {
  const done = spawnSync("docker", dockerArguments, { encoding: "utf8" });
  return `${done.stdout}${done.stderr}`;
}

function wideQuery(literalBytes: number): string {
  return `dimension fct_orders_base__order_lines.payload_0 = '${"x".repeat(literalBytes)}'; explore { dimensions { fct_orders_base__order_lines.order_line_id, fct_orders_base__order_lines.payload_0 } }`;
}

function wide(engine: SemanticEngine, literalBytes: number) {
  return engine.query(principal, {
    dataset: "ecommerce_sales",
    aql: wideQuery(literalBytes),
    limit: 50_000,
    answerMaxBytes: 8 * 1024 * 1024,
  });
}

async function smallAnswer(engine: SemanticEngine): Promise<number> {
  const answer = await engine.query(principal, {
    dataset: "ecommerce_sales",
    aql: "explore { measures { number_of_orders } }",
    limit: 10,
    answerMaxBytes: 64 * 1024,
    signal: AbortSignal.timeout(20_000),
  });
  return Number(answer.result.records[0]?.[0]);
}

/** The kernel's out-of-memory kills inside this container. */
function memoryKills(container: string): number {
  const events = docker(
    "exec",
    container,
    "cat",
    "/sys/fs/cgroup/memory.events",
  );
  return Number(/^oom_kill (\d+)$/mu.exec(events)?.[1]);
}

function canalRunning(container: string): boolean {
  // Read the container's own process table: `docker top` does not list it
  // reliably. The pattern's brackets keep this shell from matching itself.
  const found = docker(
    "exec",
    container,
    "sh",
    "-c",
    'for p in /proc/[0-9]*; do tr "\\0" " " < $p/cmdline 2>/dev/null; echo; done | grep -c "[c]anal" || true',
  );
  return Number(found.trim()) > 0;
}

function sidecarRunning(container: string, sidecar: string): boolean {
  // As above: "[s]idecars" does not match the shell that looks for it.
  const found = docker(
    "exec",
    container,
    "sh",
    "-c",
    `for p in /proc/[0-9]*; do tr "\\0" " " < $p/cmdline 2>/dev/null; echo; done | grep -c "[s]idecars/${sidecar}" || true`,
  );
  return Number(found.trim()) > 0;
}

function running(container: string): string {
  return docker("inspect", "--format", "{{.State.Running}}", container).trim();
}

let fixture: AnfraFixture;
// Every request the engine sends, to prove the refused shape never leaves.
const sent: Request[] = [];
const realFetch = globalThis.fetch;
const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
  if (input instanceof Request) sent.push(input.clone());
  return realFetch(input, init);
});

beforeAll(async () => {
  fixture = await startAnfraFixture("engine");
}, 300_000);

afterAll(() => {
  spy.mockRestore();
  fixture.close();
});

test("a burst of answers too wide for anfra is refused before anfra builds one", async () => {
  const orders = await smallAnswer(fixture.engine);
  const before = sent.length;
  const outcomes = await Promise.allSettled(
    Array.from({ length: 28 }, () => wide(fixture.engine, 73_000)),
  );
  // Not one of them left the api.
  expect(sent.length).toBe(before);
  for (const outcome of outcomes) {
    expect(outcome.status).toBe("rejected");
    const refusal = (outcome as PromiseRejectedResult).reason as unknown;
    expect(refusal).toBeInstanceOf(SemanticRefusal);
    expect(refusal).toMatchObject({
      reason: "limit",
      detail: { field: "aql", value: 73_000 },
    });
  }
  // anfra built none of them: its worker was not killed.
  expect(memoryKills(fixture.container)).toBe(0);
  expect(canalRunning(fixture.container)).toBe(true);
  expect(await smallAnswer(fixture.engine)).toBe(orders);
}, 120_000);

test("a wide constant in the structured input is refused before anfra sees it", async () => {
  const orders = await smallAnswer(fixture.engine);
  const before = sent.length;
  const constant = "x".repeat(73_000);
  const empty = { filters: [], conditions: [], sorts: [], dateDrills: [] };
  // One request per raw AQL field of the input, each carrying a 73,000-byte
  // constant or a call that builds a value of any width.
  const inputs = [
    [
      "input.conditions[0].expr",
      { ...empty, conditions: [{ expr: `order_line_id != '${constant}'` }] },
    ],
    [
      "input.conditions[0].expr",
      { ...empty, conditions: [{ expr: "repeat('a', 73000) != ''" }] },
    ],
    [
      "input.filters[0].field",
      {
        ...empty,
        filters: [
          { field: "repeat('a', 73000)", operator: "=", values: ["a"] },
        ],
      },
    ],
    [
      "input.sorts[0].field",
      { ...empty, sorts: [{ field: "space(73000)", direction: "asc" }] },
    ],
    [
      "input.dateDrills[0].grain",
      { ...empty, dateDrills: [{ field: "d", grain: "rpad('a', 73000)" }] },
    ],
  ] as const;
  const outcomes = await Promise.allSettled(
    inputs.flatMap(([, input]) =>
      Array.from({ length: 6 }, () =>
        fixture.engine.query(principal, {
          dataset: "ecommerce_sales",
          aql: "explore { measures { number_of_orders } }",
          input: input as never,
          limit: 50_000,
          answerMaxBytes: 8 * 1024 * 1024,
        }),
      ),
    ),
  );
  expect(sent.length).toBe(before);
  for (const [index, outcome] of outcomes.entries()) {
    expect(outcome.status).toBe("rejected");
    const refusal = (outcome as PromiseRejectedResult).reason as unknown;
    expect(refusal).toBeInstanceOf(SemanticRefusal);
    expect(refusal).toMatchObject({
      reason: "limit",
      detail: { field: inputs[Math.floor(index / 6)]?.[0] },
    });
  }
  expect(memoryKills(fixture.container)).toBe(0);
  expect(canalRunning(fixture.container)).toBe(true);
  expect(await smallAnswer(fixture.engine)).toBe(orders);
}, 120_000);

test("a literal at the limit reaches anfra and the answer cap refuses its answer", async () => {
  const orders = await smallAnswer(fixture.engine);
  // 4 KiB on each of the table's 21,000 rows is about 86 MB in the worker: far
  // over the 8 MiB answer cap, well under the container.
  const outcomes = await Promise.allSettled(
    Array.from({ length: 6 }, () =>
      wide(fixture.engine, AQL_LITERAL_MAX_BYTES),
    ),
  );
  for (const outcome of outcomes) {
    expect(outcome.status).toBe("rejected");
    expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(
      AnswerTooLarge,
    );
  }
  expect(memoryKills(fixture.container)).toBe(0);
  expect(canalRunning(fixture.container)).toBe(true);
  expect(await smallAnswer(fixture.engine)).toBe(orders);
}, 180_000);

/** The anfra health check of stack/compose.yml, as compose hands it to a shell. */
function composeHealthCheck(): string {
  const compose = parse(
    readFileSync(
      new URL("../../../../stack/compose.yml", import.meta.url),
      "utf8",
    ),
  ) as { services: { anfra: { healthcheck: { test: string[] } } } };
  const [shell, script] = compose.services.anfra.healthcheck.test;
  expect(shell).toBe("CMD-SHELL");
  // Compose reads $$ as a literal $.
  return (script as string).replaceAll("$$", "$");
}

test("the compose health check stops an anfra whose worker died, so it restarts", async () => {
  const own = await startAnfraFixture("engine");
  try {
    const check = composeHealthCheck();
    const run = () =>
      spawnSync("docker", ["exec", own.container, "sh", "-c", check]);
    // Healthy: the check passes and records that anfra answered.
    expect(run().status).toBe(0);
    // The kernel's out-of-memory killer took the DuckDB worker, as in the wedge.
    docker(
      "exec",
      own.container,
      "sh",
      "-c",
      'for p in /proc/[0-9]*; do case "$(tr "\\0" " " < $p/cmdline)" in *canal*) [ "${p#/proc/}" = "$$" ] || kill -9 ${p#/proc/};; esac; done',
    );
    expect(canalRunning(own.container)).toBe(false);
    // anfra stays up through three failed checks in a row ...
    for (let failed = 1; failed <= 3; failed += 1) {
      expect(run().status).not.toBe(0);
      // A stop is asynchronous: give an early one time to show.
      await new Promise((resolve) => setTimeout(resolve, 2000));
      expect(
        running(own.container),
        `still up after failure ${String(failed)}`,
      ).toBe("true");
    }
    // ... and the fourth stops it, so the restart policy starts it again.
    expect(run().status).not.toBe(0);
    const deadline = Date.now() + 30_000;
    let state = "true";
    while (state === "true" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      state = running(own.container);
    }
    // The fixture container is removed when it stops (docker run --rm).
    expect(state).not.toBe("true");
  } finally {
    try {
      own.close();
    } catch {
      // The container stopped by itself and docker is removing it (--rm).
    }
  }
}, 180_000);

/** One anfra answer read to its end and thrown away, straight to anfra. */
async function drain(
  origin: URL,
  aql: string,
  stop: AbortSignal,
  received: { answers: number; bytes: number },
) {
  try {
    const response = await fetch(new URL("/api/core.query", origin), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/plain" },
      body: JSON.stringify({
        dataset: "ecommerce_sales",
        lang: "aql",
        input: { weekStartDay: "monday" },
        query: aql,
      }),
      signal: stop,
    });
    const body = await response.arrayBuffer();
    if (response.status === 200) {
      received.answers += 1;
      received.bytes += body.byteLength;
    }
  } catch {
    // Aborted at the end of the test, or refused: the load only has to keep up.
  }
}

test("the compose health check passes for a minute while anfra is busy with legitimate queries", async () => {
  const own = await startAnfraFixture("engine");
  const stop = new AbortController();
  try {
    const check = composeHealthCheck();
    const run = () => {
      const started = performance.now();
      const done = spawnSync("docker", [
        "exec",
        own.container,
        "sh",
        "-c",
        check,
      ]);
      return {
        status: done.status,
        seconds: (performance.now() - started) / 1000,
      };
    };
    expect(run().status).toBe(0);
    // 24 readers keep anfra busy at once, each asking for a 21,000-row answer
    // with a 250-byte constant on every row (about 5 MB), over and over,
    // straight to anfra: four times the queries the api would let through at
    // its most (six, with one anfra process). This proves a busy anfra, a
    // CPU-bound one, answers its health check, at a width well inside its
    // memory. It is not the widest answer a reader may ask for: at 1,000
    // bytes the 24 readers took the container to its whole 2 GiB (measured on
    // the test VM), so a loaded host tipped the worker into the very
    // out-of-memory kill the check exists to catch, and the check was right
    // to fail. The widest legitimate answer, a 4,096-byte constant, is the
    // test above: it reaches anfra, is refused at the answer cap, and does
    // not kill the worker.
    const aql = wideQuery(250);
    const received = { answers: 0, bytes: 0 };
    const load = Array.from({ length: 24 }, async () => {
      while (!stop.signal.aborted)
        await drain(own.url, aql, stop.signal, received);
    });
    const checks: {
      status: number | null;
      seconds: number;
      said: string;
    }[] = [];
    // Twelve checks a minute, 5 seconds apart as compose runs them. The check
    // itself stops anfra once failures in a row add up to 12: four that say
    // degraded (a dead sidecar), twelve of any other kind, or a mix. So anfra
    // still running after each one is what production would have left up.
    for (let round = 0; round < 12; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      const one = run();
      // What a failed check saw, so a red says whether anfra was slow or its
      // worker was gone.
      checks.push({
        ...one,
        said:
          one.status === 0
            ? ""
            : `${docker("exec", own.container, "timeout", "10", "anfra", "status").trim().slice(0, 400)} oom_kill ${String(memoryKills(own.container))}`,
      });
      expect(running(own.container), JSON.stringify(checks.at(-1))).toBe(
        "true",
      );
    }
    stop.abort();
    await Promise.all(load);
    // The load really ran: dozens of whole answers of about 5 MB each.
    expect(received.answers).toBeGreaterThanOrEqual(24);
    expect(received.bytes).toBeGreaterThan(24 * 4 * 1024 * 1024);
    // A busy anfra may miss a check; say which, for the next reader.
    const missed = checks.filter((one) => one.status !== 0);
    console.info(
      `health check under load: ${String(missed.length)} of 12 checks failed ${JSON.stringify(missed)}`,
    );
    // compose gives a check ten seconds.
    for (const one of checks) expect(one.seconds).toBeLessThan(10);
    // The container kept clear of its limit, so a loaded host does not tip
    // the worker over.
    const peak = Number(
      docker("exec", own.container, "cat", "/sys/fs/cgroup/memory.peak").trim(),
    );
    console.info(
      `health check under load: container peak ${String(Math.round(peak / 1048576))} MiB of ${String(Math.round(own.inspect().memoryBytes / 1048576))} MiB`,
    );
    expect(peak).toBeLessThan(own.inspect().memoryBytes * 0.75);
    expect(memoryKills(own.container)).toBe(0);
  } finally {
    stop.abort();
    try {
      own.close();
    } catch {
      // Already gone.
    }
  }
}, 240_000);

/** Where anfra's port is published now: a restart may publish it anew. */
function publishedOrigin(container: string, last: URL): URL {
  const published = docker("port", container, "7878/tcp").split("\n")[0];
  return /^[\d.]+:\d+$/u.test(published ?? "")
    ? new URL(`http://${String(published)}`)
    : last;
}

/** Whether anfra compiles and answers a query it has not answered before. */
async function compilesAgain(origin: URL, round: number): Promise<boolean> {
  try {
    const response = await fetch(new URL("/api/core.query", origin), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/plain" },
      body: JSON.stringify({
        dataset: "ecommerce_sales",
        lang: "aql",
        input: { weekStartDay: "monday" },
        query: `explore { measures { number_of_orders } } // ${String(round)}`,
      }),
      signal: AbortSignal.timeout(5000),
    });
    await response.arrayBuffer();
    return response.status === 200;
  } catch {
    return false;
  }
}

/** Waits until Docker's own health check has passed, which arms its stop. */
async function healthyByDocker(container: string): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (
    !docker(
      "ps",
      "--filter",
      `id=${container}`,
      "--format",
      "{{.Status}}",
    ).includes("(healthy)")
  ) {
    expect(Date.now(), "anfra never became healthy").toBeLessThan(deadline);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

function restarts(container: string): string {
  return docker("inspect", "--format", "{{.RestartCount}}", container).trim();
}

/** Sends `signal` to the `anfra serve` process: STOP makes it miss /health. */
function signalServer(container: string, signal: "STOP" | "CONT"): void {
  const sent = docker(
    "exec",
    container,
    "sh",
    "-c",
    `for p in /proc/[0-9]*; do case "$(tr "\\0" " " < $p/cmdline 2>/dev/null)" in "anfra serve "*) kill -${signal} \${p#/proc/} && echo sent;; esac; done`,
  );
  expect(sent.trim()).toBe("sent");
}

/** The weighted count of failed checks in a row, as the health check keeps it. */
function failureCount(container: string): number {
  return Number(
    docker(
      "exec",
      container,
      "sh",
      "-c",
      "cat /tmp/anfra_failures 2>/dev/null | wc -c",
    ).trim(),
  );
}

// A server that misses /health is reported not_running, which counts 1: a
// slow anfra, such as one a build starves of CPU, is left about a minute.
test("a slow anfra that answers again within 30 seconds is not restarted", async () => {
  const own = await startAnfraFixture("engine", undefined, false, {
    restartLikeCompose: true,
  });
  try {
    await healthyByDocker(own.container);
    signalServer(own.container, "STOP");
    // Four missed checks: what a dead sidecar is stopped after.
    const stopped = performance.now();
    while (failureCount(own.container) < 4) {
      expect(performance.now() - stopped).toBeLessThan(60_000);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    signalServer(own.container, "CONT");
    console.info(
      `anfra stopped for ${((performance.now() - stopped) / 1000).toFixed(1)} s and continued`,
    );
    // The next good check clears the count.
    const continued = performance.now();
    while (failureCount(own.container) > 0) {
      expect(performance.now() - continued).toBeLessThan(30_000);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    expect(restarts(own.container)).toBe("0");
    expect(await compilesAgain(own.url, 0)).toBe(true);
  } finally {
    own.close();
  }
}, 240_000);

// A stopped process takes no TERM, so only the KILL 5 seconds later ends it.
test("an anfra that does not stop on TERM is killed and started again", async () => {
  const own = await startAnfraFixture("engine", undefined, false, {
    restartLikeCompose: true,
  });
  try {
    await healthyByDocker(own.container);
    signalServer(own.container, "STOP");
    const stopped = performance.now();
    while (restarts(own.container) === "0") {
      expect(
        performance.now() - stopped,
        "anfra was never restarted",
      ).toBeLessThan(150_000);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    const seconds = (performance.now() - stopped) / 1000;
    console.info(
      `anfra stopped answering: killed and started again after ${seconds.toFixed(1)} s`,
    );
    // Twelve checks 5 seconds apart, not the four of a dead sidecar.
    expect(seconds).toBeGreaterThan(45);
    let origin = own.url;
    let compiled = false;
    for (let round = 0; !compiled && round < 60; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      origin = publishedOrigin(own.container, origin);
      compiled = await compilesAgain(origin, round);
    }
    expect(compiled).toBe(true);
  } finally {
    own.close();
  }
}, 300_000);

// On 22 December 2026 (#962) a large export killed a sidecar under constant
// traffic, and each time exports failed for 65 to 86 seconds before anfra
// answered again. Both sidecars are covered: canal-query runs every query and
// anfra-node compiles every new one.
for (const sidecar of ["anfra-canal", "anfra-node"]) {
  test(`anfra compiles again within a minute after ${sidecar} dies under traffic`, async () => {
    const own = await startAnfraFixture("engine", undefined, false, {
      restartLikeCompose: true,
    });
    const stop = new AbortController();
    try {
      await healthyByDocker(own.container);
      // Eight callers that never pause, as the export loop of #962 did: four
      // asking for 5 MB answers, four for one number, through the kill and
      // the restart, at whichever port anfra has.
      let origin = own.url;
      const received = { answers: 0, bytes: 0 };
      const load = [wideQuery(250), "explore { measures { number_of_orders } }"]
        .flatMap((aql) => Array.from({ length: 4 }, () => aql))
        .map(async (aql) => {
          while (!stop.signal.aborted) {
            const before = received.answers;
            await drain(origin, aql, stop.signal, received);
            if (received.answers === before)
              await new Promise((resolve) => setTimeout(resolve, 20));
          }
        });
      await new Promise((resolve) => setTimeout(resolve, 5000));
      expect(received.answers).toBeGreaterThan(0);
      // The kernel's out-of-memory killer takes the sidecar, as in #962.
      docker(
        "exec",
        own.container,
        "sh",
        "-c",
        // The pattern matches this shell's own command line too.
        `for p in /proc/[0-9]*; do case "$(tr "\\0" " " < $p/cmdline 2>/dev/null)" in *sidecars/${sidecar}*) [ "\${p#/proc/}" = "$$" ] || kill -9 \${p#/proc/};; esac; done`,
      );
      const killed = performance.now();
      expect(sidecarRunning(own.container, sidecar)).toBe(false);
      expect(await compilesAgain(origin, 0)).toBe(false);
      let seconds = Number.POSITIVE_INFINITY;
      for (let round = 1; performance.now() - killed < 120_000; round += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        origin = publishedOrigin(own.container, origin);
        if (await compilesAgain(origin, round)) {
          seconds = (performance.now() - killed) / 1000;
          break;
        }
      }
      console.info(
        `${sidecar} killed under traffic: anfra compiled again after ${seconds.toFixed(1)} s`,
      );
      expect(seconds).toBeLessThan(60);
      // Docker started the same container again; nothing else did.
      expect(restarts(own.container)).toBe("1");
      stop.abort();
      await Promise.all(load);
    } finally {
      stop.abort();
      own.close();
    }
  }, 300_000);
}
