import { afterEach, expect, it, vi } from "vitest";
import { CONTRACT, openBridge, type Bridge, type Call } from "./bridge";

const ORIGIN = "https://purchasing.example.com";

type Answer = {
  id?: unknown;
  ok?: boolean;
  value?: unknown;
  error?: { code: string; message: string };
  event?: string;
};

/** A window that keeps the ports it is handed, as the app's page would. */
function appWindow() {
  const given: { message: unknown; target: string; port: MessagePort }[] = [];
  return {
    given,
    postMessage: (message: unknown, target: string, ports: MessagePort[]) => {
      const [port] = ports;
      if (port !== undefined) given.push({ message, target, port });
    },
  };
}

function say(
  source: unknown,
  origin = ORIGIN,
  data: unknown = { type: "mb.hello", contract: CONTRACT },
) {
  dispatchEvent(Object.assign(new Event("message"), { source, origin, data }));
}

/** Listens on a port and asks over it. */
function talk(port: MessagePort) {
  const heard: Answer[] = [];
  port.onmessage = ({ data }: MessageEvent<Answer>) => {
    heard.push(data);
  };
  return {
    heard,
    ask: (message: unknown) => {
      port.postMessage(message);
    },
  };
}

let bridge: Bridge | undefined;
const ports: MessagePort[] = [];
afterEach(() => {
  bridge?.close();
  for (const port of ports.splice(0)) port.close();
  vi.restoreAllMocks();
});

function start(calls: Record<string, Call> = {}) {
  const frame = appWindow();
  const onOpen = vi.fn();
  const onClose = vi.fn();
  bridge = openBridge({
    view: () => frame as unknown as Window,
    origin: ORIGIN,
    hello: () => ({
      theme: "dark",
      language: "en",
      path: "/orders",
      permissions: ["see_orders"],
      labels: { see_orders: "See orders" },
    }),
    calls,
    onOpen,
    onClose,
  });
  const port = (at: number) => {
    const found = frame.given[at]?.port;
    if (found === undefined) throw new Error(`No port ${String(at)}`);
    ports.push(found);
    return found;
  };
  return { frame, onOpen, onClose, port, opened: bridge };
}

