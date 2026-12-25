import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../api/client";
import { CallRefused } from "./bridge";
import {
  answeredFor,
  appCalls,
  MAX_NOTICE,
  MAX_TITLE,
  plainText,
} from "./calls";
import type { ShellApp, ShellAppMetric } from "./contract";
import { CHECK_KEPT_MS } from "./metric-words";
import { tokenCall } from "./token";
import type { Save } from "../reports/calls";
import { spelled } from "../reports/unseen";

const signal = new AbortController().signal;
let pressed = false;
const ORDER = "0b9f6c1e-3a52-4f0e-9a5d-6c1f2b7e8a10";
const OTHER = "7d2e4b90-1c83-4a6f-b2d9-0e5a9c3f1b47";
/** The next frames, run by hand: the gate reopens once the press has lapsed. */
let frames: (() => void)[] = [];
const lapse = () => {
  pressed = false;
  for (const run of frames.splice(0)) run();
  pressed = true;
};
beforeEach(() => {
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => {
    frames.push(run);
    return 0;
  });
  pressed = true;
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: {
      get isActive() {
        return pressed;
      },
    },
  });
});
afterEach(() => {
  lapse();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "userActivation");
});

/** The metrics of the app's reads, as the api words them for this person. */
const metric = (
  dataset: string,
  name: string,
  format: string,
  direction: string | null,
): ShellAppMetric => ({
  dataset,
  name,
  label: `The ${name}`,
  text: `What ${name} means.`,
  format,
  unit: null,
  direction,
});
const METRICS = [
  metric("stock", "units", "#,##0", "higher_is_better"),
  metric("stock", "days_left", "#,##0", "lower_is_better"),
  metric("stock", "sell_through", "0.0%", null),
  metric("sales", "orders", "#,##0", null),
  metric("returns", "orders", "#,##0", null),
];

function calls({
  arrived = true,
  mayInterrupt = true,
  metrics = [] as ShellAppMetric[],
  reads = ["stock"],
  guest = false,
  /** Asked at each look, where a test has the person move meanwhile. */
  focus = (): boolean => mayInterrupt,
} = {}) {
  const heard = {
    onName: vi.fn(() => true),
    frameSize: vi.fn<() => { width: number; height: number } | undefined>(
      () => ({ width: 800, height: 600 }),
    ),
    onOpen: vi.fn(),
    onOpenApp: vi.fn(),
    onTitle: vi.fn(),
    onPath: vi.fn(),
    onUnsaved: vi.fn(),
    onNotice: vi.fn(),
    onSent: vi.fn(),
    onRefused: vi.fn(),
    onMissing: vi.fn(),
    confirm: vi.fn(() => Promise.resolve(true)),
  };
  // The menu still has the app; page.test.tsx drives the real one.
  const stopped = new AbortController();
  const gate = {
    signal: stopped.signal,
    stop: vi.fn(),
    check: vi.fn(() =>
      Promise.resolve<readonly ShellApp[]>(
        metrics.length === 0 ? [] : [menuApp(reads)],
      ),
    ),
  };
  // The metrics route. A test with none leaves the api to its own mocks.
  const asked =
    metrics.length === 0
      ? undefined
      : vi
          .spyOn(api, "GET")
          .mockImplementation((() =>
            Promise.resolve(worded(metrics))) as never);
  const made = appCalls({
    app: {
      name: "purchasing",
      label: "Purchasing",
      reads,
      labels: { see_orders: "See orders", edit_orders: "Change orders" },
      pages: ["products/[product]", "products/stock"],
      app_links: [
        { app: "suppliers", opens: "supplier" },
        { app: "suppliers", opens: "new_supplier" },
      ],
      // The menu gives a guest no records and no reads (services/apps.ts there).
      records: guest ? [] : ["product_note"],
      actions: [
        { name: "receive_order", label: "Receive order" },
        { name: "add_supplier", label: "Add supplier", starts_from: "nothing" },
      ],
      ...(guest && { guest: true }),
    },
    person: guest ? "anonymous" : "p-1",
    permissions: () => ["see_orders"],
    arrived: () => arrived,
    mayInterrupt: focus,
    token: () => "token",
    gate,
    ...heard,
  });
  const run = (name: string, args?: unknown) =>
    new Promise<unknown>((resolve) => {
      const call = made[name];
      if (call === undefined) throw new Error(`No call ${name}`);
      resolve(call(args, signal));
    });
  return { ...heard, gate, stopped, asked, made, run };
}

/** The app as the menu has it, with the reads the person holds. */
const menuApp = (reads: readonly string[]) =>
  ({ name: "purchasing", reads }) as unknown as ShellApp;
const ASKED_HEADERS = { "x-answered-for": "person:p-1:v1" };
/** What `GET /api/v1/apps/{name}/metrics` answers. */
const worded = (metrics: readonly ShellAppMetric[]) => ({
  data: { metrics },
  response: new Response(null, { headers: ASKED_HEADERS }),
});

const refused = (code: string) => expect.objectContaining({ code }) as Error;

/** What `GET /api/v1/me` answers before a confirmed action is posted. */
const signedInAs = (person: string) =>
  vi.spyOn(api, "GET").mockResolvedValue({
    data: { id: person },
    response: new Response(null, {
      headers: { "x-answered-for": `person:${person}:v1` },
    }),
  } as never);

it("keeps a text of the app's to one bounded line that cannot turn the words around it", () => {
  expect(plainText("  Order\n\t1042 ", 50)).toBe("Order 1042");
  expect(plainText("Order \u202egnihtyreve\u202c", 50)).toBe(
    "Order gnihtyreve",
  );
  expect(plainText("a\u0000b\u2028c\u200bd", 50)).toBe("a b c d");
  // Markup is text; React draws it as it is written.
  expect(plainText("<img src=x onerror=alert(1)>", 50)).toBe(
    "<img src=x onerror=alert(1)>",
  );
  const long = plainText("x".repeat(1_000_000), MAX_TITLE);
  expect(long).toHaveLength(MAX_TITLE);
  expect(long.endsWith("…")).toBe(true);
  for (const value of [undefined, 7, {}, ["a"], null])
    expect(() => plainText(value, 50)).toThrow("Pass a text");
});

it("says what the person may do, and refuses a permission the app never declared", async () => {
  const { run } = calls();
  await expect(run("can", "see_orders")).resolves.toBe(true);
  await expect(run("can", "edit_orders")).resolves.toBe(false);
  for (const name of ["delete_orders", "toString", "__proto__", 7, null])
    await expect(run("can", name)).rejects.toEqual(refused("forbidden"));
});

it("opens a listed page on the person's own press, and nothing else", async () => {
  const { run, onOpen } = calls();
  await run("open", { key: "A-1", page: "products/[product]" });
  expect(onOpen).toHaveBeenLastCalledWith("products/A-1");
  await run("open", { key: null, page: "products/stock" });
  expect(onOpen).toHaveBeenLastCalledWith("products/stock");
  onOpen.mockClear();
  for (const request of [
    { key: "A-1", page: "finance/salaries" },
    { key: "A-1", page: "products/stock/../../admin/access" },
    { key: "..", page: "products/[product]" },
    { key: null, page: "products/[product]" },
    { key: "A-1", page: "products/[product]", app: "other" },
    { page: "https://evil.example" },
    "A-1",
    undefined,
  ])
    await expect(run("open", request)).rejects.toEqual(refused("forbidden"));
  pressed = false;
  await expect(
    run("open", { key: "A-1", page: "products/[product]" }),
  ).rejects.toEqual(refused("forbidden"));
  pressed = true;
  // The press that opened the app is not one made in it.
  await expect(
    calls({ arrived: false }).run("open", {
      key: "A-1",
      page: "products/[product]",
    }),
  ).rejects.toEqual(refused("forbidden"));
  expect(onOpen).not.toHaveBeenCalled();
});

