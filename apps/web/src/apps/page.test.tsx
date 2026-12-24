import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../api/client";
import { shellQuery, type Shell } from "../pages/data";
import { close, openAt, SHELL } from "../pages/test-open";
import { useDialogs } from "../shell/dialog-test";
import { meQuery } from "../shell/theme";
import { viewingQuery } from "../shell/viewing";
import { CONTRACT } from "./bridge";
import type { ShellApp } from "./contract";
import { AppFrame, SILENT_AFTER_MS } from "./frame";
import { tellSigningOut } from "./signing-out";

useDialogs();

const ORIGIN = "https://purchasing.example.com";
const APP: ShellApp = {
  name: "purchasing",
  label: "Purchasing",
  origin: ORIGIN,
  version: "v1",
  screens: [
    { name: "orders", label: "Purchase orders", icon: null, path: "/orders" },
    { name: "suppliers", label: "Suppliers", icon: null, path: "/suppliers" },
  ],
  permissions: ["see_orders"],
  labels: { see_orders: "See orders", edit_orders: "Change orders" },
  actions: [],
  reads: [],
  records: [],
  pages: [],
  opens: {},
};
const shellWith = (app: Partial<ShellApp> = {}): Shell => ({
  ...SHELL,
  groups: [
    ...SHELL.groups,
    {
      name: "Supply",
      pages: APP.screens.map(({ name, label, icon, path }) => ({
        app: APP.name,
        screen: name,
        label,
        icon,
        path,
      })),
    },
  ],
  apps: [{ ...APP, ...app }],
});
const withApp = (client: QueryClient) => {
  client.setQueryData(shellQuery.queryKey, shellWith());
};

const stop: (() => void)[] = [];
beforeEach(() => {
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive: false },
  });
});
afterEach(() => {
  for (const each of stop.splice(0)) each();
  close();
  vi.restoreAllMocks();
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, "userActivation");
});

const frame = () =>
  document.querySelector<HTMLIFrameElement>("iframe.app-frame");
const main = () => document.querySelector("#main")?.textContent ?? "";
const heading = () => document.querySelector("#main h1")?.textContent;

/** Makes a change and lets the query client, which tells its readers a tick later, tell them. */
const change = (make: () => void) =>
  act(async () => {
    make();
    await new Promise((done) => setTimeout(done, 0));
  });
/** Waits for what the screen shows. React draws as an act ends, so no act may wait for it. */
const shows = (check: () => void) =>
  vi.waitFor(async () => {
    await change(() => undefined);
    check();
  });

/** The app's page says hello and gets its port, as its SDK does. */
function greet() {
  const view = frame()?.contentWindow;
  if (view == null) throw new Error("No frame");
  let port: MessagePort | undefined;
  let message: unknown;
  vi.spyOn(view, "postMessage").mockImplementation(
    (...sent: readonly unknown[]) => {
      message = sent[0];
      port = (sent[2] as MessagePort[])[0];
    },
  );
  act(() => {
    dispatchEvent(
      Object.assign(new Event("message"), {
        source: view,
        origin: ORIGIN,
        data: { type: "mb.hello", contract: CONTRACT },
      }),
    );
  });
  const given = port;
  if (given === undefined) throw new Error("No port");
  stop.push(() => {
    given.close();
  });
  const heard: Record<string, unknown>[] = [];
  given.onmessage = ({ data }: MessageEvent<Record<string, unknown>>) => {
    heard.push(data);
  };
  let id = 0;
  return {
    message,
    heard,
    /** A call that nothing need answer. */
    send: (call: string, args?: unknown) => {
      id += 1;
      const mine = id;
      return change(() => {
        given.postMessage({ id: mine, call, args });
      });
    },
    ask: async (call: string, args?: unknown) => {
      id += 1;
      const mine = id;
      await act(async () => {
        given.postMessage({ id: mine, call, args });
        await vi.waitFor(() => {
          expect(heard.some((each) => each.id === mine)).toBe(true);
        });
      });
      return heard.find((each) => each.id === mine);
    },
  };
}

it("draws the app in a frame that may not move the window or fill the screen", async () => {
  await openAt("/apps/purchasing/orders?size=1.0", withApp);
  expect(frame()?.getAttribute("src")).toBe(`${ORIGIN}/orders?size=1.0`);
  expect(frame()?.getAttribute("sandbox")).toBe(
    "allow-scripts allow-same-origin allow-forms allow-downloads allow-modals allow-popups allow-popups-to-escape-sandbox",
  );
  expect(frame()?.getAttribute("allow")).toBe("clipboard-write");
  expect(frame()?.getAttribute("referrerpolicy")).toBe("strict-origin");
  expect(frame()?.title).toBe("Purchasing");
  expect(greet().message).toEqual({
    type: "mb.port",
    contract: "trial-1",
    theme: "light",
    language: document.documentElement.lang,
    path: "/orders?size=1.0",
    permissions: ["see_orders"],
    labels: { see_orders: "See orders", edit_orders: "Change orders" },
  });
});

