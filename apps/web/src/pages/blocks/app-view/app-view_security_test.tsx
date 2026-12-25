/**
 * A view of an app as a block (D17): a frame on the app's origin with less than
 * the app's own screen has. It gets a token for that one view and hears of its
 * own permission alone, and it reads nothing of the project.
 */
import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../../api/client";
import { hearReader } from "../../../api/reader";
import { CONTRACT } from "../../../apps/bridge";
import { SILENT_AFTER_MS } from "../../../apps/frame";
import { viewingQuery } from "../../../shell/viewing";
import { pageQuery, shellQuery } from "../../data";
import { close, openAt, PAGE, SHELL } from "../../test-open";

const ORIGIN = "https://purchasing.example.com";
const VIEW = {
  app: "purchasing",
  view: "order_timeline",
  label: "Purchasing",
  origin: ORIGIN,
  path: "/views/timeline",
  contract: "trial-1",
  permission: "see_orders",
  permission_label: "See purchase orders",
  links: ["products/overview"],
};
const NAME = "purchasing.order_timeline";
const LIVE = { live_views: { [NAME]: VIEW } };

const stop: (() => void)[] = [];
beforeEach(() => {
  signs();
  vi.stubGlobal("IntersectionObserver", undefined);
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive: false },
  });
});
afterEach(() => {
  for (const each of stop.splice(0)) each();
  close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, "userActivation");
});

const pageWith = (live: object, height = 300) => ({
  ...PAGE,
  ...live,
  exports: ["pdf" as const],
  sections: [{ blocks: [{ app: { view: NAME, height } }] }],
});
/** The api signs every token; a test that needs otherwise says so before `show`. */
const signs = () =>
  vi.spyOn(api, "POST").mockImplementation((() =>
    Promise.resolve({
      data: {
        token: "view-token",
        expires_at: 1,
        permissions: ["see_orders"],
      },
      response: new Response(),
    })) as never);
const show = async (live: object = LIVE, search = "") =>
  openAt(`/pages/sales/overview${search}`, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, pageWith(live));
    client.setQueryData(shellQuery.queryKey, menuWith(true));
  });

const block = () => document.querySelector("[data-block=app]");
const said = () => block()?.textContent ?? "";
const PAUSED = { by: "Alex Example", at: "2026-11-02T13:05:00Z" };
/** The menu with the app in it, or without it, as the api answers it. */
const menuWith = (listed: boolean, app: object = {}) => ({
  ...SHELL,
  apps: listed
    ? [
        {
          name: "purchasing",
          label: "Purchasing",
          origin: ORIGIN,
          version: "v1",
          screens: [],
          permissions: ["see_orders"],
          labels: {},
          actions: [],
          reads: [],
          records: [],
          pages: [],
          opens: {},
          ...app,
        },
      ]
    : [],
});
/** The menu as the api answers it now; every other read goes where it did. */
const menu = (app: object = {}) => {
  const real = api.GET.bind(api) as (...asked: unknown[]) => unknown;
  vi.spyOn(api, "GET").mockImplementation(((path: string, init?: unknown) =>
    path === "/api/v1/shell"
      ? Promise.resolve({
          data: menuWith(true, app),
          response: new Response(null, {
            headers: { "x-answered-for": "person:viewer:v1" },
          }),
        })
      : real(path, init)) as never);
};
const leftOut = "A view from Purchasing is left out: its app is paused.";
const box = () => document.querySelector<HTMLElement>("[data-app-view]");
const frame = () =>
  document.querySelector<HTMLIFrameElement>("iframe.app-frame");
const change = (make: () => void = () => undefined) =>
  act(async () => {
    make();
    await new Promise((done) => setTimeout(done, 0));
  });
/** The block's code loads on its own, so what it draws is waited for. */
const shows = (check: () => void) =>
  vi.waitFor(async () => {
    await change();
    check();
  });
const drawn = () =>
  shows(() => {
    expect(frame()).not.toBeNull();
  });

/** A hello from the frame's window, as the app's page at this origin sends it. */
function hello(origin = ORIGIN) {
  const view = frame()?.contentWindow;
  if (view == null) throw new Error("No frame");
  const post = vi
    .spyOn(view, "postMessage")
    .mockImplementation(() => undefined);
  act(() => {
    dispatchEvent(
      Object.assign(new Event("message"), {
        source: view,
        origin,
        data: { type: "mb.hello", contract: CONTRACT },
      }),
    );
  });
  return post;
}