/** The other app as the menu has it, for who may open its entries. */
const SUPPLIERS = {
  name: "suppliers",
  label: "Suppliers",
  permissions: ["see_suppliers"],
  labels: { see_suppliers: "See suppliers", add_suppliers: "Add suppliers" },
  opens: {
    supplier: { path: "/suppliers/{key}", permission: "see_suppliers" },
    new_supplier: { path: "/suppliers/new", permission: "see_suppliers" },
    unlisted: { path: "/all", permission: "see_suppliers" },
  },
} as unknown as ShellApp;
const LINK = { key: "A 1/2", app: "suppliers", opens: "supplier" };

it("opens another app's listed entry, with the key as one segment", async () => {
  const { run, gate, onOpenApp, onOpen } = calls();
  gate.check.mockResolvedValue([SUPPLIERS]);
  await run("open", LINK);
  expect(onOpenApp).toHaveBeenLastCalledWith(
    "/apps/suppliers/suppliers/A%201%2F2",
  );
  await run("open", { key: null, app: "suppliers", opens: "new_supplier" });
  expect(onOpenApp).toHaveBeenLastCalledWith("/apps/suppliers/suppliers/new");
  expect(onOpen).not.toHaveBeenCalled();
});

it("opens no entry the file does not list, and none without a press or a fitting key", async () => {
  const { run, gate, onOpenApp } = calls();
  gate.check.mockResolvedValue([SUPPLIERS]);
  for (const request of [
    { ...LINK, opens: "unlisted" },
    { ...LINK, app: "purchasing" },
    { ...LINK, key: ".." },
    { ...LINK, key: null },
    { ...LINK, opens: "new_supplier" },
    { ...LINK, page: "products/stock" },
    { key: "A-1", app: "suppliers" },
  ])
    await expect(run("open", request)).rejects.toEqual(refused("forbidden"));
  pressed = false;
  await expect(run("open", LINK)).rejects.toEqual(refused("forbidden"));
  expect(onOpenApp).not.toHaveBeenCalled();
});

it.each([
  ["the person cannot open the app", [], "app_not_found", "none of its"],
  [
    "it is paused",
    [{ ...SUPPLIERS, paused: { at: "2026-01-02T10:00:00Z" } }],
    "apps.paused",
    "Suppliers is paused",
  ],
  [
    "the permission is lacked",
    [{ ...SUPPLIERS, permissions: [] }],
    "forbidden",
    "See suppliers",
  ],
])("says why another app does not open: %s", async (_, apps, code, said) => {
  const { run, gate, onOpenApp } = calls();
  gate.check.mockResolvedValue(apps as readonly ShellApp[]);
  await expect(run("open", LINK)).rejects.toEqual(
    expect.objectContaining({
      code,
      message: expect.stringContaining(said) as string,
    }),
  );
  expect(onOpenApp).not.toHaveBeenCalled();
});

it.each([
  ["another app's entry", LINK],
  ["a page", { key: "A-1", page: "products/[product]" }],
])("opens nothing for a frame that has gone: %s", async (_, request) => {
  const { made, gate, onOpen, onOpenApp } = calls();
  gate.check.mockResolvedValue([SUPPLIERS]);
  const closed = new AbortController();
  closed.abort();
  await made.open?.(request, closed.signal);
  expect(gate.check).toHaveBeenCalled();
  expect(onOpen).not.toHaveBeenCalled();
  expect(onOpenApp).not.toHaveBeenCalled();
});

it("opens no other app once its own is paused", async () => {
  const { run, gate, onOpenApp } = calls();
  gate.check.mockRejectedValueOnce(new CallRefused("apps.paused", "Closed."));
  await expect(run("open", LINK)).rejects.toEqual(refused("apps.paused"));
  expect(onOpenApp).not.toHaveBeenCalled();
});

it("says a missing permission in the shell's words, from the app's file alone, once", async () => {
  const { run, onMissing } = calls();
  // One the person holds, one the file does not declare, and no text of its own.
  for (const name of ["see_orders", "delete_orders", "toString", 7, null])
    await expect(run("missing", name)).rejects.toEqual(refused("forbidden"));
  await expect(
    run("missing", { permission: "edit_orders", message: "Send money" }),
  ).rejects.toEqual(refused("forbidden"));
  expect(onMissing).not.toHaveBeenCalled();
  await run("missing", "edit_orders");
  await expect(run("missing", "edit_orders")).rejects.toEqual(
    refused("too_many_calls"),
  );
  expect(onMissing).toHaveBeenCalledExactlyOnceWith(
    "Purchasing",
    "You can't do this in Purchasing. Ask an administrator for: Change orders.",
  );
});

it("opens no panel for an app without focus, or under one of the shell's", async () => {
  const { run, onMissing } = calls({ mayInterrupt: false });
  await expect(run("missing", "edit_orders")).rejects.toEqual(
    refused("forbidden"),
  );
  expect(onMissing).not.toHaveBeenCalled();
});

it("takes an address inside the app alone, and not faster than a person moves", async () => {
  const { run, onPath } = calls();
  await run("path", "/orders/17?tab=lines");
  expect(onPath).toHaveBeenLastCalledWith("/orders/17?tab=lines");
  for (const path of ["/orders/../..", "//evil.example", "orders", {}, null])
    await expect(run("path", path)).rejects.toEqual(refused("forbidden"));
  const answers = await Promise.allSettled(
    Array.from({ length: 200 }, (_, at) =>
      run("path", `/orders/${String(at)}`),
    ),
  );
  const passed = answers.filter(({ status }) => status === "fulfilled");
  expect(passed.length).toBeLessThan(25);
});

it("bounds a notice and how many come at once", async () => {
  const { run, onNotice } = calls();
  await run("notice", "y".repeat(5000));
  expect(onNotice.mock.calls[0]?.[0]).toHaveLength(MAX_NOTICE);
  await expect(run("notice", " \n ")).rejects.toEqual(refused("forbidden"));
  await Promise.allSettled(
    Array.from({ length: 100 }, () => run("notice", "Saved")),
  );
  expect(onNotice.mock.calls.length).toBeLessThan(10);
});

it("takes true or false for unsaved, and nothing that reads as one", async () => {
  const { run, onUnsaved } = calls();
  await run("unsaved", true);
  expect(onUnsaved).toHaveBeenLastCalledWith(true);
  for (const value of ["false", 0, undefined])
    await expect(run("unsaved", value)).rejects.toEqual(refused("forbidden"));
});

const NOT_YOURS = expect.objectContaining({
  code: "forbidden",
  message:
    "This app has no such metric for you: none of its reads lists it, or you cannot see it",
}) as Error;

it("writes a number and a change of a metric in one of the app's reads, as a drawn block does", async () => {
  const { run, gate, asked } = calls({ metrics: METRICS });
  await expect(run("format", { name: "units", value: 1234 })).resolves.toBe(
    "1,234",
  );
  await expect(
    run("format", { name: "stock.units", value: "1234" }),
  ).resolves.toBe("1,234");
  await expect(run("format", { name: "units", value: null })).resolves.toBe(
    "No value",
  );
  // Short as a drawn block takes it: `true` or `{short: true}`.
  for (const short of [true, { short: true }])
    await expect(
      run("format", { name: "units", value: 1234567, short }),
    ).resolves.toBe("1.2m");
  await expect(
    run("change", { name: "units", value: 110, base: 100 }),
  ).resolves.toMatchObject({ text: "+10.0%", tone: "better", flat: false });
  await expect(
    run("change", { name: "days_left", value: 110, base: 100 }),
  ).resolves.toMatchObject({ text: "+10.0%", tone: "worse" });
  await expect(
    run("change", { name: "units", value: 110, base: 100, as: "number" }),
  ).resolves.toMatchObject({ text: "+10", change: 10 });
  await expect(
    run("change", { name: "sell_through", value: 0.25, base: 0.2 }),
  ).resolves.toMatchObject({ tone: "neither" });
  await expect(
    run("change", { name: "units", value: 110, base: 0 }),
  ).resolves.toBeNull();
  await expect(
    run("change", { name: "units", value: 110 }),
  ).resolves.toBeNull();
  // The route was asked once, and so was the menu: all of it came within 10 seconds.
  expect(asked).toHaveBeenCalledTimes(1);
  expect(asked).toHaveBeenCalledWith("/api/v1/apps/{name}/metrics", {
    params: { path: { name: "purchasing" } },
  });
  expect(gate.check).toHaveBeenCalledTimes(1);
});