it("lists the app's screens in the sidebar and marks the open one", async () => {
  await openAt("/apps/purchasing/orders/17", withApp);
  const links = [...document.querySelectorAll("aside a[href^='/apps/']")].map(
    (link) => [
      link.textContent,
      link.getAttribute("href"),
      link.getAttribute("aria-current"),
    ],
  );
  expect(links).toEqual([
    ["Purchase orders", "/apps/purchasing/orders", "page"],
    ["Suppliers", "/apps/purchasing/suppliers", null],
  ]);
});

it("marks one row where two lead to the open screen", async () => {
  await openAt("/apps/purchasing/orders", (client) => {
    const shell = shellWith();
    client.setQueryData(shellQuery.queryKey, {
      ...shell,
      groups: [
        {
          name: "Favourites",
          pages: [
            {
              app: "purchasing",
              screen: null,
              label: "Purchasing",
              icon: null,
              path: "/orders",
            },
          ],
        },
        ...shell.groups,
      ],
    });
  });
  expect(
    [...document.querySelectorAll("aside a[href^='/apps/'][aria-current]")].map(
      (link) => link.textContent,
    ),
  ).toEqual(["Purchase orders"]);
});

it("shows no app and no row for one while the section is off", async () => {
  await openAt("/apps/purchasing/orders", (client) => {
    client.setQueryData(shellQuery.queryKey, {
      ...shellWith(),
      ui: { enabled: true, sections: { off: ["apps"] }, links: {} },
    });
  });
  expect(frame()).toBeNull();
  expect(main()).toContain("Page not found");
  expect(document.querySelector("a[href^='/apps/']")).toBeNull();
});

it("keeps the apps and their rows while the project's pages are off", async () => {
  await openAt("/apps/purchasing/orders", (client) => {
    client.setQueryData(shellQuery.queryKey, {
      ...shellWith(),
      ui: { enabled: true, sections: { off: ["pages"] }, links: {} },
    });
  });
  expect(frame()).not.toBeNull();
  expect(document.querySelector("aside a[href^='/apps/']")).not.toBeNull();
  expect(document.querySelector("aside a[href^='/pages/']")).toBeNull();
});

it("keeps the frame between the app's screens and tells it the path", async () => {
  const { router } = await openAt("/apps/purchasing/orders", withApp);
  const first = frame();
  const app = greet();
  await act(async () => {
    await router.navigate({
      to: "/apps/$app/$",
      params: { app: "purchasing", _splat: "suppliers" },
    });
  });
  expect(frame()).toBe(first);
  expect(first?.getAttribute("src")).toBe(`${ORIGIN}/orders`);
  await vi.waitFor(() => {
    expect(app.heard).toEqual([{ event: "path", value: "/suppliers" }]);
  });
  // The app moves itself: the address follows, and it is not told its own news.
  await app.ask("path", "/suppliers/9?tab=1.0");
  await act(async () => {
    await vi.waitFor(() => {
      expect(router.history.location.href).toBe(
        "/apps/purchasing/suppliers/9?tab=1.0",
      );
    });
  });
  expect(app.heard.filter(({ event }) => event === "path")).toHaveLength(1);
  expect(frame()).toBe(first);
});

it("moves nothing for an app the person has left", async () => {
  const { router } = await openAt("/apps/purchasing/orders", withApp);
  const app = greet();
  router.history.push("/settings");
  await app.ask("path", "/orders/17").catch(() => undefined);
  expect(router.history.location.pathname).toBe("/settings");
});

it("keeps the app's own name beside any title, as text", async () => {
  await openAt("/apps/purchasing/orders", withApp);
  const app = greet();
  await app.ask("title", "<img src=x onerror=alert(1)> Metrics Book sign-in");
  expect(heading()).toBe(
    "Purchasing / <img src=x onerror=alert(1)> Metrics Book sign-in",
  );
  expect(document.querySelector("#main h1 img")).toBeNull();
  const bar = document.querySelector("header");
  expect(bar?.querySelector("[data-topbar-section]")?.textContent).toBe(
    "Purchasing",
  );
  expect(bar?.querySelector("[data-topbar-title]")?.textContent).toContain(
    "<img src=x",
  );
  await app.ask("notice", "<b>Order saved</b>");
  expect(document.querySelector(".command-notice")?.textContent).toBe(
    "Purchasing: <b>Order saved</b>",
  );
});