function greet() {
  const sent = hello().mock.calls[0] as unknown as [
    unknown,
    string,
    MessagePort[],
  ];
  const [message, target, ports] = sent;
  const port = ports[0];
  if (port === undefined) throw new Error("No port");
  stop.push(() => {
    port.close();
  });
  const heard: Record<string, unknown>[] = [];
  port.onmessage = ({ data }: MessageEvent<Record<string, unknown>>) => {
    heard.push(data);
  };
  let id = 0;
  return {
    message,
    target,
    port,
    heard,
    ask: async (call: string, args?: unknown) => {
      id += 1;
      const mine = id;
      await act(async () => {
        port.postMessage({ id: mine, call, args });
        await vi.waitFor(() => {
          expect(heard.some((each) => each.id === mine)).toBe(true);
        });
      });
      return heard.find((each) => each.id === mine);
    },
  };
}

it("draws the frame of an app, at its height, under its name", async () => {
  await show();
  await drawn();
  expect(frame()?.getAttribute("src")).toBe(`${ORIGIN}/views/timeline`);
  expect(frame()?.getAttribute("sandbox")).toBe(
    "allow-scripts allow-same-origin allow-forms allow-downloads allow-modals allow-popups allow-popups-to-escape-sandbox",
  );
  expect(frame()?.getAttribute("allow")).toBe("clipboard-write");
  expect(frame()?.getAttribute("referrerpolicy")).toBe("strict-origin");
  expect(frame()?.title).toBe("Purchasing");
  expect(box()?.style.height).toBe("300px");
  expect(block()?.querySelector("h3")?.textContent).toBe("Order timeline");
  const source = () =>
    block()?.querySelector("[data-mb-live=source]")?.textContent;
  expect(source()).toBe("Purchasing loading");
  const port = greet();
  expect(source()).toBe("Purchasing live");
  expect(port.target).toBe(ORIGIN);
  expect(port.message).toEqual({
    type: "mb.port",
    contract: "trial-1",
    theme: "light",
    language: document.documentElement.lang,
    path: "/views/timeline",
    permissions: ["see_orders"],
    labels: { see_orders: "See purchase orders" },
  });
});

it("gives no port to another origin", async () => {
  await show();
  await drawn();
  expect(hello("https://elsewhere.example.com")).not.toHaveBeenCalled();
});

it("signs a token for that view alone, and tells it of its own permission alone", async () => {
  const signed = vi.spyOn(api, "POST").mockImplementation((() =>
    Promise.resolve({
      data: {
        token: "view-token",
        expires_at: 1,
        permissions: ["see_orders", "edit_orders"],
      },
      response: new Response(),
    })) as never);
  await show();
  await drawn();
  const port = greet();
  expect(await port.ask("token")).toMatchObject({
    ok: true,
    value: { token: "view-token", permissions: ["see_orders"] },
  });
  expect(signed).toHaveBeenCalledWith(
    "/api/v1/apps/{name}/token",
    expect.objectContaining({
      params: { path: { name: "purchasing" } },
      body: expect.objectContaining({
        person: "viewer",
        origin: ORIGIN,
        part: "order_timeline",
      }) as unknown,
    }),
  );
  expect(await port.ask("can", "see_orders")).toMatchObject({ value: true });
  expect(await port.ask("can", "edit_orders")).toMatchObject({ value: false });
  // Nothing was sent that the app did not ask for.
  expect(port.heard.filter((each) => "event" in each)).toEqual([]);
});

it("reads nothing and runs nothing for a view", async () => {
  const posted = vi.spyOn(api, "POST");
  const got = vi.spyOn(api, "GET");
  await show();
  await drawn();
  const port = greet();
  for (const call of [
    "read",
    "records",
    "recordList",
    "action",
    "actions",
    "sent",
    "constructor",
    "anything",
  ])
    expect(await port.ask(call, { read: "stock" })).toMatchObject({
      ok: false,
      error: {
        code: "not_available",
        message: `A view on a page has no ${call}. Open the app for it.`,
      },
    });
  for (const call of ["title", "path", "unsaved"])
    expect(await port.ask(call, "x")).toMatchObject({ ok: true });
  const paths = [posted, got].flatMap((spy) =>
    (spy.mock.calls as unknown as unknown[][]).map(([path]) => String(path)),
  );
  // The one call is the shell asking whether it may draw the frame at all.
  expect(paths.filter((path) => /apps|records|actions/u.test(path))).toEqual([
    "/api/v1/apps/{name}/token",
  ]);
});

