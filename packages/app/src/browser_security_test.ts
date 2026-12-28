import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CallRefused, connect, type MetricsBook } from "./browser.js";

// The page's window, its parent and the address bar, as far as browser.ts uses
// them. The ports are real, so what crosses them is copied as a browser copies.
const STACK = "https://metrics.example.com";
const APP = "https://purchasing.example.com";
const HELLO = { theme: "dark", language: "en", path: "/orders" };

type Posted = { message: unknown; origin: string };
let posted: Posted[];
let page: EventTarget & { parent: unknown };
const shell = {
  postMessage: (message: unknown, origin: string) => {
    posted.push({ message, origin });
  },
};
const sent = vi.fn<typeof fetch>();
let ports: MessagePort[];

beforeEach(() => {
  posted = [];
  ports = [];
  sent.mockReset().mockResolvedValue(new Response("{}"));
  page = Object.assign(new EventTarget(), { parent: shell as unknown });
  vi.stubGlobal("window", page);
  vi.stubGlobal("location", new URL(`${APP}/orders`));
  vi.stubGlobal("document", { readyState: "interactive" });
  vi.stubGlobal("fetch", sent);
});
afterEach(() => {
  for (const port of ports) port.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Delivers a message to the page as if `source` at `origin` posted it. */
function deliver(
  data: unknown,
  { source = shell as unknown, origin = STACK, port = true } = {},
) {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1, port2);
  page.dispatchEvent(
    Object.assign(new Event("message"), {
      data,
      source,
      origin,
      ports: port ? [port2] : [],
    }),
  );
  return port1;
}
const LABELS = { see_orders: "See orders", edit_orders: "Change orders" };
const PORT = {
  type: "mb.port",
  contract: "trial-1",
  ...HELLO,
  permissions: ["see_orders"],
  labels: LABELS,
};
type Answer = { value: unknown } | { error: { code: string; message: string } };
/** The shell's end of a port that answers each call by its name. */
function answering(port: MessagePort, answers: Record<string, Answer>) {
  const calls: { call: string; args: unknown }[] = [];
  port.onmessage = ({ data }: MessageEvent<Record<string, unknown>>) => {
    const call = String(data.call);
    calls.push({ call, args: data.args });
    const answer = answers[call];
    if (answer !== undefined)
      port.postMessage({ id: data.id, ok: "value" in answer, ...answer });
  };
  return calls;
}
const TOKEN = {
  token: "statement-of-the-person",
  expires_at: 60,
  permissions: ["see_orders"],
};
const refusal = async (asking: Promise<unknown>) => {
  const error: unknown = await asking.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  if (!(error instanceof CallRefused)) throw new Error("it was not refused");
  return error.code;
};

it("says hello at once, to the exact address of the stack", async () => {
  const mb = connect({ stack: STACK });
  expect(posted).toEqual([
    { message: { type: "mb.hello", contract: "trial-1" }, origin: STACK },
  ]);
  deliver(PORT);
  await expect(mb.ready).resolves.toEqual({
    ...HELLO,
    permissions: ["see_orders"],
    labels: LABELS,
  });
});

it.each([
  ["another site", { origin: "https://metrics.example.org" }],
  ["the stack's host on http", { origin: "http://metrics.example.com" }],
  ["the stack's host on another port", { origin: `${STACK}:8443` }],
  ["a host that begins with the stack's", { origin: `${STACK}.example.org` }],
  ["an opaque origin", { origin: "null" }],
  ["another window of the stack", { source: {} }],
  ["the page itself", { origin: APP }],
])("takes no port from %s", async (_, from) => {
  const mb = connect({ stack: STACK });
  const foreign = deliver(PORT, from);
  const heard = answering(foreign, { token: { value: TOKEN } });
  const asked = mb.token();
  const real = answering(deliver(PORT), { token: { value: TOKEN } });
  await expect(asked).resolves.toEqual(TOKEN);
  expect(real).toEqual([{ call: "token", args: undefined }]);
  expect(heard).toEqual([]);
});

it.each([
  ["another contract", { ...PORT, contract: "2" }, true],
  ["another type", { ...PORT, type: "mb.hello" }, true],
  ["no port", PORT, false],
  ["a text", "mb.port", true],
])("takes no answer with %s", async (_, data, port) => {
  const mb = connect({ stack: STACK });
  deliver(data, { port });
  const real = answering(deliver(PORT), { can: { value: true } });
  await expect(mb.can("see_orders")).resolves.toBe(true);
  expect(real).toHaveLength(1);
});

it("keeps its first port: a later message changes nothing", async () => {
  const mb = connect({ stack: STACK });
  const first = answering(deliver(PORT), { can: { value: true } });
  const second = answering(deliver(PORT), { can: { value: false } });
  await expect(mb.can("see_orders")).resolves.toBe(true);
  expect(first).toHaveLength(1);
  expect(second).toEqual([]);
});

it.each([
  "https://metrics.example.com/",
  "https://metrics.example.com/home",
  "*",
  "",
])("says no hello for the address %j", (stack) => {
  expect(() => connect({ stack })).toThrow(/exact origin/u);
  expect(posted).toEqual([]);
});

const opened = (): { mb: MetricsBook; calls: { call: string }[] } => {
  const mb = connect({ stack: STACK });
  const calls = answering(deliver(PORT), { token: { value: TOKEN } });
  return { mb, calls };
};

it("sends a fresh token with each call to the page's own origin", async () => {
  const { mb, calls } = opened();
  await mb.fetch("/api/orders");
  await mb.fetch(new URL(`${APP}/api/orders`), {
    method: "POST",
    body: "{}",
    headers: { "Content-Type": "application/json", authorization: "own" },
    redirect: "follow",
  });
  expect(calls.map(({ call }) => call)).toEqual(["token", "token"]);
  expect(sent).toHaveBeenCalledTimes(2);
  for (const [url, init] of sent.mock.calls) {
    expect(String(url)).toBe(`${APP}/api/orders`);
    expect(new Headers(init?.headers).get("authorization")).toBe(
      `Bearer ${TOKEN.token}`,
    );
    // A redirect could lead anywhere, so it is an error and never followed.
    expect(init?.redirect).toBe("error");
  }
  const [, second] = sent.mock.calls;
  expect(second?.[1]).toMatchObject({ method: "POST", body: "{}" });
  expect(new Headers(second?.[1]?.headers).get("content-type")).toBe(
    "application/json",
  );
});

it("shares one token between the calls of one moment, and asks again after", async () => {
  const { mb, calls } = opened();
  // The shell gives five at once and refuses a sixth.
  await Promise.all(
    Array.from({ length: 6 }, (_, at) => mb.fetch(`/api/orders/${String(at)}`)),
  );
  expect(calls.map(({ call }) => call)).toEqual(["token"]);
  expect(sent).toHaveBeenCalledTimes(6);
  for (const [, init] of sent.mock.calls)
    expect(new Headers(init?.headers).get("authorization")).toBe(
      `Bearer ${TOKEN.token}`,
    );
  await mb.fetch("/api/orders");
  expect(calls).toHaveLength(2);
});

it("asks again after a token was refused, and shares no refusal", async () => {
  const mb = connect({ stack: STACK });
  const port = deliver(PORT);
  const refused = { error: { code: "rate_limited", message: "Wait." } };
  answering(port, { token: refused });
  expect(
    await Promise.all([refusal(mb.token()), refusal(mb.fetch("/api/orders"))]),
  ).toEqual(["rate_limited", "rate_limited"]);
  answering(port, { token: { value: TOKEN } });
  await mb.fetch("/api/orders");
  expect(sent).toHaveBeenCalledTimes(1);
});

it.each([
  "https://other.example.com/api/orders",
  "//other.example.com/api/orders",
  "\\\\other.example.com/api/orders",
  "http://purchasing.example.com/api/orders",
  "https://purchasing.example.com:8443/api/orders",
  "https://purchasing.example.com.example.org/",
  "https://purchasing.example.com@other.example.com/",
  `${STACK}/api/v1/me`,
  "data:text/plain,hello",
  "blob:null/1",
])("asks for no token and sends nothing to %s", async (url) => {
  const { mb, calls } = opened();
  expect(await refusal(mb.fetch(url))).toBe("other_origin");
  expect(calls).toEqual([]);
  expect(sent).not.toHaveBeenCalled();
});

it("sends nothing when the shell refuses the token", async () => {
  const mb = connect({ stack: STACK });
  answering(deliver(PORT), {
    token: { error: { code: "app_changed", message: "Read again." } },
  });
  expect(await refusal(mb.fetch("/api/orders"))).toBe("app_changed");
  expect(sent).not.toHaveBeenCalled();
});

it("says so when it stands alone, and posts nothing", async () => {
  page.parent = page;
  const mb = connect({ stack: STACK });
  expect(posted).toEqual([]);
  expect(await refusal(mb.ready)).toBe("not_framed");
  expect(await refusal(mb.fetch("/api/orders"))).toBe("not_framed");
  expect(sent).not.toHaveBeenCalled();
});

it("refuses after 10 seconds without an answer, and takes a late one", async () => {
  vi.useFakeTimers();
  const mb = connect({ stack: STACK });
  const early = refusal(mb.can("see_orders"));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await early).toBe("no_answer");
  vi.useRealTimers();
  answering(deliver(PORT), { can: { value: true } });
  await expect(mb.can("see_orders")).resolves.toBe(true);
});