/** Long enough for a message that should not come to have come. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

it("answers a hello with one port, to the exact origin", () => {
  const { frame, onOpen } = start();
  say(frame);
  expect(frame.given).toHaveLength(1);
  expect(frame.given[0]?.target).toBe(ORIGIN);
  expect(frame.given[0]?.message).toEqual({
    type: "mb.port",
    contract: "trial-1",
    theme: "dark",
    language: "en",
    path: "/orders",
    permissions: ["see_orders"],
    labels: { see_orders: "See orders" },
  });
  expect(onOpen).toHaveBeenCalledTimes(1);
});

it("hears no other window and no other origin", () => {
  const { frame, onOpen } = start();
  say(appWindow());
  say(null);
  say(window);
  // The frame's own window after it moved to another site.
  for (const origin of [
    "https://evil.example",
    "null",
    "",
    `${ORIGIN}.evil.example`,
    `${ORIGIN}:8443`,
    "http://purchasing.example.com",
  ])
    say(frame, origin);
  expect(frame.given).toEqual([]);
  expect(onOpen).not.toHaveBeenCalled();
});

it("loses the port when the page that greeted late is gone", async () => {
  const { frame, onOpen, onClose, port, opened } = start();
  // The first page's load ends, and only then does it say hello.
  opened.loaded();
  say(frame);
  expect(onOpen).toHaveBeenCalledTimes(1);
  // It goes, and its end of the channel with it; the next page is silent.
  port(0).close();
  await vi.waitFor(() => {
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  opened.loaded();
  expect(onClose).toHaveBeenCalledTimes(1);
  // The port before this one closing says nothing of the one that is open.
  say(frame);
  say(frame);
  port(1).close();
  await settle();
  expect(onOpen).toHaveBeenCalledTimes(3);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("takes no hello of another kind or contract", () => {
  const { frame } = start();
  for (const data of [
    null,
    "mb.hello",
    ["mb.hello"],
    { type: "mb.hello" },
    { type: "mb.hello", contract: "trial-0" },
    { type: "mb.port", contract: CONTRACT },
  ])
    say(frame, ORIGIN, data);
  expect(frame.given).toEqual([]);
});

it("replaces the port on a new hello: the old one is dead, its answers too", async () => {
  const late = Promise.withResolvers<string>();
  const slow = vi.fn<Call>(() => late.promise);
  const { frame, port } = start({ slow, can: () => true });
  say(frame);
  const old = talk(port(0));
  old.ask({ id: 1, call: "slow", args: null });
  await vi.waitFor(() => {
    expect(slow).toHaveBeenCalledTimes(1);
  });
  say(frame);
  expect(slow.mock.calls[0]?.[1].aborted).toBe(true);
  const now = talk(port(1));
  late.resolve("a token");
  old.ask({ id: 2, call: "can", args: "see_orders" });
  now.ask({ id: 3, call: "can", args: "see_orders" });
  await vi.waitFor(() => {
    expect(now.heard).toEqual([{ id: 3, ok: true, value: true }]);
  });
  await settle();
  expect(old.heard).toEqual([]);
  expect(now.heard).toHaveLength(1);
});

it("closes the port when the frame loads a page that says nothing", async () => {
  const { frame, port, onClose, opened } = start({ can: () => true });
  // The app's page says hello while it loads.
  say(frame);
  const app = talk(port(0));
  opened.loaded();
  app.ask({ id: 1, call: "can", args: "a" });
  await vi.waitFor(() => {
    expect(app.heard).toHaveLength(1);
  });
  expect(onClose).not.toHaveBeenCalled();
  // A link in it moved the frame elsewhere.
  opened.loaded();
  expect(onClose).toHaveBeenCalledTimes(1);
  app.ask({ id: 2, call: "can", args: "a" });
  await settle();
  expect(app.heard).toHaveLength(1);
});

it("closes the port when a page left before its load is followed by one that says nothing", async () => {
  const { frame, port, onClose, opened } = start({ can: () => true });
  say(frame);
  const app = talk(port(0));
  // Somebody clicks on before the page has loaded: only the next one loads.
  app.ask({ event: "leaving" });
  app.ask({ id: 1, call: "can", args: "a" });
  await vi.waitFor(() => {
    expect(app.heard).toHaveLength(1);
  });
  // The next page may yet say hello, so nothing has closed so far.
  expect(onClose).not.toHaveBeenCalled();
  opened.loaded();
  expect(onClose).toHaveBeenCalledTimes(1);
  app.ask({ id: 2, call: "can", args: "a" });
  await settle();
  expect(app.heard).toHaveLength(1);
});

it("keeps the port of the next page when the one before it said that it leaves", async () => {
  const { frame, port, onOpen, onClose, opened } = start({ can: () => true });
  say(frame);
  const before = talk(port(0));
  before.ask({ event: "leaving" });
  await settle();
  say(frame);
  // A last word that comes after the next hello is about the old page alone.
  before.ask({ event: "leaving" });
  await settle();
  opened.loaded();
  expect(onOpen).toHaveBeenCalledTimes(2);
  expect(onClose).not.toHaveBeenCalled();
  const app = talk(port(1));
  app.ask({ id: 1, call: "can", args: "a" });
  await vi.waitFor(() => {
    expect(app.heard).toEqual([{ id: 1, ok: true, value: true }]);
  });
});

it("hears nothing once the shell has let go", async () => {
  const { frame, port, opened } = start({ can: () => true });
  say(frame);
  const app = talk(port(0));
  opened.close();
  say(frame);
  app.ask({ id: 1, call: "can", args: "a" });
  opened.send("path", "/elsewhere");
  await settle();
  expect(frame.given).toHaveLength(1);
  expect(app.heard).toEqual([]);
});

it("runs only the calls it was given, and tells no error's inside", async () => {
  const { frame, port } = start({
    broken: () => {
      throw new Error("select * from secrets");
    },
  });
  say(frame);
  const app = talk(port(0));
  for (const call of ["constructor", "__proto__", "toString", "broken"])
    app.ask({ id: call, call, args: null });
  // No message of these is a call, so none is answered.
  for (const message of [
    null,
    "can",
    { call: "broken" },
    { id: {}, call: "broken" },
    { id: "x".repeat(500), call: "broken" },
    { id: 9, call: ["broken"] },
  ])
    app.ask(message);
  await vi.waitFor(() => {
    expect(app.heard).toHaveLength(4);
  });
  await settle();
  expect(app.heard.map(({ id, error }) => [id, error?.code])).toEqual([
    ["constructor", "unknown_call"],
    ["__proto__", "unknown_call"],
    ["toString", "unknown_call"],
    ["broken", "failed"],
  ]);
  expect(JSON.stringify(app.heard)).not.toContain("secrets");
});

it("refuses a flood of calls, a new hello does not start it over, and a flood that goes on closes the port", async () => {
  const can = vi.fn(() => true);
  const { frame, port, onClose } = start({ can });
  say(frame);
  const first = talk(port(0));
  for (let id = 0; id < 400; id += 1) first.ask({ id, call: "can", args: "a" });
  await vi.waitFor(() => {
    expect(first.heard).toHaveLength(400);
  });
  const codes = first.heard.flatMap(({ error }) => error?.code ?? []);
  expect(codes.length).toBeGreaterThan(0);
  expect(new Set(codes)).toEqual(new Set(["too_many_calls"]));
  expect(can.mock.calls.length).toBeLessThan(400);

  say(frame);
  const second = talk(port(1));
  for (let id = 0; id < 3000; id += 1)
    second.ask({ id, call: "can", args: "a" });
  await vi.waitFor(() => {
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  const heard = second.heard.length;
  second.ask({ id: "after", call: "can", args: "a" });
  await settle();
  expect(second.heard.length).toBeLessThan(3000);
  expect(second.heard.length).toBeGreaterThanOrEqual(heard);
  expect(second.heard.map(({ id }) => id)).not.toContain("after");
});

it("stops listening to a page that only ever says that it leaves", async () => {
  vi.spyOn(performance, "now").mockReturnValue(0);
  const { frame, port, onClose } = start();
  say(frame);
  const app = talk(port(0));
  for (let at = 0; at < 1400; at += 1) app.ask({ event: "leaving" });
  await vi.waitFor(() => {
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  expect(app.heard).toEqual([]);
});

it("opens a handful of ports for a flood of hellos", () => {
  vi.spyOn(performance, "now").mockReturnValue(0);
  const { frame } = start();
  for (let at = 0; at < 500; at += 1) say(frame);
  expect(frame.given.length).toBeLessThanOrEqual(11);
});

it("gives a port to each page of an app that loads one every second", () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const { frame, opened } = start();
  for (let page = 1; page <= 50; page += 1) {
    clock.mockReturnValue(page * 1000);
    say(frame);
    opened.loaded();
    expect(frame.given).toHaveLength(page);
  }
});