it("opens a listed page on the person's press, and no other", async () => {
  menu();
  const { router } = await show();
  await drawn();
  const port = greet();
  const open = { key: "-", page: "products/overview" };
  // Nobody pressed anything.
  expect(await port.ask("open", open)).toMatchObject({ ok: false });
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive: true },
  });
  // A press, with the focus still outside the view.
  expect(await port.ask("open", open)).toMatchObject({
    ok: false,
    error: { code: "forbidden" },
  });
  frame()?.focus();
  expect(
    await port.ask("open", { key: "-", page: "people/pay" }),
  ).toMatchObject({ ok: false });
  expect(router.state.location.pathname).toBe("/pages/sales/overview");
  // The view leaves with the page, so its answer is not waited for.
  port.port.postMessage({ id: 100, call: "open", args: open });
  await shows(() => {
    expect(router.state.location.pathname).toBe("/pages/products/overview");
  });
});

it("takes a height within bounds, and not too often", async () => {
  await show();
  await drawn();
  const port = greet();
  // No time passes, so the allowance does not refill on a slow machine.
  vi.spyOn(performance, "now").mockReturnValue(performance.now());
  for (const height of [59, 801, 100.5, "400", null, Number.NaN])
    expect(await port.ask("height", height)).toMatchObject({
      ok: false,
      error: { code: "forbidden" },
    });
  expect(box()?.style.height).toBe("300px");
  expect(await port.ask("height", 60)).toMatchObject({ ok: true });
  expect(await port.ask("height", 800)).toMatchObject({ ok: true });
  expect(box()?.style.height).toBe("800px");
  const answers = [];
  for (let turn = 0; turn < 12; turn++)
    answers.push(await port.ask("height", 200));
  expect(answers.at(-1)).toMatchObject({
    error: { code: "too_many_calls" },
  });
});

it("is a new frame when its address changes", async () => {
  const { client } = await show();
  await drawn();
  const first = frame();
  await change(() => {
    client.setQueryData(
      pageQuery(PAGE.path).queryKey,
      pageWith({
        live_views: { [NAME]: { ...VIEW, path: "/views/other" } },
      }),
    );
  });
  await shows(() => {
    expect(frame()?.getAttribute("src")).toBe(`${ORIGIN}/views/other`);
  });
  expect(frame()).not.toBe(first);
});

it("goes when another person's answer arrives", async () => {
  await show();
  await drawn();
  await change(() => {
    hearReader("person:other:v1");
  });
  await shows(() => {
    expect(frame()).toBeNull();
  });
});

it.each([
  [
    "another person",
    {
      actor: { id: "viewer", name: "Viewer" },
      target: { id: "other", name: "Other" },
      remaining_seconds: 600,
    },
  ],
  ["a view that has ended", "ended"],
])("is not drawn or asked for while viewing as %s", async (_name, viewing) => {
  const { client } = await show();
  await drawn();
  const asked = vi.mocked(api.POST).mock.calls.length;
  await change(() => {
    client.setQueryData(viewingQuery.queryKey, viewing as never);
  });
  await shows(() => {
    expect(frame()).toBeNull();
  });
  expect(box()).toBeNull();
  expect(vi.mocked(api.POST).mock.calls.length).toBe(asked);
});