it("ends the calls that wait when the shell closes the port", async () => {
  const mb = connect({ stack: STACK });
  const port = deliver(PORT);
  const asked = refusal(mb.can("see_orders"));
  await vi.waitFor(async () => {
    await mb.ready;
  });
  port.close();
  expect(await asked).toBe("disconnected");
  expect(await refusal(mb.token())).toBe("disconnected");
});

it("hands on what the shell says later, until it is told to stop", async () => {
  const mb = connect({ stack: STACK });
  const port = deliver(PORT);
  const themes: string[] = [];
  const paths: string[] = [];
  const stop = mb.on("theme", (theme) => themes.push(theme));
  mb.on("path", (path) => paths.push(path));
  port.postMessage({ event: "theme", value: "light" });
  port.postMessage({ event: "__proto__", value: "x" });
  port.postMessage({ event: "path", value: "/orders/2" });
  await vi.waitFor(() => {
    expect(paths).toEqual(["/orders/2"]);
  });
  stop();
  port.postMessage({ event: "theme", value: "dark" });
  port.postMessage({ event: "path", value: "/orders/3" });
  await vi.waitFor(() => {
    expect(paths).toHaveLength(2);
  });
  expect(themes).toEqual(["light"]);
});

it("sends each call the shell answers in the words of the contract", async () => {
  const mb = connect({ stack: STACK });
  const done = { value: null };
  const calls = answering(deliver(PORT), {
    title: done,
    path: done,
    unsaved: done,
    notice: done,
    height: done,
    missing: done,
    open: done,
    records: { value: { records: [] } },
    read: { value: { read: "stock" } },
    actions: { value: [{ name: "receive_order", label: "Receive order" }] },
    action: { value: { id: "send-1", status: "pending" } },
    sent: { value: { id: "send-1", action: "receive_order", status: "done" } },
    format: { value: "1,234" },
    change: { value: null },
  });
  await expect(mb.format(1234, "units")).resolves.toBe("1,234");
  // Neither number to compare: the shell's null is a drawn block's undefined.
  await expect(mb.change("units", 1, null)).resolves.toBeUndefined();
  await mb.title("Order 17");
  await mb.path("/orders/17");
  await mb.unsaved(true);
  await mb.notice("Saved");
  await mb.height(320);
  await mb.missing("edit_orders");
  await mb.open("17", "products/[product]");
  await mb.open(null, "stock");
  await mb.open("S-1", { app: "suppliers", opens: "supplier" });
  await expect(mb.records("product_note", ["a", 2])).resolves.toEqual({
    records: [],
  });
  await mb.read("stock", { keys: ["a"] });
  await mb.read("stock");
  await expect(mb.actions()).resolves.toEqual([
    { name: "receive_order", label: "Receive order" },
  ]);
  await expect(
    mb.action("receive_order", {
      key: "PO-1042",
      fields: { comment: "All boxes" },
    }),
  ).resolves.toEqual({ id: "send-1", status: "pending" });
  // A name among the values never takes the place of the action's.
  await mb.action("receive_order", { key: "PO-1042", name: "other" } as never);
  await expect(mb.sent("send-1")).resolves.toEqual({
    id: "send-1",
    action: "receive_order",
    status: "done",
  });
  expect(calls).toEqual([
    { call: "format", args: { name: "units", value: 1234 } },
    { call: "change", args: { name: "units", value: 1, base: null } },
    { call: "title", args: "Order 17" },
    { call: "path", args: "/orders/17" },
    { call: "unsaved", args: true },
    { call: "notice", args: "Saved" },
    { call: "height", args: 320 },
    { call: "missing", args: "edit_orders" },
    { call: "open", args: { key: "17", page: "products/[product]" } },
    { call: "open", args: { key: null, page: "stock" } },
    {
      call: "open",
      args: { key: "S-1", app: "suppliers", opens: "supplier" },
    },
    { call: "records", args: { type: "product_note", keys: ["a", 2] } },
    { call: "read", args: { read: "stock", keys: ["a"] } },
    { call: "read", args: { read: "stock" } },
    { call: "actions", args: undefined },
    {
      call: "action",
      args: {
        name: "receive_order",
        key: "PO-1042",
        fields: { comment: "All boxes" },
      },
    },
    { call: "action", args: { name: "receive_order", key: "PO-1042" } },
    { call: "sent", args: "send-1" },
  ]);
});

