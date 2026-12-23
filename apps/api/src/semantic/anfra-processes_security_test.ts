import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { afterEach, expect, test } from "vitest";
import {
  anfraOutOfMemory,
  anfraProcesses,
  createSemanticEngine,
} from "./engine.js";
import type { Logger } from "../log.js";

// The api sends anfra calls across anfra's processes, the addresses Docker's
// DNS answers for ANFRA_URL's host. Two boundaries hold: a call goes only to
// an address of that answer, and a call goes to a second process only when
// the first refused the connection and so read nothing. A call anfra may have
// read, and so may have run on the warehouse, is never sent again by it. One
// answer is another matter: that the query ended for lack of memory. It has
// stopped running, so it goes to one more process, once.
// Stand-in processes listen on loopback addresses, one port; the test host
// is Linux, which routes all of 127.0.0.0/8 to loopback.

type Behaviour =
  "answer" | "drop_after_read" | "drop_mid_answer" | "out_of_memory";

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  }
});

/** A stand-in on each address, all on one port; DNS answers `resolved`. */
async function standIns(
  behaviours: Readonly<Record<string, Behaviour>>,
  resolved: readonly string[],
  logger?: Logger,
) {
  const received: string[] = [];
  let port = 0;
  for (const [address, behaviour] of Object.entries(behaviours)) {
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        received.push(address);
        if (behaviour === "drop_after_read") {
          request.socket.destroy();
          return;
        }
        if (behaviour === "drop_mid_answer") {
          response.writeHead(200, { "content-type": "application/json" });
          response.write('{"sql": "select');
          setTimeout(() => request.socket.destroy(), 20);
          return;
        }
        if (behaviour === "out_of_memory") {
          response.writeHead(422, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              error: {
                code: "query_failed",
                message:
                  "run query: Out of Memory Error: failed to pin block of size 256.0 KiB (427.8 MiB/428.0 MiB used)",
              },
            }),
          );
          return;
        }
        response.end(JSON.stringify({ sql: `select '${address}'` }));
      });
    });
    server.listen(port, address);
    await once(server, "listening");
    const bound = server.address();
    if (bound === null || typeof bound === "string") throw new Error("no port");
    port = bound.port;
    servers.push(server);
  }
  const anfraUrl = new URL(
    `http://anfra-${crypto.randomUUID()}.test:${String(port)}`,
  );
  const processes = anfraProcesses(anfraUrl, () => Promise.resolve(resolved));
  const engine = createSemanticEngine({
    anfraUrl,
    timeoutMs: 5_000,
    weekStarts: "monday",
    ...(logger !== undefined && { logger }),
  });
  await engine.processes?.();
  return { engine, received, processes };
}

const compile = (
  engine: ReturnType<typeof createSemanticEngine>,
  process?: string,
  probe = "probe",
) =>
  engine.compile({
    dataset: "sales",
    aql: `explore { measures { ${probe}: 1 } }`,
    ...(process !== undefined && { process }),
  });

test("a call anfra read before the connection dropped is never sent to another process", async () => {
  const { engine, received } = await standIns(
    { "127.0.0.2": "drop_after_read", "127.0.0.3": "drop_after_read" },
    ["127.0.0.2", "127.0.0.3"],
  );
  await expect(compile(engine)).rejects.toThrow();
  expect(received).toHaveLength(1);
});

test("a call whose answer broke off is never sent to another process", async () => {
  const { engine, received } = await standIns(
    { "127.0.0.2": "drop_mid_answer", "127.0.0.3": "drop_mid_answer" },
    ["127.0.0.2", "127.0.0.3"],
  );
  await expect(compile(engine)).rejects.toThrow();
  expect(received).toHaveLength(1);
});

test("a call goes to another process only after a refused connection, once", async () => {
  // 127.0.0.3 resolves and refuses, as a restarting replica does.
  const { engine, received } = await standIns({ "127.0.0.2": "answer" }, [
    "127.0.0.2",
    "127.0.0.3",
  ]);
  const answers = await Promise.all(
    Array.from({ length: 4 }, () => compile(engine)),
  );
  expect(answers.map((each) => each.sql)).toEqual(
    Array.from({ length: 4 }, () => "select '127.0.0.2'"),
  );
  expect(received).toEqual(Array.from({ length: 4 }, () => "127.0.0.2"));
});

test("a query that ended for lack of memory goes to one other process, once", async () => {
  const { engine, received } = await standIns(
    {
      "127.0.0.2": "out_of_memory",
      "127.0.0.3": "out_of_memory",
      "127.0.0.4": "out_of_memory",
    },
    ["127.0.0.2", "127.0.0.3", "127.0.0.4"],
  );
  const before = anfraOutOfMemory();
  await expect(compile(engine, undefined, "spread")).rejects.toMatchObject({
    status: 422,
    reason: "out_of_memory",
  });
  expect(received).toHaveLength(2);
  expect(new Set(received).size).toBe(2);
  // One second try, one refusal: what the monitoring counts.
  expect(anfraOutOfMemory()).toEqual({
    retried: before.retried + 1,
    refused: before.refused + 1,
  });
});

test("a query that ran out of memory is not repeated on the same process when the other one leaves", async () => {
  const resolved = ["127.0.0.2", "127.0.0.3"];
  const waiting = Promise.withResolvers<undefined>();
  const quiet = () => {};
  const { engine, received, processes } = await standIns(
    { "127.0.0.2": "out_of_memory", "127.0.0.3": "out_of_memory" },
    resolved,
    // Logged just before the pause between the two tries.
    {
      debug: quiet,
      info: quiet,
      warn: () => {
        waiting.resolve(undefined);
      },
      error: quiet,
    },
  );
  const before = anfraOutOfMemory();
  const refused = expect(
    compile(engine, undefined, "leaving"),
  ).rejects.toMatchObject({ reason: "out_of_memory" });
  await waiting.promise;
  resolved.splice(0, 2, ...received);
  const other = processes.take();
  other.down();
  other.release();
  expect(await processes.addresses()).toEqual(received);
  await refused;
  expect(received).toHaveLength(1);
  expect(anfraOutOfMemory()).toEqual({
    retried: before.retried,
    refused: before.refused + 1,
  });
});

test("a call meant for one process is not repeated when it ran out of memory", async () => {
  const { engine, received } = await standIns(
    { "127.0.0.2": "answer", "127.0.0.3": "out_of_memory" },
    ["127.0.0.2", "127.0.0.3"],
  );
  await expect(compile(engine, "127.0.0.3", "pinned")).rejects.toThrow();
  expect(received).toEqual(["127.0.0.3"]);
});

test("a query that ran out of memory keeps that answer when the other process is down", async () => {
  // 127.0.0.3 resolves and refuses. The first call goes to 127.0.0.2.
  const { engine, received } = await standIns(
    { "127.0.0.2": "out_of_memory" },
    ["127.0.0.2", "127.0.0.3"],
  );
  await expect(compile(engine, undefined, "other")).rejects.toMatchObject({
    reason: "out_of_memory",
  });
  expect(received).toEqual(["127.0.0.2"]);
});

test("a call is sent only to an address the resolver answered, whatever process it names", async () => {
  // 127.0.0.9 listens but is not in the answer for ANFRA_URL's host.
  const { engine, received } = await standIns(
    { "127.0.0.2": "answer", "127.0.0.9": "answer" },
    ["127.0.0.2"],
  );
  const answer = await compile(engine, "127.0.0.9");
  expect(answer.sql).toBe("select '127.0.0.2'");
  expect(received).toEqual(["127.0.0.2"]);
});
