import { once } from "node:events";
import type { Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { answer } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import { ANONYMOUS_LIMITS } from "../config.js";
import { createTileAnswers } from "./anonymous-tiles.js";
import { bufferedQueryResponse } from "./query-response.js";

const SETTINGS = {
  tileAnswers: 3,
  tileAnswersPerAddress: 2,
  waitMs: 200,
  tileSendMs: 60_000,
  tileSendBytesPerSecond: 1024,
};
/**
 * More than the kernel's buffers take for a client that reads nothing, and
 * enough that a body sent as one piece would still hold its place at the end.
 */
const UNREAD = Buffer.alloc(256 * 1024 * 1024);

const servers: Server[] = [];
const sockets: Socket[] = [];
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function start(settings: Partial<typeof SETTINGS> = {}) {
  const answers = createTileAnswers({ ...SETTINGS, ...settings });
  const app = new Hono<AppEnv>().get("/:address/:size", (c) =>
    answer(c, () =>
      answers.send(c.env, c.req.param("address"), c.req.raw.signal, () =>
        c.req.param("size") === "fails"
          ? Promise.reject(new Error("no tile"))
          : Promise.resolve(
              bufferedQueryResponse(
                c.req.param("size") === "large" ? UNREAD : Buffer.alloc(10),
                {},
              ),
            ),
      ),
    ),
  );
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  servers.push(server as Server);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    answers,
    get: (path: string, signal?: AbortSignal) =>
      fetch(`http://127.0.0.1:${String(port)}${path}`, { signal }),
    /** Asks for a large answer and never reads it. */
    hold: async (address: string) => {
      const before = answers.held;
      const socket = connect(port, "127.0.0.1");
      sockets.push(socket);
      socket.on("error", () => undefined);
      socket.pause();
      socket.write(`GET /${address}/large HTTP/1.1\r\nHost: api\r\n\r\n`);
      await vi.waitFor(() => {
        expect(answers.held).toBe(before + 1);
      });
      return socket;
    },
  };
}

it("counts an answer until its client has read it, for each address and for all", async () => {
  const { answers, get, hold } = await start();
  const first = await hold("a");
  await hold("a");
  // The handlers returned long ago; their answers still sit in memory.
  const refused = await get("/a/small");
  expect(refused.status).toBe(503);
  expect(refused.headers.get("retry-after")).toBe("5");
  expect(await refused.json()).toMatchObject({ error: "unavailable" });

  expect((await get("/b/small")).status).toBe(200);
  await hold("b");
  expect((await get("/c/small")).status).toBe(503);

  const waiting = get("/a/small");
  first.destroy();
  expect((await waiting).status).toBe(200);
  await vi.waitFor(() => {
    expect(answers.held).toBe(2);
  });
});

it("gives the place back when the answer is sent, while its connection stays open", async () => {
  const { answers, get } = await start({ tileAnswers: 1 });
  for (let index = 0; index < 5; index++) {
    const response = await get("/a/small");
    expect(response.status).toBe(200);
    await response.arrayBuffer();
  }
  expect((await get("/a/fails")).status).toBe(500);
  await vi.waitFor(() => {
    expect(answers.held).toBe(0);
  });
});

it("cuts a client that stops reading, so nobody keeps a place", async () => {
  const { answers, hold } = await start({
    tileSendMs: 500,
    // What the kernel takes at once counts as read, so the pace is above that.
    tileSendBytesPerSecond: 32 * 1024 ** 2,
  });
  const socket = await hold("a");
  await vi.waitFor(
    () => {
      expect(answers.held).toBe(0);
    },
    { timeout: 4_000 },
  );
  const closed = once(socket, "close");
  let read = 0;
  socket.on("data", (data) => (read += data.length));
  socket.resume();
  await closed;
  expect(read).toBeLessThan(UNREAD.byteLength);
});

it("gives the place of a request that ended while it waited to the next one", async () => {
  const { answers, get, hold } = await start({ waitMs: 5_000 });
  const first = await hold("a");
  await hold("a");
  const gone = new AbortController();
  const left = get("/a/large", gone.signal).catch((error: unknown) => error);
  await vi.waitFor(() => {
    expect(answers.waiting).toBe(1);
  });
  gone.abort();
  expect(await left).toBeInstanceOf(Error);
  const next = get("/a/small");
  first.destroy();
  expect((await next).status).toBe(200);
  await vi.waitFor(() => {
    expect([answers.held, answers.waiting]).toEqual([1, 0]);
  });
});

it("lets one map view through for an address and four such addresses at once", () => {
  expect(ANONYMOUS_LIMITS).toMatchObject({
    tileAnswers: 128,
    tileAnswersPerAddress: 32,
  });
});