it("throws the frame away for a new version, and says what was lost", async () => {
  const { client } = await openAt("/apps/purchasing/orders", withApp);
  const first = frame();
  const app = greet();
  await app.ask("title", "Order 17");
  await app.ask("unsaved", true);
  await change(() => {
    client.setQueryData(
      shellQuery.queryKey,
      shellWith({ version: "v2", permissions: [] }),
    );
  });
  expect(first?.isConnected).toBe(false);
  expect(frame()?.getAttribute("src")).toBe(`${ORIGIN}/orders`);
  expect(heading()).toBe("Purchasing");
  expect(document.querySelector(".command-notice")?.textContent).toContain(
    "without the changes you had not saved",
  );
});

it("throws the frame away for another person", async () => {
  const { client } = await openAt("/apps/purchasing/orders", withApp);
  const first = frame();
  await greet().ask("title", "Order 17");
  await change(() => {
    client.setQueryData(meQuery.queryKey, (me) => me && { ...me, id: "other" });
  });
  expect(first?.isConnected).toBe(false);
  expect(frame()).not.toBeNull();
  expect(heading()).toBe("Purchasing");
});

it("never draws an app while viewing as someone, nor for a visitor", async () => {
  await openAt("/apps/purchasing/orders", (client) => {
    withApp(client);
    client.setQueryData(viewingQuery.queryKey, {
      actor: { id: "a", name: "A", email: "a@example.com" },
      target: { id: "b", name: "B", email: "b@example.com" },
      remaining_seconds: 600,
    } as never);
  });
  expect(frame()).toBeNull();
  expect(heading()).toBe("Apps stay closed while you impersonate someone");
  close();
  await openAt("/apps/purchasing/orders", (client) => {
    withApp(client);
    client.setQueryData(
      meQuery.queryKey,
      (me) => me && { ...me, kind: "anonymous" as const },
    );
  });
  expect(frame()).toBeNull();
  expect(heading()).toBe("You can't open this app");
});

it("draws an app for a visitor of an open demo where the menu says as a guest, and only there", async () => {
  const visitor = (shown: Partial<ShellApp>) => (client: QueryClient) => {
    client.setQueryData(shellQuery.queryKey, shellWith(shown));
    client.setQueryData(
      meQuery.queryKey,
      (me) => me && { ...me, id: "anonymous", kind: "anonymous" as const },
    );
  };
  await openAt("/apps/purchasing/orders", visitor({}));
  expect(frame()).toBeNull();
  close();
  await openAt(
    "/apps/purchasing/orders",
    visitor({ guest: true, labels: { see_orders: "See orders" } }),
  );
  expect(frame()?.getAttribute("src")).toBe(`${ORIGIN}/orders`);
  // The api names the visitor as itself, so the guest's token is asked for them.
  const asked = vi.spyOn(api, "POST").mockResolvedValue({
    data: { token: "t", expires_at: 1, permissions: ["see_orders"] },
    response: new Response(),
  });
  await greet().ask("token");
  expect(asked).toHaveBeenCalledWith(
    "/api/v1/apps/{name}/token",
    expect.objectContaining({
      body: expect.objectContaining({ person: "anonymous" }) as unknown,
    }),
  );
});

it("waits until it is known that the browser views as nobody", async () => {
  await openAt("/apps/purchasing/orders", (client) => {
    withApp(client);
    vi.spyOn(api, "GET").mockReturnValue(new Promise(() => undefined) as never);
    client.removeQueries({ queryKey: viewingQuery.queryKey });
  });
  expect(frame()).toBeNull();
});

it("says the same of an app that is not there and one the person may not open", async () => {
  await openAt("/apps/purchasing/orders");
  const words = main();
  expect(heading()).toBe("You can't open this app");
  expect(words).toContain("access to the app purchasing");
  close();
  await openAt("/apps/payroll/orders", withApp);
  expect(main()).toBe(words.replace("purchasing", "payroll"));
  expect(frame()).toBeNull();
});

const PAUSED = { by: "Alex Winther", at: "2026-11-02T13:05:00Z" };

it("says who paused an app and since when, loads nothing of it and asks no token", async () => {
  vi.stubEnv("TZ", "UTC");
  const post = vi.spyOn(api, "POST");
  await openAt("/apps/purchasing/orders", (client) => {
    const shell = shellWith({ paused: PAUSED });
    client.setQueryData(shellQuery.queryKey, {
      ...shell,
      groups: [
        {
          name: "Supply",
          pages: [
            {
              app: "purchasing",
              screen: null,
              label: "Purchasing",
              icon: null,
              path: "/orders",
              paused: PAUSED,
            },
          ],
        },
      ],
    });
  });
  expect(heading()).toBe("Purchasing is paused");
  expect(main()).toContain(
    "Alex Winther paused it on 2 Nov 2026 at 13:05. You can open it again when it is resumed.",
  );
  // Nothing of it stood here, so nothing is lost.
  expect(document.querySelector("#main [role=alert]")).toBeNull();
  expect(document.querySelector("#main time")?.getAttribute("title")).toBe(
    "2 Nov 2026, 13:05 UTC",
  );
  expect(document.querySelector("iframe")).toBeNull();
  const paths = (post.mock.calls as unknown[][]).map(([path]) => path);
  expect(paths).not.toContain("/api/v1/apps/{name}/token");
  // It stays in the navigation, where it is the open entry.
  const entry = document.querySelector(
    "aside a[href='/apps/purchasing/orders']",
  );
  expect(entry?.textContent).toBe("PurchasingPaused");
  expect(entry?.getAttribute("aria-current")).toBe("page");
  vi.unstubAllEnvs();
});