/** Holds a view far from the screen until the answer is called. */
function scrolled() {
  let near: (() => void) | undefined;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(
        private readonly tell: (entries: { isIntersecting: boolean }[]) => void,
      ) {}
      observe(target: Element) {
        if (target.hasAttribute("data-app-view"))
          near = () => {
            this.tell([{ isIntersecting: true }]);
          };
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
  return {
    seen: () => near !== undefined,
    near: () => near?.(),
  };
}

it("waits until the person scrolls near it", async () => {
  const scroll = scrolled();
  await show();
  await shows(() => {
    expect(scroll.seen()).toBe(true);
  });
  expect(frame()).toBeNull();
  expect(box()?.style.height).toBe("300px");

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  // The api is asked first, so the frame comes a moment later.
  const answered = (press: () => void) =>
    act(async () => {
      press();
      await vi.advanceTimersByTimeAsync(10);
    });
  await answered(scroll.near);
  await answered(() => undefined);
  expect(frame()).not.toBeNull();
  expect(said()).not.toContain("Loading Order timeline");
  act(() => {
    vi.advanceTimersByTime(300);
  });
  expect(said()).toContain("Loading Order timeline");
  act(() => {
    vi.advanceTimersByTime(SILENT_AFTER_MS);
  });
  expect(said()).toContain("Purchasing isn't answering");
  // It shrinks to that one line.
  expect(box()?.style.height).toBe("auto");
  const first = frame();
  await answered(() => {
    block()?.querySelector<HTMLButtonElement>("[role=alert] button")?.click();
  });
  expect(frame()).not.toBeNull();
  expect(frame()).not.toBe(first);
  // The new frame has said nothing: the old one's silence is not its own.
  expect(box()?.style.height).toBe("300px");
  expect(said()).not.toContain("isn't answering");
  // The focus stayed on the view's box as Try again went.
  expect(document.activeElement).toBe(box());
});

it("says so where the page may not show the app", async () => {
  await show();
  await drawn();
  const blocked = () => {
    act(() => {
      document.dispatchEvent(
        Object.assign(new Event("securitypolicyviolation"), {
          disposition: "enforce",
          effectiveDirective: "frame-src",
          blockedURI: ORIGIN,
        }),
      );
    });
  };
  // The first time the page is read again by itself, once for the app.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  blocked();
  blocked();
  expect(said()).toContain("This page may not show Purchasing");
  expect(block()?.querySelector("[data-mb-live=source]")?.textContent).toBe(
    "Purchasing",
  );
});

it.each([
  [
    "lacked",
    { live_left_out: [{ app: "purchasing", label: "Purchasing" }] },
    "What comes from Purchasing is left out here: you don't have access to it.",
  ],
  [
    "tagged",
    {
      live_left_out: [{ app: "purchasing", label: "Purchasing" }],
      live_tagged: [NAME],
    },
    "A view from Purchasing is left out: what names this page is tagged.",
  ],
])("draws one line and no frame where it is %s", async (_name, live, line) => {
  await show(live);
  await shows(() => {
    expect(said()).toContain(line);
  });
  expect(frame()).toBeNull();
});

it("draws nothing on a page that names no app", async () => {
  await show({});
  await shows(() => {
    expect(block()).not.toBeNull();
    expect(block()?.querySelector("[data-loading]")).toBeNull();
  });
  expect(said()).toBe("");
  expect(frame()).toBeNull();
});

it("is not in a file", async () => {
  await show(LIVE, "?export=pdf");
  await shows(() => {
    expect(said()).toContain("A view from Purchasing is not in this file.");
  });
  expect(frame()).toBeNull();
});

it("draws no frame on our own host", async () => {
  await show({
    live_views: {
      [NAME]: { ...VIEW, origin: `http://${window.location.hostname}:9999` },
    },
  });
  await shows(() => {
    expect(said()).toContain("can't be shown");
  });
  expect(frame()).toBeNull();
});

it("gives the frame no address while the api signs nothing for it", async () => {
  vi.mocked(api.POST).mockImplementation((() =>
    Promise.resolve({
      error: { error: "forbidden", message: "You lack the permission." },
      response: new Response(null, { status: 403 }),
    })) as never);
  const invalidated = vi.spyOn(QueryClient.prototype, "invalidateQueries");
  await show();
  await shows(() => {
    expect(said()).toContain("You lack the permission.");
  });
  expect(frame()).toBeNull();
  // The page's own account of this reader is read again.
  expect(invalidated).toHaveBeenCalledWith({ queryKey: ["pages", "page"] });
});

it("asks the api for 10 seconds, then says so and offers to try again", async () => {
  let signal: AbortSignal | undefined;
  vi.mocked(api.POST).mockImplementation(((
    _: string,
    asked: { signal: AbortSignal },
  ) => {
    signal = asked.signal;
    return new Promise((__, reject) => {
      asked.signal.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    });
  }) as never);
  const scroll = scrolled();
  await show();
  await shows(() => {
    expect(scroll.seen()).toBe(true);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const passes = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  await act(async () => {
    scroll.near();
    await vi.advanceTimersByTimeAsync(0);
  });
  await passes(9_900);
  expect(signal?.aborted).toBe(false);
  expect(said()).not.toContain("isn't answering");
  await passes(200);
  expect(signal?.aborted).toBe(true);
  expect(said()).toContain("Purchasing isn't answering");
  expect(block()?.querySelector("[role=alert] button")?.textContent).toBe(
    "Try again",
  );
  // Without a yes the frame never had the address, which holds the row's key.
  expect(frame()).toBeNull();
});

it("reads the page again when the api refuses the view's own token later", async () => {
  const invalidated = vi.spyOn(QueryClient.prototype, "invalidateQueries");
  await show();
  await drawn();
  const port = greet();
  vi.mocked(api.POST).mockImplementation((() =>
    Promise.resolve({
      error: { error: "forbidden", message: "You lack the permission." },
      response: new Response(null, { status: 403 }),
    })) as never);
  expect(await port.ask("token")).toMatchObject({ ok: false });
  expect(invalidated).toHaveBeenCalledWith({ queryKey: ["pages", "page"] });
});

it("keeps its frame when asking again fails, and drops it when refused", async () => {
  const { client } = await show();
  await drawn();
  const first = frame();
  const answers = (status: number) =>
    vi.mocked(api.POST).mockImplementation((() =>
      Promise.resolve({
        error: { error: "unavailable", message: "Not now." },
        response: new Response(null, { status }),
      })) as never);
  const again = () =>
    change(() => {
      void client.invalidateQueries({ queryKey: ["view-grant"] });
    });
  answers(500);
  await again();
  await change();
  expect(frame()).toBe(first);
  expect(said()).not.toContain("Not now.");
  answers(403);
  await again();
  await shows(() => {
    expect(frame()).toBeNull();
  });
});

it("stands as left out where the api refuses its token for the pause", async () => {
  vi.mocked(api.POST).mockImplementation((() =>
    Promise.resolve({
      error: { error: "apps.paused", message: "Purchasing is paused." },
      response: new Response(null, { status: 409 }),
    })) as never);
  await show();
  await shows(() => {
    expect(said()).toContain(leftOut);
  });
  expect(frame()).toBeNull();
  expect(block()?.querySelector("button")).toBeNull();
  // The page around it stands as it did.
  expect(document.querySelector("#main h1")).not.toBeNull();
});

it("opens another app's entry at its address as it is written", async () => {
  const [mine] = menuWith(true).apps;
  const suppliers = {
    ...mine,
    name: "suppliers",
    label: "Suppliers",
    opens: {
      supplier: { permission: "see_orders", path: "/supplier?sku={key}" },
    },
  };
  const real = api.GET.bind(api) as (...asked: unknown[]) => unknown;
  vi.spyOn(api, "GET").mockImplementation(((path: string, init?: unknown) =>
    path === "/api/v1/shell"
      ? Promise.resolve({
          data: { ...menuWith(true), apps: [mine, suppliers] },
          response: new Response(null, {
            headers: { "x-answered-for": "person:viewer:v1" },
          }),
        })
      : real(path, init)) as never);
  const link = { app: "suppliers", opens: "supplier" };
  const { router } = await show({
    live_views: { [NAME]: { ...VIEW, app_links: [link] } },
  });
  await drawn();
  const port = greet();
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive: true },
  });
  frame()?.focus();
  // The view leaves with the page, so its answer is not waited for.
  port.port.postMessage({
    id: 1,
    call: "open",
    args: { ...link, key: "1.10" },
  });
  await shows(() => {
    expect(router.history.location.href).toBe(
      "/apps/suppliers/supplier?sku=1.10",
    );
  });
});