it("has no call that Metrics Book does not answer yet", () => {
  const { mb } = opened();
  expect(Object.keys(mb).sort()).toEqual(
    [
      ...[
        "action",
        "actions",
        "can",
        "fetch",
        "height",
        "missing",
        "notice",
        "on",
        "open",
      ],
      ...["path", "read", "ready", "recordList", "records", "sent", "session"],
      ...["title", "token"],
      ...["change", "format", "metricName"],
      "unsaved",
    ].sort(),
  );
});

it("says over the port that the page leaves, and nothing where it may come back", async () => {
  const mb = connect({ stack: STACK });
  const leave = (persisted: boolean) => {
    page.dispatchEvent(Object.assign(new Event("pagehide"), { persisted }));
  };
  // Before it has a port there is nobody to tell.
  leave(false);
  const heard: unknown[] = [];
  deliver(PORT).onmessage = ({ data }: MessageEvent<unknown>) => {
    heard.push(data);
  };
  await mb.ready;
  leave(true);
  await settle();
  expect(heard).toEqual([]);
  leave(false);
  await settle();
  expect(heard).toEqual([{ event: "leaving" }]);
  // The window heard the hello and nothing else.
  expect(posted).toHaveLength(1);
});

it("answers a closed dialog with its own code", async () => {
  const mb = connect({ stack: STACK });
  answering(deliver(PORT), {
    action: {
      error: { code: "cancelled", message: "The person closed the dialog." },
    },
  });
  await expect(
    refusal(mb.action("receive_order", { key: "PO-1042" })),
  ).resolves.toBe("cancelled");
});