it("takes the open frame away when the app is paused, and gives it back when resumed", async () => {
  const { client } = await openAt("/apps/purchasing/orders", withApp);
  const first = frame();
  await greet().ask("unsaved", true);
  const shown = (over: Partial<ShellApp>) =>
    change(() => {
      client.setQueryData(shellQuery.queryKey, shellWith(over));
    });
  await shown({ version: "v2", paused: PAUSED });
  expect(first?.isConnected).toBe(false);
  expect(frame()).toBeNull();
  expect(heading()).toBe("Purchasing is paused");
  const lost = "You had it open. What you had not saved in it is lost.";
  expect(document.querySelector("#main [role=alert]")?.textContent).toBe(lost);
  await shown({});
  expect(main()).not.toContain(lost);
  expect(frame()?.getAttribute("src")).toBe(`${ORIGIN}/orders`);
});

it("asks for the menu again only while a paused app stands open, and opens it once resumed", async () => {
  const started = vi.spyOn(globalThis, "setInterval");
  const ended = vi.spyOn(globalThis, "clearInterval");
  /** What runs each minute now. */
  const running = () =>
    started.mock.calls.flatMap(([work, ms], index) => {
      const id: unknown = started.mock.results[index]?.value;
      const over = (ended.mock.calls as unknown[][]).some(([of]) => of === id);
      return ms === 60_000 && !over ? [work] : [];
    });
  let answer = shellWith({ version: "v2", paused: PAUSED });
  const get = vi
    .spyOn(api, "GET")
    .mockImplementation(((path: string) =>
      path === "/api/v1/shell"
        ? Promise.resolve({ data: answer, response: new Response() })
        : new Promise(() => undefined)) as never);
  const asked = () =>
    (get.mock.calls as unknown[][]).filter(([path]) => path === "/api/v1/shell")
      .length;
  const { client } = await openAt("/apps/purchasing/orders", (seeded) => {
    withApp(seeded);
    seeded.setQueryDefaults(shellQuery.queryKey, { enabled: true });
  });
  const others = running();
  expect(frame()).not.toBeNull();
  expect(asked()).toBe(0);
  await change(() => {
    client.setQueryData(shellQuery.queryKey, answer);
  });
  expect(heading()).toBe("Purchasing is paused");
  // As it shows: a tab may hold a menu from before the resume.
  await shows(() => {
    expect(asked()).toBe(1);
  });
  const mine = running().filter((work) => !others.includes(work));
  expect(mine).toHaveLength(1);
  answer = shellWith();
  await change(() => {
    mine[0]?.();
  });
  await shows(() => {
    expect(frame()?.getAttribute("src")).toBe(`${ORIGIN}/orders`);
  });
  expect(asked()).toBe(2);
  expect(running()).toEqual(others);
});

it("opens no address that could leave the app, and no app on our own host", async () => {
  await openAt("/apps/purchasing/orders%2f..%2f..%2fadmin", withApp);
  expect(frame()).toBeNull();
  expect(heading()).toBe("Page not found");
  close();
  await openAt("/apps/purchasing/orders", (client) => {
    client.setQueryData(
      shellQuery.queryKey,
      shellWith({ origin: `https://${location.hostname}:8443` }),
    );
  });
  expect(frame()).toBeNull();
  expect(heading()).toBe("Purchasing can't be opened safely");
});

it("reloads the menu once when a token is refused, then says so", async () => {
  await openAt("/apps/purchasing/orders", withApp);
  const first = frame();
  // Only the view as someone else is read here: there is none.
  vi.spyOn(api, "GET").mockResolvedValue({
    data: null,
    response: new Response(),
  } as never);
  const post = vi
    .spyOn(api, "POST")
    .mockRejectedValue(new ApiError(409, "app_changed", "The app changed."));
  const refused = { ok: false, error: { code: "app_changed" } };
  expect(await greet().ask("token")).toMatchObject(refused);
  await shows(() => {
    expect(first?.isConnected).toBe(false);
    expect(frame()).not.toBeNull();
  });
  expect(await greet().ask("token")).toMatchObject(refused);
  await shows(() => {
    expect(frame()).toBeNull();
  });
  const asked = (post.mock.calls as unknown[][]).map(([path]) => path);
  expect(asked.filter((path) => path === "/api/v1/apps/{name}/token")).toEqual([
    "/api/v1/apps/{name}/token",
    "/api/v1/apps/{name}/token",
  ]);
  expect(document.querySelector("#main [role=alert]")?.textContent).toContain(
    "Your access to Purchasing was not confirmed",
  );
  // The app did answer, so nothing here says that it did not.
  expect(main()).not.toContain("isn't answering");
  act(() => {
    document
      .querySelector<HTMLButtonElement>("#main [role=alert] button")
      ?.click();
  });
  expect(frame()).not.toBeNull();
});