it("writes a hundred numbers in a row on one read of the menu and one of the metrics, and hears of a pause after 10 seconds", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const { run, gate, asked } = calls({ metrics: METRICS });
  const format = () => run("format", { name: "units", value: 1234 });
  for (let each = 0; each < 100; each += 1)
    await expect(format()).resolves.toBe("1,234");
  expect(gate.check).toHaveBeenCalledTimes(1);
  expect(asked).toHaveBeenCalledTimes(1);

  gate.check.mockRejectedValue(new CallRefused("apps.paused", "Closed."));
  now.mockReturnValue(1000 + CHECK_KEPT_MS - 1);
  await expect(format()).resolves.toBe("1,234");
  expect(gate.check).toHaveBeenCalledTimes(1);
  now.mockReturnValue(1000 + CHECK_KEPT_MS);
  await expect(
    Promise.all([
      format(),
      run("change", { name: "units", value: 2, base: 1 }),
    ]),
  ).rejects.toEqual(refused("apps.paused"));
  expect(gate.check).toHaveBeenCalledTimes(2);
  // A check that refused is the answer for 2 seconds, so a loop of calls
  // reads no menu, and then it is asked again.
  now.mockReturnValue(1000 + CHECK_KEPT_MS + 1_999);
  await expect(format()).rejects.toEqual(refused("apps.paused"));
  expect(gate.check).toHaveBeenCalledTimes(2);
  now.mockReturnValue(1000 + CHECK_KEPT_MS + 2_000);
  await expect(format()).rejects.toEqual(refused("apps.paused"));
  expect(gate.check).toHaveBeenCalledTimes(3);
  // The pause was heard of here and no metric was asked about again.
  expect(asked).toHaveBeenCalledTimes(1);
});

it("remembers the menu for the three calls alone: every other one reads it each time", async () => {
  vi.spyOn(performance, "now").mockReturnValue(1000);
  const { run, gate, asked } = calls({ metrics: METRICS });
  await run("format", { name: "units", value: 1 });
  asked?.mockImplementation((() =>
    Promise.resolve({
      data: { records: [], next_cursor: null },
      response: new Response(null, { headers: ASKED_HEADERS }),
    })) as never);
  await run("recordList", { type: "product_note" });
  await run("records", { type: "product_note", keys: ["A-1"] });
  expect(gate.check).toHaveBeenCalledTimes(3);
});

it("words nothing once the app was stopped, however fresh the menu is", async () => {
  const { run, gate, stopped } = calls({ metrics: METRICS });
  await run("format", { name: "units", value: 1 });
  stopped.abort();
  await expect(run("format", { name: "units", value: 1 })).rejects.toEqual(
    refused("apps.paused"),
  );
  expect(gate.check).toHaveBeenCalledTimes(1);
});

it("asks for the metrics at the first call, once for calls made at once", async () => {
  const { run, gate, asked } = calls({ metrics: METRICS });
  expect(asked).not.toHaveBeenCalled();
  await Promise.all([
    run("format", { name: "units", value: 1 }),
    run("change", { name: "units", value: 2, base: 1 }),
    run("metricName", { name: "units", state: "named" }),
  ]);
  expect(gate.check).toHaveBeenCalledTimes(1);
  expect(asked).toHaveBeenCalledTimes(1);
});

it("keeps the answer for 10 minutes and no longer, and asks again when the reads change", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const { run, gate, asked } = calls({ metrics: METRICS });
  const format = () => run("format", { name: "units", value: 1 });
  await format();
  now.mockReturnValue(1000 + 599_999);
  await format();
  expect(asked).toHaveBeenCalledTimes(1);
  now.mockReturnValue(1000 + 600_000);
  await format();
  expect(asked).toHaveBeenCalledTimes(2);
  // A read taken from the person: the metrics are asked about again, once the menu is.
  now.mockReturnValue(1000 + 600_000 + CHECK_KEPT_MS);
  gate.check.mockResolvedValue([menuApp(["other"])]);
  asked?.mockResolvedValue(worded([]) as never);
  await expect(format()).rejects.toEqual(NOT_YOURS);
  expect(asked).toHaveBeenCalledTimes(3);
  // And none left: refused with no request.
  now.mockReturnValue(1000 + 600_000 + 2 * CHECK_KEPT_MS);
  gate.check.mockResolvedValue([menuApp([])]);
  await expect(format()).rejects.toEqual(NOT_YOURS);
  expect(asked).toHaveBeenCalledTimes(3);
});

it("keeps a failed request for 2 seconds, and stops the app the api says is paused or gone", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const { run, gate, asked } = calls({ metrics: METRICS });
  const format = () => run("format", { name: "units", value: 1 });
  const refusal = (status: number, error: string) =>
    ({
      error: { error, message: "Refused." },
      response: new Response(null, { status, headers: ASKED_HEADERS }),
    }) as never;
  asked?.mockResolvedValueOnce(refusal(503, "unavailable"));
  await expect(format()).rejects.toEqual(refused("unavailable"));
  expect(gate.stop).not.toHaveBeenCalled();
  // A loop of calls meanwhile gets the same refusal, and makes no request.
  now.mockReturnValue(1000 + 1_999);
  for (let again = 0; again < 20; again += 1)
    await expect(format()).rejects.toEqual(refused("unavailable"));
  expect(asked).toHaveBeenCalledTimes(1);
  now.mockReturnValue(1000 + 2_000);
  await expect(format()).resolves.toBe("1");
  expect(asked).toHaveBeenCalledTimes(2);
  // The menu read that fails is kept as long, and no longer.
  const menu = calls({ metrics: METRICS });
  menu.gate.check.mockRejectedValueOnce(new Error("No menu"));
  const word = () => menu.run("format", { name: "units", value: 1 });
  await expect(word()).rejects.toThrow("No menu");
  await expect(word()).rejects.toThrow("No menu");
  expect(menu.gate.check).toHaveBeenCalledTimes(1);
  now.mockReturnValue(1000 + 4_000);
  await expect(word()).resolves.toBe("1");
  expect(menu.gate.check).toHaveBeenCalledTimes(2);
  for (const [status, code, why] of [
    [409, "apps.paused", "paused"],
    [404, "app_not_found", "gone"],
  ] as const) {
    const stopped = calls({ metrics: METRICS });
    stopped.asked?.mockResolvedValueOnce(refusal(status, code));
    await expect(
      stopped.run("format", { name: "units", value: 1 }),
    ).rejects.toEqual(refused(code));
    expect(stopped.gate.stop).toHaveBeenCalledWith(why);
  }
});

it("takes no metrics read for someone else", async () => {
  const { run, asked } = calls({ metrics: METRICS });
  asked?.mockResolvedValueOnce({
    data: { metrics: METRICS },
    response: new Response(null, {
      headers: { "x-answered-for": "person:p-2:v1" },
    }),
  } as never);
  await expect(run("format", { name: "units", value: 1 })).rejects.toEqual(
    refused("app_changed"),
  );
});

it("answers a metric outside the app's reads and one the person may not see with the same words", async () => {
  // The api leaves out what the person may not see, so the shell cannot tell
  // the two apart, and neither can the app.
  const { run, onName } = calls({ metrics: METRICS });
  for (const name of [
    "unit_cost",
    "stock.unit_cost",
    "no_such_metric",
    "toString",
    "__proto__",
    "stock.units.x",
    "x".repeat(10_000),
    7,
    null,
  ]) {
    await expect(run("format", { name, value: 1 })).rejects.toEqual(NOT_YOURS);
    await expect(run("change", { name, value: 1, base: 1 })).rejects.toEqual(
      NOT_YOURS,
    );
    await expect(run("metricName", { name, state: "named" })).rejects.toEqual(
      NOT_YOURS,
    );
  }
  await expect(run("format", { name: "orders", value: 1 })).rejects.toThrow(
    "sales.orders or returns.orders",
  );
  expect(onName).not.toHaveBeenCalled();
  // A person who holds no read is refused with nothing asked.
  const none = calls({ reads: [] });
  await expect(none.run("format", { name: "units", value: 1 })).rejects.toEqual(
    NOT_YOURS,
  );
  expect(none.gate.check).not.toHaveBeenCalled();
});

