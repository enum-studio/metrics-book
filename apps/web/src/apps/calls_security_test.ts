import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../api/client";
import { appCalls, MAX_NOTICE, MAX_TITLE, plainText } from "./calls";
import { tokenCall } from "./token";

const signal = new AbortController().signal;
let pressed = false;
beforeEach(() => {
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
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "userActivation");
});

function calls({ arrived = true } = {}) {
  const heard = {
    onOpen: vi.fn(),
    onTitle: vi.fn(),
    onPath: vi.fn(),
    onUnsaved: vi.fn(),
    onNotice: vi.fn(),
  };
  const made = appCalls({
    app: {
      labels: { see_orders: "See orders", edit_orders: "Change orders" },
      pages: ["products/[product]", "products/stock"],
      records: ["product_note"],
    },
    permissions: () => ["see_orders"],
    arrived: () => arrived,
    token: () => "token",
    ...heard,
  });
  const run = (name: string, args?: unknown) =>
    new Promise<unknown>((resolve) => {
      const call = made[name];
      if (call === undefined) throw new Error(`No call ${name}`);
      resolve(call(args, signal));
    });
  return { ...heard, made, run };
}

const refused = (code: string) => expect.objectContaining({ code }) as Error;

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

it("answers every call of a later version with one code", async () => {
  const { run } = calls();
  for (const name of ["action", "actions", "sent", "read"])
    await expect(run(name, { name: "approve_order" })).rejects.toEqual(
      refused("not_available"),
    );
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
    response: new Response(),
  } as never);
  const { run } = calls();
  await expect(
    run("records", { type: "budget", keys: ["A-1"] }),
  ).rejects.toEqual(refused("forbidden"));
  expect(get).not.toHaveBeenCalled();
  const answer = await run("records", { type: "product_note", keys: ["A-1"] });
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