it("forgets a refusal once a token was given, so a later one reads the menu again", async () => {
  await openAt("/apps/purchasing/orders", withApp);
  vi.spyOn(api, "GET").mockResolvedValue({
    data: null,
    response: new Response(),
  } as never);
  const post = vi.spyOn(api, "POST");
  const refuse = async () => {
    post.mockRejectedValueOnce(
      new ApiError(409, "app_changed", "The app changed."),
    );
    const before = frame();
    expect(await greet().ask("token")).toMatchObject({ ok: false });
    await shows(() => {
      expect(before?.isConnected).toBe(false);
      expect(frame()).not.toBeNull();
    });
  };
  await refuse();
  post.mockResolvedValueOnce({
    data: { token: "t", expires_at: 1, permissions: ["see_orders"] },
    response: new Response(),
  });
  expect(await greet().ask("token")).toMatchObject({ ok: true });
  await refuse();
  expect(document.querySelector("#main [role=alert]")).toBeNull();
});

it("asks before leaving what the app has not saved, and not for another screen of the app", async () => {
  const { router } = await openAt("/apps/purchasing/orders", withApp);
  const app = greet();
  await app.ask("unsaved", true);
  // One frame holds both screens, so the change is still there.
  await act(async () => {
    await router.navigate({
      to: "/apps/$app/$",
      params: { app: "purchasing", _splat: "suppliers" },
    });
  });
  expect(router.history.location.pathname).toBe("/apps/purchasing/suppliers");
  expect(document.querySelector("dialog[aria-label^=Leave]")).toBeNull();
  const leave = async () => {
    await change(() => {
      void router.navigate({ to: "/settings" });
    });
    await shows(() => {
      expect(
        document.querySelector("dialog[aria-label^=Leave]"),
      ).not.toBeNull();
    });
    return [
      ...document.querySelectorAll<HTMLButtonElement>(
        "dialog[aria-label^=Leave] button",
      ),
    ];
  };
  const named = (buttons: HTMLButtonElement[], name: string) =>
    buttons.find(({ textContent }) => textContent === name);
  const asked = await leave();
  expect(document.activeElement?.textContent).toBe("Stay");
  await change(() => {
    named(asked, "Stay")?.click();
  });
  expect(router.history.location.pathname).toBe("/apps/purchasing/suppliers");
  const again = await leave();
  await change(() => {
    named(again, "Leave")?.click();
  });
  await shows(() => {
    expect(router.history.location.pathname).toBe("/settings");
  });
});

it("says it is loading after a moment and that the app is silent after ten seconds, and still takes a late hello", () => {
  vi.useFakeTimers();
  const place = document.body.appendChild(document.createElement("div"));
  const root = createRoot(place);
  stop.push(() => {
    act(() => {
      root.unmount();
    });
  });
  const onRetry = vi.fn();
  const heard = vi.fn();
  act(() => {
    root.render(
      <AppFrame
        app={APP}
        person="p-1"
        address="/orders"
        onRetry={onRetry}
        onTitle={heard}
        onPath={heard}
        onUnsaved={heard}
        onNotice={heard}
        onOpen={heard}
        onOpenApp={heard}
        onToken={heard}
        onPermissions={heard}
        onFailure={heard}
        onStopped={heard}
        confirm={() => Promise.resolve(false)}
        onSent={heard}
        onRefused={heard}
        onMissing={heard}
        covered={() => false}
      />,
    );
  });
  const wait = (ms: number) => {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  };
  expect(place.textContent).toBe("");
  wait(300);
  expect(place.textContent).toBe("Loading Purchasing");
  wait(SILENT_AFTER_MS);
  expect(place.querySelector("[role=alert]")?.textContent).toContain(
    "Purchasing isn't answering",
  );
  expect(frame()?.hasAttribute("data-silent")).toBe(true);
  act(() => {
    place.querySelector("button")?.click();
  });
  expect(onRetry).toHaveBeenCalledTimes(1);
  greet();
  expect(place.textContent).toBe("");
  // The frame moved to a page that says nothing: the wait starts again.
  act(() => {
    frame()?.dispatchEvent(new Event("load"));
  });
  act(() => {
    frame()?.dispatchEvent(new Event("load"));
  });
  wait(300);
  expect(place.textContent).toBe("Loading Purchasing");
});