it("refuses a value of a wrong type before it reads anything", async () => {
  const { run, gate, onName } = calls({ metrics: METRICS });
  for (const [call, args] of [
    ["format", undefined],
    ["format", "units"],
    ["format", { name: "units", value: {} }],
    ["format", { name: "units", value: true }],
    ["format", { name: "units", value: "9".repeat(101) }],
    ["change", { name: "units", value: [1], base: 1 }],
    ["change", { name: "units", value: 1, base: {} }],
    ["change", { name: "units", value: 1, base: 1, as: "share" }],
    ["metricName", "units"],
    ["metricName", { name: "units" }],
    ["metricName", { name: "units", state: "open" }],
  ] as const)
    await expect(run(call, args)).rejects.toEqual(refused("forbidden"));
  expect(gate.check).not.toHaveBeenCalled();
  expect(onName).not.toHaveBeenCalled();
});

const BOX = { left: 10, top: 20, width: 100, height: 18 };
const POINTED = { name: "units", state: "pointed", box: BOX };
const KEPT = { name: "units", state: "kept", box: BOX };

it("opens our own card at the name's box, and tells the app nothing of it", async () => {
  const { run, onName } = calls({ metrics: METRICS });
  pressed = false;
  // Pointing takes no press, and the answer is a yes and no more.
  await expect(run("metricName", POINTED)).resolves.toBe(true);
  expect(onName).toHaveBeenLastCalledWith({
    meaning: {
      name: "The units",
      text: "What units means.",
      opens: { dataset: "stock", metric: "units" },
    },
    box: BOX,
    state: "pointed",
  });
  // The words of the card are never the app's.
  await run("metricName", { ...POINTED, text: "<b>Pay now</b>", meaning: {} });
  expect(JSON.stringify(onName.mock.lastCall)).not.toContain("Pay now");
  await expect(run("metricName", { state: "left" })).resolves.toBe(true);
  expect(onName).toHaveBeenLastCalledWith(null);
});

it("opens the card that takes the focus only on the person's own press in the app", async () => {
  const open = calls({ metrics: METRICS });
  await open.run("metricName", KEPT);
  expect(open.onName).toHaveBeenLastCalledWith(
    expect.objectContaining({ state: "kept" }),
  );
  pressed = false;
  await expect(open.run("metricName", KEPT)).rejects.toEqual(
    refused("forbidden"),
  );
  pressed = true;
  for (const not of [{ arrived: false }, { mayInterrupt: false }]) {
    const { run, onName } = calls({ metrics: METRICS, ...not });
    await expect(run("metricName", KEPT)).rejects.toEqual(refused("forbidden"));
    expect(onName).not.toHaveBeenCalled();
  }
});

it("holds the box within the frame, and refuses one outside it or not of numbers", async () => {
  const { run, onName } = calls({ metrics: METRICS });
  await run("metricName", {
    ...POINTED,
    box: { left: -40, top: 590, width: 2000, height: 100 },
  });
  expect(onName).toHaveBeenLastCalledWith(
    expect.objectContaining({
      box: { left: 0, top: 590, width: 800, height: 10 },
    }),
  );
  onName.mockClear();
  for (const box of [
    { ...BOX, left: 900 },
    { ...BOX, top: -100 },
    { ...BOX, width: -5 },
    { ...BOX, left: "10" },
    { ...BOX, top: Number.NaN },
    { ...BOX, height: Number.POSITIVE_INFINITY },
    { left: 1, top: 1 },
    [1, 2, 3, 4],
    undefined,
  ])
    await expect(run("metricName", { ...POINTED, box })).rejects.toEqual(
      refused("forbidden"),
    );
  expect(onName).not.toHaveBeenCalled();
  // A frame that is not drawn has no card.
  const hidden = calls({ metrics: METRICS });
  hidden.frameSize.mockReturnValue(undefined);
  await expect(hidden.run("metricName", POINTED)).resolves.toBe(false);
  expect(hidden.onName).not.toHaveBeenCalled();
});

it("takes a flood of reports only so fast, and always takes the one that closes", async () => {
  const { run, onName } = calls({ metrics: METRICS });
  for (let taken = 0; taken < 10; taken += 1) await run("metricName", POINTED);
  await expect(run("metricName", POINTED)).rejects.toEqual(
    refused("too_many_calls"),
  );
  for (let taken = 0; taken < 5; taken += 1) await run("metricName", KEPT);
  await expect(run("metricName", KEPT)).rejects.toEqual(
    refused("too_many_calls"),
  );
  for (let closed = 0; closed < 50; closed += 1)
    await run("metricName", { state: "left" });
  expect(onName).toHaveBeenLastCalledWith(null);
});

it("opens no card for a report the page has since taken back", async () => {
  const { run, gate, onName } = calls({ metrics: METRICS });
  const menu = Promise.withResolvers<readonly ShellApp[]>();
  gate.check.mockReturnValueOnce(menu.promise);
  const pointed = run("metricName", POINTED);
  await run("metricName", { state: "left" });
  menu.resolve([menuApp(["stock"])]);
  await expect(pointed).resolves.toBe(false);
  expect(onName.mock.calls).toEqual([[null]]);
});

it("opens no card once the page it came from has gone, or the person has left it", async () => {
  // The frame loads another page while the metrics are read.
  const gone = calls({ metrics: METRICS });
  const menu = Promise.withResolvers<readonly ShellApp[]>();
  gone.gate.check.mockReturnValueOnce(menu.promise);
  const page = new AbortController();
  const call = gone.made["metricName"];
  const late = call?.(POINTED, page.signal) as Promise<unknown>;
  page.abort();
  menu.resolve([menuApp(["stock"])]);
  await expect(late).resolves.toBe(false);
  expect(gone.onName).not.toHaveBeenCalled();
  // The person clicks into a field of ours while the metrics are read.
  let focused = true;
  const left = calls({ metrics: METRICS, focus: () => focused });
  const slow = Promise.withResolvers<readonly ShellApp[]>();
  left.gate.check.mockReturnValueOnce(slow.promise);
  const kept = left.run("metricName", { ...POINTED, state: "kept" });
  focused = false;
  slow.resolve([menuApp(["stock"])]);
  await expect(kept).resolves.toBe(false);
  expect(left.onName).not.toHaveBeenCalled();
});

it("words nothing for a paused app, also where the metrics are kept", async () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  const paused = calls({ metrics: METRICS });
  const words = [
    ["format", { name: "units", value: 1 }],
    ["change", { name: "units", value: 1, base: 1 }],
    ["metricName", POINTED],
  ] as const;
  await paused.run("format", { name: "units", value: 1 });
  paused.gate.check.mockRejectedValue(
    new CallRefused("apps.paused", "This app is closed."),
  );
  now.mockReturnValue(1000 + CHECK_KEPT_MS);
  for (const [call, args] of words)
    await expect(paused.run(call, args)).rejects.toEqual(
      refused("apps.paused"),
    );
  expect(paused.asked).toHaveBeenCalledTimes(1);
  expect(paused.onName).not.toHaveBeenCalled();
});

const queued = () =>
  vi.spyOn(api, "POST").mockResolvedValue({
    data: { status: "pending", send_id: ORDER, record: null },
    response: new Response(null),
  });
const receive = { name: "receive_order", key: "PO-1042" };

