import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { afterEach, expect, test } from "vitest";
import {
  anfraProcesses,
  createEngineHealthProbe,
  createSemanticEngine,
} from "./engine.js";

// The api against stand-in anfra processes, one per loopback address on one
// port, as Docker's DNS answers one address per replica. Linux routes all of
// 127.0.0.0/8 to loopback; the test host and CI are Linux.

type Held = { address: string; release: () => void };

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  }
});

/** One stand-in anfra on each address, all on one port. */
async function standIns(addresses: readonly string[], hold?: string) {
  const seen: string[] = [];
  const held: Held[] = [];
  let port = 0;
  for (const address of addresses) {
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        seen.push(address);
        const answer = () => {
          if (request.url === "/api/core.status")
            response.end(
              JSON.stringify({
                repo: { id: "fixture" },
                server: { state: "healthy", instance_id: `run-${address}` },
              }),
            );
          else response.end(JSON.stringify({ sql: `select '${address}'` }));
        };
        if (address === hold) held.push({ address, release: answer });
        else answer();
      });
    });
    server.listen(port, address);
    await once(server, "listening");
    const bound = server.address();
    if (bound === null || typeof bound === "string") throw new Error("no port");
    port = bound.port;
    servers.push(server);
  }
  // A name of this test's own, so the shared pool resolves it to these.
  const anfraUrl = new URL(
    `http://anfra-${crypto.randomUUID()}.test:${String(port)}`,
  );
  anfraProcesses(anfraUrl, () => Promise.resolve(addresses));
  const engine = createSemanticEngine({
    anfraUrl,
    timeoutMs: 5_000,
    weekStarts: "monday",
  });
  await engine.processes?.();
  return { engine, anfraUrl, seen, held };
}

const compile = (engine: ReturnType<typeof createSemanticEngine>) =>
  engine.compile({
    dataset: "sales",
    aql: "explore { measures { probe: 1 } }",
  });

test("a lone request can use any free anfra process", async () => {
  const addresses = ["127.0.0.2", "127.0.0.3", "127.0.0.4"];
  const { engine, seen } = await standIns(addresses);
  for (let index = 0; index < 6; index += 1) await compile(engine);
  expect([...new Set(seen)].sort()).toEqual(addresses);
});

test("a request goes to the free process while another is busy", async () => {
  const { engine, seen, held } = await standIns(
    ["127.0.0.2", "127.0.0.3"],
    "127.0.0.2",
  );
  // Two at once: one per process, and the held one stays busy.
  const first = compile(engine);
  const second = compile(engine);
  await expect.poll(() => seen.length).toBe(2);
  expect(held).toHaveLength(1);
  const lone = await compile(engine);
  expect(lone.sql).toBe("select '127.0.0.3'");
  for (const each of held) each.release();
  await Promise.all([first, second]);
});

test("a process that refuses the connection is passed over for another", async () => {
  // 127.0.0.3 resolves but nothing listens there, as while a replica restarts.
  const { anfraUrl } = await standIns(["127.0.0.2"]);
  const url = new URL(anfraUrl);
  url.hostname = `anfra-${crypto.randomUUID()}.test`;
  anfraProcesses(url, () => Promise.resolve(["127.0.0.2", "127.0.0.3"]));
  const spread = createSemanticEngine({
    anfraUrl: url,
    timeoutMs: 5_000,
    weekStarts: "monday",
  });
  await spread.processes?.();
  const answers = await Promise.all(
    Array.from({ length: 4 }, () => compile(spread)),
  );
  expect(answers.map((each) => each.sql)).toEqual(
    Array.from({ length: 4 }, () => "select '127.0.0.2'"),
  );
});

test("the health probe asks every process and names each instance", async () => {
  const { anfraUrl } = await standIns(["127.0.0.2", "127.0.0.3"]);
  const probe = createEngineHealthProbe({
    anfraUrl,
    timeoutMs: 5_000,
    weekStarts: "monday",
  });
  expect(await probe()).toEqual({
    ok: true,
    processes: [
      { address: "127.0.0.2", ok: true, instance: "run-127.0.0.2" },
      { address: "127.0.0.3", ok: true, instance: "run-127.0.0.3" },
    ],
  });
});

test("one process down leaves anfra ready through the others", async () => {
  const { anfraUrl } = await standIns(["127.0.0.2"]);
  const url = new URL(anfraUrl);
  url.hostname = `anfra-${crypto.randomUUID()}.test`;
  anfraProcesses(url, () => Promise.resolve(["127.0.0.2", "127.0.0.3"]));
  const probe = createEngineHealthProbe({
    anfraUrl: url,
    timeoutMs: 5_000,
    weekStarts: "monday",
  });
  expect(await probe()).toEqual({
    ok: true,
    processes: [
      { address: "127.0.0.2", ok: true, instance: "run-127.0.0.2" },
      { address: "127.0.0.3", ok: false },
    ],
  });
});