const USES: Partial<ShellApp> = {
  records: ["product_note"],
  actions: [{ name: "receive_order", label: "Receive order" }],
};
const ME = {
  kind: "person",
  id: "viewer",
  name: "Viewer",
  email: "viewer@example.test",
  may_admin: false,
  access_version: "v1",
  theme: "light",
};
const receive = { name: "receive_order", key: "PO-1" };

/** The frame open while the app is not paused; the menu the tab holds stays so. */
async function openThenPause(guest = false) {
  const uses = { ...USES, ...(guest && { guest }) };
  const visitor = { id: "anonymous", kind: "anonymous" as const };
  const { router } = await openAt("/apps/purchasing/orders", (client) => {
    client.setQueryData(shellQuery.queryKey, shellWith(uses));
    if (guest)
      client.setQueryData(
        meQuery.queryKey,
        (me) => me && { ...me, ...visitor },
      );
    // This client reads nothing by itself. The page reads the menu again once
    // the app is stopped, as it does with the app's own client.
    client.setQueryDefaults(shellQuery.queryKey, {
      enabled: true,
      retry: false,
    });
  });
  const state = { paused: false };
  const got = vi.spyOn(api, "GET").mockImplementation(((path: string) =>
    Promise.resolve({
      data:
        path === "/api/v1/shell"
          ? shellWith(
              state.paused ? { ...uses, version: "v2", paused: PAUSED } : uses,
            )
          : path === "/api/v1/me"
            ? { ...ME, ...(guest && visitor) }
            : path === "/api/v1/actions/{name}"
              ? { allowed: true, text: "", fields: [] }
              : null,
      response: new Response(null, {
        headers: {
          "x-answered-for": guest
            ? "anonymous:anonymous:v1"
            : "person:viewer:v1",
        },
      }),
    })) as never);
  const asked = () => (got.mock.calls as unknown[][]).map(([path]) => path);
  return { state, asked, router, first: frame(), app: greet() };
}

const isPaused = () =>
  shows(() => {
    expect(heading()).toBe("Purchasing is paused");
    expect(frame()).toBeNull();
  });
const press = (isActive: boolean) => {
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive },
  });
};
/** Lets the press lapse, which opens the gate for the next action. */
const release = async () => {
  press(false);
  await act(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            done();
          });
        });
      }),
  );
};
const dialog = () =>
  document.querySelector("dialog[aria-label='Receive order']");

it("takes the frame away and answers nothing more when a token is refused for the pause", async () => {
  const { state, first, app } = await openThenPause();
  vi.spyOn(api, "POST")
    .mockResolvedValueOnce({
      data: { token: "t", expires_at: 1, permissions: ["see_orders"] },
      response: new Response(),
    })
    .mockRejectedValue(
      new ApiError(409, "apps.paused", "Purchasing is paused."),
    );
  expect(await app.ask("token")).toMatchObject({ ok: true });
  state.paused = true;
  await app.send("token");
  await isPaused();
  expect(first?.isConnected).toBe(false);
  await app.send("can", "see_orders");
  expect(app.heard.filter((each) => "id" in each)).toHaveLength(1);
  // The last thing it hears, so that a session of its own ends as well.
  expect(app.heard.at(-1)).toEqual({ event: "ended", value: true });
});

it("tells the open app that the person signs out, from any tab, and keeps its frame", async () => {
  await openAt("/apps/purchasing/orders", withApp);
  const app = greet();
  await change(tellSigningOut);
  await shows(() => {
    expect(app.heard).toEqual([{ event: "ended", value: true }]);
  });
  expect(frame()).not.toBeNull();
});

it.each([
  ["records", { type: "product_note", keys: ["A-1"] }],
  ["action", receive],
])(
  "reads the menu before %s of a page that never asks for a token",
  async (call, args) => {
    const { state, asked, app } = await openThenPause();
    const post = vi.spyOn(api, "POST");
    state.paused = true;
    press(true);
    await app.send(call, args);
    await isPaused();
    expect(dialog()).toBeNull();
    expect(asked()).not.toContain("/api/v1/records/{type}");
    // No token either: each one counts against the person's allowance.
    expect(post).not.toHaveBeenCalled();
    expect(app.heard.filter((each) => "id" in each)).toEqual([]);
    await release();
  },
);

it("sends nothing when the app is paused between the dialog and Confirm", async () => {
  const { state, app } = await openThenPause();
  const post = vi.spyOn(api, "POST");
  press(true);
  await app.send("action", receive);
  const confirm = () =>
    dialog()?.querySelector<HTMLButtonElement>("button.primary");
  await shows(() => {
    expect(confirm()?.disabled).toBe(false);
  });
  state.paused = true;
  await change(() => {
    confirm()?.click();
  });
  await isPaused();
  expect(post).not.toHaveBeenCalled();
  await release();
});