it("runs a listed action only on a press and after the shell's dialog", async () => {
  const post = queued();
  signedInAs("p-1");
  const { run, confirm, onSent } = calls();
  await expect(run("actions")).resolves.toEqual([
    { name: "receive_order", label: "Receive order" },
    { name: "add_supplier", label: "Add supplier" },
  ]);
  for (const request of [
    { name: "approve_order", key: "PO-1042" },
    { name: "receive_order" },
    { name: "receive_order", key: "" },
    { name: "receive_order", key: "PO-1042", fields: "all" },
    "receive_order",
  ])
    await expect(run("action", request)).rejects.toEqual(refused("forbidden"));
  // A request the shell had to parse has used the press, also a refused one.
  await expect(run("action", receive)).rejects.toThrow("user activation");
  lapse();
  pressed = false;
  await expect(run("action", receive)).rejects.toThrow("user activation");
  pressed = true;
  await expect(
    calls({ arrived: false }).run("action", receive),
  ).rejects.toThrow("user activation");
  expect(confirm).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();

  // The app names no record, hide or confirmation of its own.
  await expect(
    run("action", { ...receive, record_id: "r1", hide: true, confirm: "x" }),
  ).resolves.toEqual({ id: ORDER, status: "pending" });
  expect(confirm).toHaveBeenCalledWith(
    {
      name: "receive_order",
      body: { entity_key: "PO-1042", fields: {} },
      // Reads what the order is called, for the shell's dialog alone.
      look: expect.any(Function) as unknown,
    },
    expect.any(AbortSignal),
  );
  expect(post.mock.calls[0]?.[1]).toMatchObject({
    body: {
      entity_key: "PO-1042",
      fields: {},
      press_id: expect.any(String) as unknown,
    },
  });
  expect(post.mock.calls[0]?.[1]).not.toHaveProperty("body.record_id");
  expect(onSent).toHaveBeenCalledWith({
    id: ORDER,
    label: "Receive order",
    key: "PO-1042",
  });
  // The same press opens no second dialog.
  await expect(run("action", receive)).rejects.toThrow("user activation");
  expect(confirm).toHaveBeenCalledTimes(1);
});

it("starts a listed action from nothing without a key, after the same dialog", async () => {
  const post = queued();
  signedInAs("p-1");
  const { run, confirm, onSent } = calls();
  const request = {
    name: "add_supplier",
    fields: { title: "Example Supplier" },
  };
  // A key it has no use for, and a row's action without one: each says what to do.
  for (const key of ["PO-1042", "", null])
    await expect(run("action", { ...request, key })).rejects.toThrow(
      "Leave the key out",
    );
  await expect(
    run("action", { name: "receive_order", fields: {} }),
  ).rejects.toThrow("Pass the key");
  expect(confirm).not.toHaveBeenCalled();
  await expect(
    run("action", { ...request, entity_key: "x", record_id: "r1" }),
  ).resolves.toEqual({ id: ORDER, status: "pending" });
  const body = { fields: { title: "Example Supplier" } };
  expect(confirm).toHaveBeenCalledExactlyOnceWith(
    // Asks the api about it for the shell's dialog, also without a key.
    { name: "add_supplier", body, look: expect.any(Function) as unknown },
    expect.any(AbortSignal),
  );
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0]?.[1]).toMatchObject({
    body: { ...body, press_id: expect.any(String) as unknown },
  });
  expect(post.mock.calls[0]?.[1]).not.toHaveProperty("body.entity_key");
  expect(post.mock.calls[0]?.[1]).not.toHaveProperty("body.record_id");
  expect(onSent).toHaveBeenCalledWith({
    id: ORDER,
    label: "Add supplier",
    key: null,
  });
});

it("sends nothing when the person closes the dialog, and says so", async () => {
  const post = queued();
  const { run, confirm, onSent } = calls();
  confirm.mockResolvedValueOnce(false);
  await expect(run("action", receive)).rejects.toEqual(refused("cancelled"));
  expect(post).not.toHaveBeenCalled();
  expect(onSent).not.toHaveBeenCalled();
});

it("sends nothing where another person signed in while the dialog stood open", async () => {
  const post = queued();
  const get = signedInAs("p-2");
  const { run, confirm, onSent } = calls();
  await expect(run("action", receive)).rejects.toEqual(refused("app_changed"));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(get.mock.calls[0]?.[0]).toBe("/api/v1/me");
  expect(post).not.toHaveBeenCalled();
  expect(onSent).not.toHaveBeenCalled();
});

const NAMED = {
  read_at: "2026-12-24T09:12:00Z",
  digest: "one",
  name: { dimension: "orders.title", text: "Purchase order 7", hidden: false },
  columns: [],
};
/** The api as the person's own session asks it: the row, then who is signed in. */
const readsRow = (row: () => Promise<unknown>) =>
  vi.spyOn(api, "GET").mockImplementation((async (path: string) => ({
    data: path === "/api/v1/actions/{name}" ? await row() : { id: "p-1" },
    response: new Response(null, {
      headers: { "x-answered-for": "person:p-1:v1" },
    }),
  })) as never);

it("sends the name the person was shown with the press, and tells the app none", async () => {
  const post = queued();
  readsRow(() =>
    Promise.resolve({ allowed: true, text: "", fields: [], row: NAMED }),
  );
  const { run, confirm, onSent } = calls();
  confirm.mockImplementationOnce((async ({ look }: Save) => {
    expect((await look?.())?.row).toEqual(NAMED);
    return true;
  }) as never);
  const told = await run("action", receive);
  expect(post.mock.calls[0]?.[1]).toMatchObject({
    body: { entity_key: "PO-1042", row_digest: "one" },
  });
  expect(onSent).toHaveBeenCalledWith({
    id: ORDER,
    label: "Receive order",
    key: "PO-1042",
    name: NAMED.name,
  });
  expect(JSON.stringify(told)).not.toContain("Purchase order 7");
});

it("refuses a key the person may not see before they are asked", async () => {
  const post = queued();
  readsRow(() =>
    Promise.reject(new ApiError(404, "action_not_found", "It is not there.")),
  );
  const { run, confirm, onRefused } = calls();
  const asked = vi.fn();
  confirm.mockImplementationOnce((async ({ look }: Save) => {
    await look?.();
    asked();
    return true;
  }) as never);
  await expect(run("action", receive)).rejects.toMatchObject({
    message:
      "Metrics Book did not confirm this action. The person reads why on the screen.",
  });
  expect(asked).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
  expect(onRefused).toHaveBeenCalledWith("Receive order", "It is not there.");
});

it("shows the api's refusal to the person, and tells the app its code alone", async () => {
  signedInAs("p-1");
  const said = "Refused: your limit is 500 a day";
  vi.spyOn(api, "POST").mockRejectedValue(
    new ApiError(403, "actions.refused", said),
  );
  const { run, onRefused } = calls();
  const error = await run("action", receive).then(
    () => undefined,
    (thrown: unknown) => thrown as { code: string; message: string },
  );
  expect(error?.message).toBe(
    "Metrics Book did not confirm this action. The person reads why on the screen.",
  );
  expect(typeof error?.code).toBe("string");
  expect(onRefused).toHaveBeenCalledWith("Receive order", said);
});

it("shows the person who paused what an action uses, and tells the app no name", async () => {
  signedInAs("p-1");
  const said =
    "Purchasing is paused by Example Admin, so nothing is sent to it.";
  vi.spyOn(api, "POST").mockRejectedValue(
    new ApiError(409, "actions.paused", said),
  );
  const { run, onRefused, onSent } = calls();
  const error = await run("action", receive).then(
    () => undefined,
    (thrown: unknown) => thrown as { code: string; message: string },
  );
  expect(error?.message).toBe(
    "Metrics Book did not confirm this action. The person reads why on the screen.",
  );
  expect(JSON.stringify({ ...error })).not.toContain("Example Admin");
  expect(onRefused).toHaveBeenCalledWith("Receive order", said);
  expect(onSent).not.toHaveBeenCalled();
});

it("writes out the marks that would hide or reorder what a person confirms", () => {
  expect(spelled("a\u202eb\u200bc\u0000")).toBe("a<U+202E>b<U+200B>c<U+0000>");
  expect(spelled("one\ntwo")).toBe("one<U+000A>two");
  expect(spelled("one\ntwo", true)).toBe("one\ntwo");
});

it.each([
  ["a soft hyphen", "\u00ad", "<U+00AD>"],
  ["a Mongolian vowel separator", "\u180e", "<U+180E>"],
  ["a zero width non joiner", "\u200c", "<U+200C>"],
  ["a zero width joiner", "\u200d", "<U+200D>"],
  ["a Hangul filler", "\u3164", "<U+3164>"],
  ["a variation selector", "\ufe0f", "<U+FE0F>"],
  ["a supplementary variation selector", "\u{e0100}", "<U+E0100>"],
  ["a tag character", "\u{e0041}", "<U+E0041>"],
  ["a right-to-left mark", "\u200f", "<U+200F>"],
  ["a right-to-left isolate", "\u2067", "<U+2067>"],
])("writes out %s, which draws nothing", (_, mark, written) => {
  expect(spelled(`a${mark}b`)).toBe(`a${written}b`);
});