/** An element of the page as far as `metricName` uses one; its events are the person's. */
function element({ ownRole = false } = {}) {
  const heard = new Map<string, ((event: object) => void)[]>();
  const attributes = new Map<string, string>();
  const made = {
    nodeType: 1,
    localName: ownRole ? "th" : "span",
    isConnected: true,
    tabIndex: -1,
    classes: new Set<string>(),
    attributes,
    classList: { add: (name: string) => made.classes.add(name) },
    matches: (selector: string) =>
      selector.startsWith("th, td") ? ownRole : selector === ":focus-visible",
    hasAttribute: (name: string) => attributes.has(name),
    setAttribute: (name: string, value: string) => {
      attributes.set(name, value);
    },
    contains: (other: unknown) => other === made,
    getBoundingClientRect: () => ({ left: 4, top: 8, width: 60, height: 16 }),
    focus: vi.fn(() => {
      made.fire("focus");
    }),
    addEventListener: (name: string, listener: (event: object) => void) => {
      heard.set(name, [...(heard.get(name) ?? []), listener]);
    },
    fire: (name: string, event: object = {}) => {
      for (const listener of heard.get(name) ?? [])
        listener({
          isTrusted: true,
          pointerType: "mouse",
          target: made,
          preventDefault: () => undefined,
          ...event,
        });
    },
  };
  return made;
}
type Fake = ReturnType<typeof element>;
const asElement = (fake: Fake) => fake as unknown as Element;