it("takes its frame away when the menu says at an open that the app is paused", async () => {
  menu({ paused: PAUSED });
  const { router } = await show();
  await drawn();
  const port = greet();
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive: true },
  });
  frame()?.focus();
  await change(() => {
    port.port.postMessage({
      id: 1,
      call: "open",
      args: { key: "-", page: "products/overview" },
    });
  });
  await shows(() => {
    expect(said()).toContain(leftOut);
  });
  expect(frame()).toBeNull();
  expect(router.state.location.pathname).toBe("/pages/sales/overview");
});

const NOTE = "purchasing.order_note";
const frames = () => document.querySelectorAll("iframe.app-frame");
const buttons = () => document.querySelectorAll("[data-block=app] button");

it.each([
  ["has the app open", true, 1, 1],
  ["has no such app", false, 0, 0],
])(
  "closes every view of a stopped app until a menu is read that %s",
  async (_, listed, drawnAfter, offeredAfter) => {
    await openAt("/pages/sales/overview", (client) => {
      client.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        live_views: {
          [NAME]: VIEW,
          [NOTE]: { ...VIEW, view: "order_note", path: "/views/note" },
        },
        sections: [
          { blocks: [{ app: { view: NAME, height: 300 } }] },
          { blocks: [{ app: { view: NOTE, height: 300 } }] },
        ],
      });
      client.setQueryData(shellQuery.queryKey, menuWith(true));
      client.setQueryDefaults(shellQuery.queryKey, {
        enabled: true,
        retry: false,
      });
    });
    await shows(() => {
      expect(frames()).toHaveLength(2);
    });
    const port = greet();
    /** Each read of the menu waits here until it is answered by hand. */
    const unread: ((found?: boolean) => void)[] = [];
    vi.spyOn(api, "GET").mockImplementation(((path: string) =>
      path === "/api/v1/shell"
        ? new Promise((resolve, reject) => {
            unread.push((found) => {
              if (found === undefined) reject(new TypeError("Failed to fetch"));
              else
                resolve({
                  data: menuWith(found),
                  response: new Response(null, {
                    headers: { "x-answered-for": "person:viewer:v1" },
                  }),
                });
            });
          })
        : new Promise(() => undefined)) as never);
    const answer = async (found?: boolean) => {
      await shows(() => {
        expect(unread.length).toBeGreaterThan(0);
      });
      await change(() => {
        for (const each of unread.splice(0)) each(found);
      });
    };
    vi.mocked(api.POST).mockImplementation((() =>
      Promise.resolve({
        error: { error: "apps.paused", message: "Purchasing is paused." },
        response: new Response(null, { status: 409 }),
      })) as never);
    await change(() => {
      port.port.postMessage({ id: 1, call: "token" });
    });
    // The other view heard nothing itself, and the menu has not answered.
    await shows(() => {
      expect(frames()).toHaveLength(0);
    });
    await answer();
    // Two views left out for one reason say it once, with one button.
    await shows(() => {
      expect(buttons()).toHaveLength(1);
    });
    expect(frames()).toHaveLength(0);
    signs();
    await change(() => {
      buttons()[0]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await answer(listed);
    await shows(() => {
      expect(frames()).toHaveLength(drawnAfter);
      expect(buttons()).toHaveLength(offeredAfter);
    });
    // The button went with the line: the focus is on the view it opened.
    if (listed) expect(document.activeElement).toBe(box());
  },
);