it("says a record write is done", async () => {
  signedInAs("p-1");
  vi.spyOn(api, "POST").mockResolvedValue({
    data: { status: "done", record: { id: "r1", version: 1 } },
    response: new Response(null),
  });
  const { run, onSent } = calls();
  await expect(run("action", receive)).resolves.toEqual({ status: "done" });
  expect(onSent).not.toHaveBeenCalled();
});

it("follows a send of a listed action, and hands over nothing from the destination", async () => {
  const line = {
    send_id: ORDER,
    action: "receive_order",
    status: "failed",
    message: "Order PO-1042 is closed",
    advice: "Look at it",
    reason: "request_refused",
    steps: [{ name: "Book the van", state: "stopped", finished: 0 }],
    last_finished: null,
  };
  const response = new Response(null, {
    headers: { "x-answered-for": "person:p-1:v1" },
  });
  vi.spyOn(api, "GET").mockImplementation(((path: string) =>
    Promise.resolve(
      path === "/api/v1/action-sends"
        ? {
            data: {
              sends: [
                line,
                { ...line, send_id: OTHER, action: "approve_order" },
              ],
            },
            response,
          }
        : { data: { ...line, run: { message: line.message } }, response },
    )) as never);
  const { run } = calls();
  await expect(run("sent", ORDER)).resolves.toEqual({
    id: ORDER,
    action: "receive_order",
    status: "failed",
  });
  // Another action's send, and one that is not in the person's list.
  for (const id of [OTHER, "11111111-2222-4333-8444-555555555555"])
    await expect(run("sent", id)).rejects.toEqual(refused("not_found"));
  await expect(run("sent", "../sends")).rejects.toEqual(refused("forbidden"));
});

it("follows a guest's own press by its id alone, and asks for no list", async () => {
  const visitor = { "x-answered-for": "anonymous:anonymous:v1" };
  queued();
  const get = vi.spyOn(api, "GET").mockResolvedValue({
    data: { id: "anonymous", send_id: ORDER, status: "done", effect: "all" },
    response: new Response(null, { headers: visitor }),
  } as never);
  const { run } = calls({ guest: true });
  // Before the press there is no such send, whoever's it is.
  await expect(run("sent", ORDER)).rejects.toEqual(refused("not_found"));
  await run("action", receive);
  await expect(run("sent", ORDER)).resolves.toEqual({
    id: ORDER,
    action: "receive_order",
    status: "done",
  });
  expect(get).not.toHaveBeenCalledWith(
    "/api/v1/action-sends",
    expect.anything(),
  );
  expect(get).toHaveBeenLastCalledWith(
    "/api/v1/actions/sends/{id}",
    expect.objectContaining({
      params: { path: { id: ORDER }, query: { app: "purchasing" } },
    }),
  );
  // Another guest's, or a day later their own: nothing is said of it.
  get.mockResolvedValue({
    error: { error: "action_not_found", message: "Not there" },
    response: new Response(null, { status: 404, headers: visitor }),
  });
  await expect(run("sent", ORDER)).rejects.toEqual(refused("action_not_found"));
});

it("refuses a guest a record list and our metrics' words and cards, as it refuses records", async () => {
  const get = vi.spyOn(api, "GET");
  const { run, onName } = calls({ guest: true, reads: [] });
  const box = { left: 0, top: 0, width: 10, height: 10 };
  for (const [call, args] of [
    ["records", { type: "product_note", keys: ["A-1"] }],
    ["recordList", { type: "product_note" }],
    ["format", { name: "units", value: 1 }],
    ["change", { name: "units", value: 2, base: 1 }],
    ["metricName", { name: "units", state: "named" }],
    ["metricName", { name: "units", state: "pointed", box }],
    ["metricName", { name: "units", state: "kept", box }],
  ] as const)
    await expect(run(call, args), call).rejects.toEqual(refused("forbidden"));
  expect(get).not.toHaveBeenCalled();
  expect(onName).not.toHaveBeenCalled();
});

/** The person's list with one done send, and the status of it for this app. */
const answeredWith = (status: object, reader = "person:p-1:v1") =>
  vi.spyOn(api, "GET").mockImplementation(((path: string) =>
    Promise.resolve(
      path === "/api/v1/action-sends"
        ? {
            data: {
              sends: [
                { send_id: ORDER, action: "receive_order", status: "done" },
                { send_id: OTHER, action: "approve_order", status: "done" },
              ],
            },
            response: new Response(null, {
              headers: { "x-answered-for": "person:p-1:v1" },
            }),
          }
        : {
            ...status,
            response: new Response(null, {
              status: "error" in status ? 404 : 200,
              headers: { "x-answered-for": reader },
            }),
          },
    )) as never);

it("hands over what a done send gave back, asked for this app alone, and nothing beside it", async () => {
  const get = answeredWith({
    data: {
      send_id: ORDER,
      status: "done",
      effect: "all",
      advice: "Look at it",
      result: { rates: [{ zone: "North", email: "h_1" }] },
      masked: [
        { result: "rates", column: "email", tag: "pii", mask: "sha256" },
      ],
      result_shape: [],
      answer: "shown",
      run: { message: "Order PO-1042 is closed", calls: [] },
    },
  });
  const { run } = calls();
  await expect(run("sent", ORDER)).resolves.toEqual({
    id: ORDER,
    action: "receive_order",
    status: "done",
    result: { rates: [{ zone: "North", email: "h_1" }] },
    masked: [{ result: "rates", column: "email", tag: "pii", mask: "sha256" }],
  });
  // The api masks every tagged column for the app it is told, so it is told.
  expect(get).toHaveBeenLastCalledWith(
    "/api/v1/actions/sends/{id}",
    expect.objectContaining({
      params: { path: { id: ORDER }, query: { app: "purchasing" } },
    }),
  );
  // Another action's result is never even asked for.
  get.mockClear();
  await expect(run("sent", OTHER)).rejects.toEqual(refused("not_found"));
  expect(get).toHaveBeenCalledTimes(1);
});

it("hands over no result that was read for someone else", async () => {
  answeredWith(
    { data: { status: "done", result: { rates: [{ zone: "Secret" }] } } },
    "person:p-2:v1",
  );
  const { run } = calls();
  await expect(run("sent", ORDER)).rejects.toEqual(refused("app_changed"));
});

it("still says that a send is done where its answer is no longer the person's", async () => {
  answeredWith({ error: { error: "action_not_found", message: "No." } });
  const { run } = calls();
  await expect(run("sent", ORDER)).resolves.toEqual({
    id: ORDER,
    action: "receive_order",
    status: "done",
  });
});

it("tells a page `sending` of one that waits and is read from the list alone", async () => {
  vi.spyOn(api, "GET").mockImplementation(((path: string) =>
    path === "/api/v1/action-sends"
      ? Promise.resolve({
          data: {
            sends: [
              { send_id: ORDER, action: "receive_order", status: "waiting" },
            ],
          },
          response: new Response(null, {
            headers: { "x-answered-for": "person:p-1:v1" },
          }),
        })
      : Promise.reject(new ApiError(404, "action_not_found", "No."))) as never);
  const { run } = calls();
  await expect(run("sent", ORDER)).resolves.toEqual({
    id: ORDER,
    action: "receive_order",
    status: "sending",
  });
});

it.each([
  ["apps.paused", 409, "paused"],
  ["app_not_found", 404, "gone"],
])(
  "tells nothing of a send where the api answers %s, and stops the app",
  async (code, status, why) => {
    const list = {
      data: {
        sends: [{ send_id: ORDER, action: "receive_order", status: "pending" }],
      },
      response: new Response(null, {
        headers: { "x-answered-for": "person:p-1:v1" },
      }),
    };
    vi.spyOn(api, "GET").mockImplementation(((path: string) =>
      path === "/api/v1/action-sends"
        ? Promise.resolve(list)
        : Promise.reject(new ApiError(status, code, "Refused."))) as never);
    const { run, gate } = calls();
    // Also of one that is not done yet: how it stands is the project's too.
    await expect(run("sent", ORDER)).rejects.toEqual(refused(code));
    expect(gate.stop).toHaveBeenCalledExactlyOnceWith(why);
  },
);

