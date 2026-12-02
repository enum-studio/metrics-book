import { createServer, request, type ClientRequest } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { cerbosUrl } from "../../test/database.js";
import { AuthorizerUnavailable, createAuthorizer } from "./authorize.js";

const realTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function freezeDeadlines() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const clockTimeout = globalThis.setTimeout;
  const clockClearTimeout = globalThis.clearTimeout;
  const deadlines = new Set<ReturnType<typeof setTimeout>>();
  // HTTP's zero-delay body completion timers must run while authorization's
  // decision and queue clocks stand still.
  const timeout = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation((callback, milliseconds, ...args) => {
      if (milliseconds === undefined || milliseconds <= 1)
        return realTimeout(callback, milliseconds, ...args);
      const timer = clockTimeout(callback, milliseconds, ...args);
      deadlines.add(timer);
      return timer;
    });
  vi.spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
    if (typeof timer === "object" && deadlines.has(timer)) {
      deadlines.delete(timer);
      clockClearTimeout(timer);
    } else realClearTimeout(timer);
  });
  // AbortSignal.timeout uses Node's internal clock, so drive that deadline
  // through the same clock as queue admission while keeping real Cerbos I/O.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
    expect(milliseconds).toBe(2000);
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort(new DOMException("deadline", "TimeoutError"));
    }, milliseconds);
    return controller.signal;
  });
  return timeout;
}

// Real Cerbos answers, held on the return path to control occupied slots.
async function gated() {
  const pending = new Set<ClientRequest>();
  const gates: (() => void)[] = [];
  let open = false;
  const proxy = createServer((incoming, outgoing) => {
    const relay = request(
      new URL(incoming.url ?? "/", cerbosUrl()),
      {
        method: incoming.method,
        headers: incoming.headers,
      },
      (response) => {
        const release = () => {
          outgoing.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(outgoing);
        };
        gates.push(release);
        if (open) release();
      },
    );
    pending.add(relay);
    relay.on("close", () => pending.delete(relay));
    relay.on("error", (error) => outgoing.destroy(error));
    incoming.pipe(relay);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address();
  if (address === null || typeof address === "string")
    throw new Error("no port");
  onTestFinished(async () => {
    for (const relay of pending) relay.destroy();
    proxy.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      proxy.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  });
  const authorizer = createAuthorizer(
    new URL(`http://127.0.0.1:${String(address.port)}`),
  );
  const ask = () =>
    authorizer.authorize(
      {
        kind: "person",
        id: "queue-test",
        roles: ["admin"],
        attributes: {},
        via: "cli",
        client_id: "mb-cli",
      },
      "describe",
      [{ kind: "dataset", id: "d", attr: {} }],
    );
  return {
    gates,
    ready: async (count: number) => {
      const state = { expired: false };
      const giveUp = realTimeout(() => {
        state.expired = true;
      }, 30_000);
      try {
        while (gates.length < count) {
          if (state.expired)
            throw new Error(
              `Cerbos proxy did not receive ${String(count)} decisions`,
            );
          await delay(10);
        }
      } finally {
        realClearTimeout(giveUp);
      }
      expect(gates).toHaveLength(count);
    },
    ask,
    open: () => {
      open = true;
      gates.forEach((release) => {
        release();
      });
    },
  };
}

it("refuses a full queue immediately and bounds active calls to eight", async () => {
  const { gates, ask, open, ready } = await gated();
  const timeout = freezeDeadlines();
  const calls = Array.from({ length: 520 }, () => ask());
  const settled = Promise.allSettled(calls);
  const scheduled = timeout.mock.calls.length;
  const overflow = ask();
  expect(timeout.mock.calls).toHaveLength(scheduled);
  await expect(overflow).rejects.toBeInstanceOf(AuthorizerUnavailable);
  expect(performance.now()).toBe(0);
  await ready(8);
  expect(gates).toHaveLength(8);
  // A full queue must not prevent its admitted work from completing.
  open();
  expect((await settled).every((result) => result.status === "fulfilled")).toBe(
    true,
  );
}, 60_000);

it("expires waiting calls without sending them and releases failed slots", async () => {
  const { gates, ask, ready } = await gated();
  freezeDeadlines();
  const failures: unknown[] = [];
  const calls = Array.from({ length: 57 }, () =>
    ask().catch((error: unknown) => {
      failures.push(error);
      return error;
    }),
  );
  for (let batch = 0; batch < 5; batch++) {
    await ready((batch + 1) * 8);
    await vi.advanceTimersByTimeAsync(1999);
    expect(failures).toHaveLength(batch * 8);
    await vi.advanceTimersByTimeAsync(1);
    expect(await calls[batch * 8]).toBeInstanceOf(AuthorizerUnavailable);
  }
  expect(await calls.at(-1)).toBeInstanceOf(AuthorizerUnavailable);
  expect(failures.length).toBeGreaterThan(40);
  expect(gates.length).toBeGreaterThan(8);
  expect(gates.length).toBeLessThanOrEqual(48);
  await vi.advanceTimersByTimeAsync(2000);
  expect(
    (await Promise.all(calls)).every(
      (error) => error instanceof AuthorizerUnavailable,
    ),
  ).toBe(true);
}, 60_000);

it("starts the decision deadline after queue admission", async () => {
  const { gates, ask, ready } = await gated();
  freezeDeadlines();
  const calls = Array.from({ length: 8 }, () => ask());
  const queued = ask();
  const settled = Promise.allSettled([...calls, queued]);
  await ready(8);
  await vi.advanceTimersByTimeAsync(1300);
  gates.forEach((release) => {
    release();
  });
  await Promise.all(calls);
  await ready(9);
  await vi.advanceTimersByTimeAsync(1000);
  gates[8]?.();
  await expect(queued).resolves.toEqual([true]);
  await settled;
}, 60_000);