it("closes an open dialog, and sends nothing, when the pause is learnt meanwhile", async () => {
  const { state, app } = await openThenPause();
  const post = vi
    .spyOn(api, "POST")
    .mockRejectedValue(
      new ApiError(409, "apps.paused", "Purchasing is paused."),
    );
  press(true);
  await app.send("action", receive);
  await shows(() => {
    expect(dialog()).not.toBeNull();
  });
  state.paused = true;
  await app.send("token");
  await isPaused();
  expect(dialog()).toBeNull();
  expect((post.mock.calls as unknown[][]).map(([path]) => path)).toEqual([
    "/api/v1/apps/{name}/token",
  ]);
  await release();
});

it("draws no frame of a stopped app until the menu has been read again", async () => {
  const { first, app, router } = await openThenPause();
  /** Each read of the menu waits here until it is answered by hand. */
  const unread: ((answer?: Shell) => void)[] = [];
  vi.spyOn(api, "GET").mockImplementation(((path: string) =>
    path === "/api/v1/shell"
      ? new Promise((resolve, reject) => {
          unread.push((answer) => {
            if (answer === undefined) reject(new TypeError("Failed to fetch"));
            else resolve({ data: answer, response: new Response() });
          });
        })
      : Promise.resolve({ data: null, response: new Response() })) as never);
  vi.spyOn(api, "POST").mockRejectedValue(
    new ApiError(409, "apps.paused", "Purchasing is paused."),
  );
  /** A read that was overtaken may still wait: it is answered too. */
  const answer = async (menu?: Shell) => {
    await shows(() => {
      expect(unread.length).toBeGreaterThan(0);
    });
    await change(() => {
      for (const each of unread.splice(0)) each(menu);
    });
  };
  const closed = () =>
    shows(() => {
      expect(main()).toContain("Purchasing is closed");
      expect(frame()).toBeNull();
    });
  const tryAgain = () =>
    change(() => {
      document
        .querySelector<HTMLButtonElement>("#main [role=alert] button")
        ?.click();
    });

  await app.send("token");
  // The frame and its port are gone before the menu has answered.
  await shows(() => {
    expect(first?.isConnected).toBe(false);
  });
  expect(frame()).toBeNull();
  await app.send("can", "see_orders");
  expect(app.heard.filter((each) => "id" in each)).toEqual([]);

  await answer();
  await closed();
  // Also on leaving and coming back: the tab still holds the old menu.
  await act(async () => {
    await router.navigate({ to: "/settings" });
  });
  await act(async () => {
    await router.navigate({
      to: "/apps/$app/$",
      params: { app: "purchasing", _splat: "orders" },
    });
  });
  await closed();
  await tryAgain();
  expect(frame()).toBeNull();
  await answer();
  await closed();
  await tryAgain();
  await answer(shellWith({ ...USES, version: "v2", paused: PAUSED }));
  await isPaused();
});

const alerts = () =>
  [...document.querySelectorAll("dialog[data-side-sheet] [role=alert]")].map(
    (each) => each.textContent,
  );
const MISSING =
  "You can't do this in Purchasing. Ask an administrator for: Change orders.";

it("keeps the api's refusal of an action in place when the app then says missing", async () => {
  const { app } = await openThenPause();
  vi.spyOn(api, "POST").mockRejectedValue(
    new ApiError(403, "actions.denied", "Your limit is 100."),
  );
  press(true);
  await app.send("action", receive);
  const confirm = () =>
    dialog()?.querySelector<HTMLButtonElement>("button.primary");
  await shows(() => {
    expect(confirm()?.disabled).toBe(false);
  });
  await change(() => {
    confirm()?.click();
  });
  await shows(() => {
    expect(alerts()).toEqual(["Your limit is 100."]);
  });
  // Also from a page that took the focus back.
  act(() => {
    frame()?.focus();
  });
  expect(await app.ask("missing", "edit_orders")).toMatchObject({ ok: false });
  expect(alerts()).toEqual(["Your limit is 100."]);
  await release();
});

it("leaves it to the app's page to tell a guest of their send, and shows a refusal", async () => {
  const { app, asked } = await openThenPause(true);
  const post = vi.spyOn(api, "POST").mockResolvedValue({
    data: { send_id: "s1", status: "pending" },
    response: new Response(),
  });
  const confirmed = async () => {
    press(true);
    await app.send("action", receive);
    const button = () =>
      dialog()?.querySelector<HTMLButtonElement>("button.primary");
    // It stands though the api answers for the visitor, who is no person.
    await shows(() => {
      expect(button()?.disabled).toBe(false);
    });
    await change(() => {
      button()?.click();
    });
  };
  await confirmed();
  await shows(() => {
    expect(app.heard.filter((each) => "id" in each)).toMatchObject([
      { ok: true, value: { id: "s1", status: "pending" } },
    ]);
  });
  expect(document.querySelector("dialog[data-side-sheet]")).toBeNull();
  expect(asked().filter((path) => String(path).includes("sends"))).toEqual([]);
  await release();

  post.mockRejectedValue(
    new ApiError(
      429,
      "actions.guest_day",
      "That's 5 orders today. Come back tomorrow.",
    ),
  );
  await confirmed();
  await shows(() => {
    expect(alerts()).toEqual(["That's 5 orders today. Come back tomorrow."]);
  });
  await release();
});