it("takes a view away when the menu alone says the app is gone", async () => {
  const { client } = await show();
  await drawn();
  await change(() => {
    client.setQueryData(shellQuery.queryKey, menuWith(false));
  });
  await shows(() => {
    expect(frame()).toBeNull();
  });
  expect(said()).toContain("you can no longer open its app");
  expect(buttons()).toHaveLength(0);
});

it("leaves a view out where the api says at its first question that the app is gone", async () => {
  vi.mocked(api.POST).mockImplementation((() =>
    Promise.resolve({
      error: { error: "app_not_found", message: "There is no such app." },
      response: new Response(null, { status: 404 }),
    })) as never);
  await show();
  await shows(() => {
    expect(said()).toContain("you can no longer open its app");
  });
  expect(frame()).toBeNull();
});

// Last: the press on the page is remembered for a few seconds.
it("opens nothing just after a press on the page around it", async () => {
  await show();
  await drawn();
  const port = greet();
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive: true },
  });
  // The focus is in the view, so the press alone decides.
  frame()?.focus();
  act(() => {
    document.body.dispatchEvent(
      Object.assign(new Event("pointerdown", { bubbles: true }), {
        pointerType: "mouse",
      }),
    );
  });
  expect(
    await port.ask("open", { key: "-", page: "products/overview" }),
  ).toMatchObject({ ok: false, error: { code: "forbidden" } });
});