function namingPage(answers: Record<string, Answer>) {
  const doc = Object.assign(new EventTarget(), {
    readyState: "interactive",
    visibilityState: "visible",
  });
  vi.stubGlobal("document", doc);
  const mb = connect({ stack: STACK });
  const port = deliver(PORT);
  return { mb, port, doc, calls: answering(port, answers) };
}
const BOX = { left: 4, top: 8, width: 60, height: 16 };
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

it("marks a metric's name as one to press, and reports it with its box", async () => {
  const { mb, doc, calls } = namingPage({ metricName: { value: true } });
  const name = element();
  await expect(mb.metricName(asElement(name), "units")).resolves.toBe(true);
  expect(name.tabIndex).toBe(0);
  expect(name.attributes.get("role")).toBe("button");
  expect([...name.classes]).toEqual(["mb-metric-name"]);
  // Nothing of the card reaches the page, a screen reader's description neither.
  expect([...name.attributes.keys()]).toEqual(["role"]);
  // Named again, it is asked about once and listens once.
  await mb.metricName(asElement(name), "units");
  name.fire("click");
  await settle();
  doc.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
  await settle();
  expect(calls.map(({ args }) => args)).toEqual([
    { name: "units", state: "named" },
    { name: "units", state: "kept", box: BOX },
    { state: "left" },
  ]);
});

it("reports pointing after a rest and the keyboard's focus at once, and each leaving", async () => {
  const { mb, calls } = namingPage({ metricName: { value: true } });
  const name = element();
  await mb.metricName(asElement(name), "units");
  // A pointer that passes over opens nothing, and nor does a script's event.
  name.fire("pointerenter");
  name.fire("pointerleave");
  name.fire("pointerenter", { isTrusted: false });
  name.fire("click", { isTrusted: false });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(calls).toHaveLength(1);
  name.fire("pointerenter");
  await new Promise((resolve) => setTimeout(resolve, 200));
  name.fire("pointerleave");
  name.fire("focus");
  name.fire("blur");
  name.fire("keydown", { key: "Enter" });
  page.dispatchEvent(new Event("scroll"));
  await settle();
  expect(calls.slice(1).map(({ args }) => args)).toEqual([
    { name: "units", state: "pointed", box: BOX },
    { state: "left" },
    { name: "units", state: "pointed", box: BOX },
    { state: "left" },
    { name: "units", state: "kept", box: BOX },
    { state: "left" },
  ]);
});

it("gives the focus back to the name when the shell closes its card for it", async () => {
  const { mb, port, calls } = namingPage({ metricName: { value: true } });
  const name = element();
  await mb.metricName(asElement(name), "units");
  name.fire("click");
  port.postMessage({ event: "nameclosed", value: { back: true } });
  await settle();
  expect(name.focus).toHaveBeenCalledWith({ preventScroll: true });
  // The focus given back opens no card again.
  expect(calls).toHaveLength(2);
  name.fire("click");
  port.postMessage({ event: "nameclosed", value: { back: false } });
  await settle();
  expect(name.focus).toHaveBeenCalledTimes(1);
});

it("leaves an element as it was where the name is not the app's metric", async () => {
  const { mb } = namingPage({
    metricName: {
      error: { code: "forbidden", message: "No such metric for you." },
    },
  });
  const name = element();
  await expect(mb.metricName(asElement(name), "unit_cost")).resolves.toBe(
    false,
  );
  expect(name.tabIndex).toBe(-1);
  expect(name.attributes.size).toBe(0);
  await expect(
    mb.metricName(asElement(element({ ownRole: true })), "units"),
  ).rejects.toThrow("name a span inside the th");
  await expect(mb.metricName(null as never, "units")).rejects.toThrow(
    TypeError,
  );
});

it("refuses a name in a view on a page, as its other calls of a screen", async () => {
  const { mb } = namingPage({
    metricName: {
      error: { code: "not_available", message: "A view has no metricName." },
    },
  });
  await expect(
    refusal(mb.metricName(asElement(element()), "units")),
  ).resolves.toBe("not_available");
});