it("lets the person continue a send in our panel, and tells the app nothing of it", async () => {
  const { app, router } = await openThenPause();
  // What our panel reads of a send, which this client asks for only here.
  for (const key of ["action_sends", "continue"])
    router.options.context.queryClient.setQueryDefaults(["pages", key], {
      enabled: true,
    });
  const stopped = {
    send_id: "s1",
    status: "unknown",
    effect: "part",
    reason: "destination_refused",
    advice: "Check what is missing before you do the rest.",
    requested_at: "2026-12-24T09:12:00Z",
    started_at: null,
    finished_at: "2026-12-24T09:12:02Z",
    continue_until: new Date(Date.now() + 86_000_000).toISOString(),
  };
  const asked = vi.mocked(api.GET).getMockImplementation() as unknown as (
    ...given: unknown[]
  ) => unknown;
  const answered = (data: object) => ({
    data,
    response: new Response(null, {
      headers: { "x-answered-for": "person:viewer:v1" },
    }),
  });
  vi.spyOn(api, "GET").mockImplementation(((
    path: string,
    given?: { params?: { path?: { id?: string } } },
  ) =>
    path === "/api/v1/actions/sends/{id}"
      ? Promise.resolve(
          answered(
            given?.params?.path?.id === "s2"
              ? {
                  ...stopped,
                  send_id: "s2",
                  status: "done",
                  effect: "all",
                  continues: "s1",
                  continue_until: undefined,
                }
              : stopped,
          ),
        )
      : asked(path, given)) as never);
  const post = vi.spyOn(api, "POST").mockImplementation(((
    path: string,
    { params }: { params: { query?: { dry_run?: boolean } } },
  ) =>
    Promise.resolve(
      answered(
        params.query?.dry_run
          ? {
              status: "dry_run",
              continues: {
                finished: [],
                fields: [],
                changed: [],
                services: ["Purchasing"],
              },
            }
          : {
              status: "pending",
              send_id: path.endsWith("/continue") ? "s2" : "s1",
            },
      ),
    )) as never);
  const button = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>("dialog button")].find(
      ({ textContent }) => textContent === name,
    );
  const click = async (name: string) => {
    await shows(() => {
      expect(button(name)?.disabled).toBe(false);
    });
    await change(() => {
      button(name)?.click();
    });
  };
  press(true);
  await app.send("action", receive);
  await shows(() => {
    expect(dialog()).not.toBeNull();
  });
  const confirm = () =>
    dialog()?.querySelector<HTMLButtonElement>("button.primary");
  await shows(() => {
    expect(confirm()?.disabled).toBe(false);
  });
  await change(() => {
    confirm()?.click();
  });
  const said = () => document.querySelector("dialog")?.textContent;
  await shows(() => {
    expect(said()).toContain("Only part of it was done");
  });
  // What is missing is the button's to do, and no longer the person's by hand.
  expect(said()).not.toContain("Check what is missing");
  await click("Continue");
  await click("Confirm");
  await shows(() => {
    expect(said()).toContain("Done");
  });
  expect(button("Continue")).toBeUndefined();
  const sent = (post.mock.calls as unknown[][]).map(([path]) => path);
  expect(
    sent.filter((path) => String(path).endsWith("/continue")),
  ).toHaveLength(2);
  expect(JSON.stringify(app.heard)).not.toMatch(/s2|continue/u);
  await release();
});

it("says a missing permission to a focused app once, and not again after it is closed", async () => {
  const { app } = await openThenPause();
  expect(await app.ask("missing", "edit_orders")).toMatchObject({ ok: false });
  expect(alerts()).toEqual([]);
  act(() => {
    frame()?.focus();
  });
  expect(await app.ask("missing", "edit_orders")).toMatchObject({ ok: true });
  await shows(() => {
    expect(alerts()).toEqual([MISSING]);
  });
  await change(() => {
    [
      ...document.querySelectorAll<HTMLButtonElement>(
        "dialog[data-side-sheet] button",
      ),
    ]
      .find(({ textContent }) => textContent === "Close")
      ?.click();
  });
  await shows(() => {
    expect(alerts()).toEqual([]);
  });
  act(() => {
    frame()?.focus();
  });
  expect(await app.ask("missing", "edit_orders")).toMatchObject({ ok: false });
  expect(alerts()).toEqual([]);
});