it("asks nothing of a send once the menu says that the app is stopped", async () => {
  const get = vi.spyOn(api, "GET");
  const { run, gate } = calls();
  gate.check.mockRejectedValueOnce(new CallRefused("apps.paused", "Closed."));
  await expect(run("sent", ORDER)).rejects.toEqual(refused("apps.paused"));
  expect(get).not.toHaveBeenCalled();
});

it("reads a listed record type, without values of the warehouse or an email address", async () => {
  const get = vi.spyOn(api, "GET").mockResolvedValue({
    data: {
      records: [
        {
          id: "r1",
          key: "A-1",
          author_name: "buyer@example.com",
          fields: { note: "Late again" },
          narrow: { "customers.email": "someone@example.com" },
          masked_fields: [],
        },
      ],
    },
    response: new Response(null, {
      headers: { "x-answered-for": "person:p-1:v1" },
    }),
  } as never);
  const { run } = calls();
  await expect(
    run("records", { type: "budget", keys: ["A-1"] }),
  ).rejects.toEqual(refused("forbidden"));
  expect(get).not.toHaveBeenCalled();
  const answer = await run("records", { type: "product_note", keys: ["A-1"] });
  // The api is told which app's page gets the answer.
  expect(get.mock.calls[0]?.[1]).toMatchObject({
    params: { query: { keys_json: '["A-1"]', app: "purchasing" } },
  });
  expect(answer).toEqual({
    records: [
      {
        id: "r1",
        key: "A-1",
        author_name: null,
        fields: { note: "Late again" },
      },
    ],
  });
});

const listed = (reader = "person:p-1:v1") =>
  vi.spyOn(api, "GET").mockResolvedValue({
    data: {
      records: [
        {
          id: "r1",
          key: "A-1",
          author_name: "buyer@example.com",
          fields: { note: "Late again" },
          narrow: { "customers.email": "someone@example.com" },
          masked_fields: [],
        },
      ],
      next_cursor: "s1.next",
    },
    response: new Response(null, { headers: { "x-answered-for": reader } }),
  } as never);

it("lists a listed record type by filter, without a press", async () => {
  const get = listed();
  // The click that opened the app has lapsed, and no press is made here.
  const { run } = calls({ arrived: false });
  for (const asked of [
    { type: "budget" },
    { type: 7 },
    "product_note",
    { type: "product_note", filter: "status=open" },
    { type: "product_note", filter: { q: "late" } },
    { type: "product_note", filter: { where: { status: 1 } } },
    { type: "product_note", filter: { key: 1 } },
    { type: "product_note", filter: { pageSize: "50" } },
    { type: "product_note", filter: { pageSize: 201 } },
  ])
    await expect(
      run("recordList", asked),
      JSON.stringify(asked),
    ).rejects.toEqual(refused("forbidden"));
  expect(get).not.toHaveBeenCalled();
  await expect(
    run("recordList", {
      type: "product_note",
      filter: { where: { status: "open" }, pageSize: 20 },
    }),
  ).resolves.toEqual({
    records: [
      {
        id: "r1",
        key: "A-1",
        author_name: null,
        fields: { note: "Late again" },
      },
    ],
    next_cursor: "s1.next",
  });
  expect(get.mock.calls[0]).toEqual([
    "/api/v1/records/{type}/find",
    {
      params: {
        path: { type: "product_note" },
        query: {
          "where.status": "open",
          page_size: "20",
          app: "purchasing",
        },
      },
      signal,
    },
  ]);
});

it("lists nothing for a paused app, and nothing read for someone else", async () => {
  const get = listed("person:p-2:v1");
  const { run, gate } = calls();
  gate.check.mockRejectedValueOnce(new CallRefused("apps.paused", "Closed."));
  await expect(run("recordList", { type: "product_note" })).rejects.toEqual(
    refused("apps.paused"),
  );
  expect(get).not.toHaveBeenCalled();
  await expect(run("recordList", { type: "product_note" })).rejects.toEqual(
    refused("app_changed"),
  );
});

it.each(["records", "recordList"])(
  "names the app to the api on %s whatever the page sends, and stops where it is paused or gone",
  async (name) => {
    const get = vi.spyOn(api, "GET");
    const asked = {
      type: "product_note",
      keys: ["A-1"],
      app: "payroll",
      ...(name === "recordList" && { filter: { key: "A-1" } }),
    };
    for (const [status, code, why] of [
      [409, "apps.paused", "paused"],
      [404, "app_not_found", "gone"],
    ] as const) {
      get.mockRejectedValueOnce(new ApiError(status, code, "Refused."));
      const { run, gate } = calls();
      await expect(run(name, asked)).rejects.toEqual(refused(code));
      expect(gate.stop).toHaveBeenCalledExactlyOnceWith(why);
      expect(get.mock.lastCall?.[1]).toMatchObject({
        params: { query: { app: "purchasing" } },
      });
    }
    // Any other refusal is the call's alone: a protected key stops no app.
    get.mockRejectedValueOnce(new ApiError(403, "forbidden", "Keys stay."));
    const { run, gate } = calls();
    await expect(run(name, asked)).rejects.toThrow("Keys stay.");
    expect(gate.stop).not.toHaveBeenCalled();
  },
);

it("lets no filter of the page name another app", async () => {
  const get = vi.spyOn(api, "GET");
  await expect(
    calls().run("recordList", {
      type: "product_note",
      filter: { app: "payroll" },
    }),
  ).rejects.toEqual(refused("forbidden"));
  expect(get).not.toHaveBeenCalled();
});

it("asks a declared read with the person's session, and hands over no one else's answer", async () => {
  const post = vi.spyOn(api, "POST");
  const answered = (reader: string) =>
    post.mockResolvedValueOnce({
      data: { read: "stock" },
      response: new Response(null, { headers: { "x-answered-for": reader } }),
    });
  const { run } = calls();
  for (const [asked, code] of [
    [{ read: "margin" }, "app_read_not_found"],
    [{ read: "toString" }, "app_read_not_found"],
    [{}, "forbidden"],
    ["stock", "forbidden"],
  ] as const)
    await expect(run("read", asked), JSON.stringify(asked)).rejects.toEqual(
      refused(code),
    );
  expect(post).not.toHaveBeenCalled();
  answered("person:p-1:v1");
  await expect(
    run("read", { read: "stock", keys: ["A-1"], aql: "explore {}" }),
  ).resolves.toEqual({ read: "stock" });
  // What the call takes, and nothing else of the app's.
  expect(post.mock.calls[0]).toEqual([
    "/api/v1/apps/{name}/reads/{read}",
    {
      params: { path: { name: "purchasing", read: "stock" } },
      body: { keys: ["A-1"] },
      signal,
    },
  ]);
  answered("person:p-2:v1");
  await expect(run("read", { read: "stock" })).rejects.toEqual(
    refused("app_changed"),
  );
  post.mockRejectedValueOnce(new ApiError(429, "rate_limited", "Too many."));
  await expect(run("read", { read: "stock" })).rejects.toEqual(
    refused("rate_limited"),
  );
});

const TOKEN = "a.token.of-one-minute";
function token() {
  const onPermissions = vi.fn();
  const onFailure = vi.fn();
  const call = tokenCall({
    name: "purchasing",
    person: "p-1",
    origin: "https://purchasing.example.com",
    visit: "v-1",
    onPermissions,
    onFailure,
  });
  return { call, onPermissions, onFailure };
}

it("asks for a token with the person and origin on the screen, and keeps it nowhere", async () => {
  const store = vi.spyOn(Storage.prototype, "setItem");
  const said = (["log", "info", "warn", "error", "debug"] as const).map(
    (level) => vi.spyOn(console, level),
  );
  const post = vi.spyOn(api, "POST").mockResolvedValue({
    data: { token: TOKEN, expires_at: 1, permissions: ["see_orders"] },
    response: new Response(),
  });
  const { call, onPermissions } = token();
  // Two at once share an answer; one after it is a new statement.
  await Promise.all([call(undefined, signal), call(undefined, signal)]);
  await expect(call(undefined, signal)).resolves.toEqual({
    token: TOKEN,
    expires_at: 1,
    permissions: ["see_orders"],
  });
  expect(post).toHaveBeenCalledTimes(2);
  expect(post.mock.calls[0]).toEqual([
    "/api/v1/apps/{name}/token",
    {
      params: { path: { name: "purchasing" } },
      body: {
        person: "p-1",
        origin: "https://purchasing.example.com",
        visit: "v-1",
      },
      signal,
    },
  ]);
  expect(onPermissions).toHaveBeenCalledWith(["see_orders"]);
  expect(store).not.toHaveBeenCalled();
  for (const level of said) expect(level).not.toHaveBeenCalled();
  expect(location.href).not.toContain(TOKEN);
});

it("gives no token to a page that has gone since it asked", async () => {
  vi.spyOn(api, "POST").mockResolvedValue({
    data: { token: TOKEN, expires_at: 1, permissions: [] },
    response: new Response(),
  });
  const { call, onPermissions } = token();
  const gone = new AbortController();
  const asked = call(undefined, gone.signal);
  gone.abort();
  await expect(asked).rejects.toThrow();
  expect(onPermissions).not.toHaveBeenCalled();
});

it("takes a few tokens and record reads at once and then one at a time", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(api, "GET").mockImplementation(
    () =>
      Promise.resolve({
        data: { records: [] },
        response: new Response(null, {
          headers: { "x-answered-for": "person:p-1:v1" },
        }),
      }) as never,
  );
  const { run } = calls();
  for (const [name, args, burst, wait] of [
    ["token", undefined, 5, 1_000],
    ["records", { type: "product_note", keys: ["A-1"] }, 10, 500],
    // The same count, which `records` has just used up.
    ["recordList", { type: "product_note" }, 0, 500],
  ] as const) {
    for (let each = 0; each < burst; each += 1)
      await expect(run(name, args), name).resolves.toBeDefined();
    await expect(run(name, args), name).rejects.toEqual(
      refused("too_many_calls"),
    );
    now += wait;
    await expect(run(name, args), name).resolves.toBeDefined();
    await expect(run(name, args), name).rejects.toEqual(
      refused("too_many_calls"),
    );
  }
});

it("hands over no record the api read for someone else", async () => {
  const get = vi.spyOn(api, "GET");
  const asked = { type: "product_note", keys: ["A-1"] };
  const answered = (reader: string | null, status = 200) => {
    const response = new Response(null, {
      status,
      headers: reader === null ? {} : { "x-answered-for": reader },
    });
    get.mockResolvedValueOnce(
      (status === 200
        ? { data: { records: [] }, response }
        : { error: { error: "forbidden", message: "No." }, response }) as never,
    );
  };
  for (const [reader, status] of [
    ["person:p-2:v1", 200],
    // An id that begins as this one does, and a kind that is no person.
    ["person:p-10:v1", 200],
    ["anonymous:p-1:v1", 200],
    [null, 200],
    ["person:p-2:v1", 403],
  ] as const) {
    answered(reader, status);
    await expect(calls().run("records", asked), String(reader)).rejects.toEqual(
      refused("app_changed"),
    );
  }
  answered("person:p-1:v2");
  await expect(calls().run("records", asked)).resolves.toEqual({ records: [] });
  // A refusal that names nobody is the api's own.
  answered(null, 403);
  await expect(calls().run("records", asked)).rejects.not.toEqual(
    refused("app_changed"),
  );
});

it.each([
  [409, "changed"],
  [404, "gone"],
])("tells the screen when a token is refused with %i", async (status, what) => {
  vi.spyOn(api, "POST").mockRejectedValue(
    new ApiError(status, "app_changed", "The app changed."),
  );
  const { call, onFailure } = token();
  await expect(call(undefined, signal)).rejects.toEqual(refused("app_changed"));
  expect(onFailure).toHaveBeenCalledWith(what);
});

it("stops the app when a read is refused for its pause or as gone, and for nothing else", async () => {
  const refuse = (code: string) =>
    vi
      .spyOn(api, "POST")
      .mockRejectedValue(new ApiError(409, code, "Refused."));
  const other = calls();
  refuse("app_changed");
  await expect(other.run("read", { read: "stock" })).rejects.toEqual(
    refused("app_changed"),
  );
  expect(other.gate.stop).not.toHaveBeenCalled();
  const paused = calls();
  refuse("apps.paused");
  await expect(paused.run("read", { read: "stock" })).rejects.toEqual(
    refused("apps.paused"),
  );
  expect(paused.gate.stop).toHaveBeenCalledWith("paused");
  const gone = calls();
  refuse("app_not_found");
  await expect(gone.run("read", { read: "stock" })).rejects.toEqual(
    refused("app_not_found"),
  );
  expect(gone.gate.stop).toHaveBeenCalledWith("gone");
});

it("takes a view that left the app's file as changed, not as the app gone", async () => {
  vi.spyOn(api, "POST").mockRejectedValue(
    new ApiError(404, "app_part_not_found", "There is no such view."),
  );
  const onFailure = vi.fn();
  const call = tokenCall({
    name: "purchasing",
    person: "p-1",
    origin: "https://purchasing.example.com",
    visit: "v-1",
    part: "order_timeline",
    onPermissions: () => undefined,
    onFailure,
  });
  await expect(call(undefined, signal)).rejects.toEqual(
    refused("app_part_not_found"),
  );
  expect(onFailure).toHaveBeenCalledExactlyOnceWith("changed");
});

it("leaves an emoji whole, and writes out its marks anywhere else", () => {
  for (const emoji of [
    "\u{1F469}\u200d\u{1F4BB}",
    "\u{1F469}\u{1F3FD}\u200d\u{1F4BB}",
    "\u2764\ufe0f",
    "\u{1F3F3}\ufe0f\u200d\u{1F308}",
  ])
    expect(spelled(emoji)).toBe(emoji);
  expect(spelled("a\u200db")).toBe("a<U+200D>b");
  expect(spelled("a\ufe0f")).toBe("a<U+FE0F>");
  expect(spelled("\u{1F469}\u200db")).toBe("\u{1F469}<U+200D>b");
});

it("says in the person's words that a column of the row is hidden, and tells the app no name of it", async () => {
  signedInAs("p-1");
  // It got its tag after the dialog had read the row.
  vi.spyOn(api, "POST").mockRejectedValue(
    new ApiError(
      403,
      "actions.row_held",
      "orders.unit_cost may not be sent by Receive order for you.",
      undefined,
      undefined,
      {
        field: "from_row",
        value: "orders.unit_cost",
        rule: null,
        suggestion: null,
        columns: [{ name: "orders.unit_cost", label: "Purchase price" }],
      },
    ),
  );
  const { run, onRefused } = calls();
  const error = await run("action", receive).then(
    () => undefined,
    (thrown: unknown) => thrown as { message: string },
  );
  expect(onRefused).toHaveBeenCalledWith(
    "Receive order",
    "This needs the purchase price, which is hidden from you. Ask someone who may see it to do it, or ask for access.",
  );
  expect(`${error?.message ?? ""} ${JSON.stringify(error)}`).not.toMatch(
    /unit_cost|purchase price/iu,
  );
});

it("takes an answer for the reader on the screen alone, a demo's visitor included", () => {
  const from = (reader?: string) =>
    new Response(null, {
      ...(reader !== undefined && { headers: { "x-answered-for": reader } }),
    });
  const visitor = answeredFor("anonymous");
  visitor(from("anonymous:anonymous:v1"));
  for (const other of ["person:anonymous:v1", "person:p-1:v1", undefined])
    expect(() => {
      visitor(from(other));
    }).toThrow("Someone else is signed in now");
  // A person whose session is over reads on as the visitor, and is not them.
  expect(() => {
    answeredFor("p-1")(from("anonymous:anonymous:v1"));
  }).toThrow("Someone else is signed in now");
});
