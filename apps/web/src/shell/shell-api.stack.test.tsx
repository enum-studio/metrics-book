// @vitest-environment node
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import "./test-dom";
import { startTestApi } from "./test-api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { api, read } from "../api/client";
import { routeTree } from "../router";
import { applyBrand, brandQuery, parseBrand } from "./brand";
import { DEFAULT_LOOK } from "./brand-look.fixture";
import { meQuery, startTheme } from "./theme";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
vi.stubGlobal("matchMedia", () => ({
  matches: false,
  addEventListener: () => undefined,
}));
const BASE = "http://localhost:3000";
// The shell's account link: the person's address, opening their settings.
const account = (email: string) =>
  `a[href="/settings"][title="Settings for ${email}"]`;
let server: Awaited<ReturnType<typeof startTestApi>>;
let origin: string;
let cookie: string;
let root: Root | undefined;
const credentials = {
  onRequest({ request }: { request: Request }) {
    request.headers.set("cookie", cookie);
    request.headers.set("origin", BASE);
  },
};
beforeAll(async () => {
  server = await startTestApi();
  origin = server.origin;
  vi.stubGlobal("location", { origin });
  api.use(credentials);
}, 60_000);
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  document.documentElement.removeAttribute("data-theme");
});
afterAll(async () => {
  api.eject(credentials);
  await server.close();
});

async function open(
  roles: string[],
  theme = "dark",
  demo?: { default_mode: "light" | "dark" },
) {
  cookie = await (
    await fetch(`${origin}/__test/person`, {
      method: "POST",
      body: JSON.stringify({ roles }),
    })
  ).text();
  await read(
    api.PUT("/api/v1/me/preferences", {
      baseUrl: origin,
      body: { theme: theme === "dark" ? "dark" : "light" },
    }),
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const brand = parseBrand({
    name: "Acme",
    paths: {},
    ...DEFAULT_NUMBER_BRAND,
    ...DEFAULT_LOOK,
    ...demo,
  });
  queryClient.setQueryData(brandQuery.queryKey, brand);
  if (demo !== undefined) {
    queryClient.setQueryData(meQuery.queryKey, {
      kind: "anonymous",
      email: "",
      id: "anonymous",
      may_admin: false,
      access_version: "v1",
      name: "Demo",
      theme: "system",
    });
    startTheme();
    applyBrand(brand);
  }
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: ["/settings/connections"] }),
  });
  const me = await read(api.GET("/api/v1/me", { baseUrl: origin }));
  // The shell asks the API for /me itself, and the account link renders from
  // that answer. Wait for the answer rather than a time budget: on a busy test
  // machine it came later than vi.waitFor's 1 s default. A demo visitor's /me
  // is already cached, so the shell asks nothing.
  let answered: () => void = () => undefined;
  const shellAnswer = new Promise<void>((resolve) => {
    answered = resolve;
  });
  const watch = {
    onResponse({ request }: { request: Request }) {
      if (new URL(request.url).pathname === "/api/v1/me") answered();
    },
  };
  if (demo === undefined) api.use(watch);
  else answered();
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await router.load();
  });
  try {
    await shellAnswer;
  } finally {
    api.eject(watch);
  }
  await vi.waitFor(() => {
    expect(
      document.querySelector(
        demo === undefined ? account(me.email) : '[aria-label^="Switch to"]',
      ),
    ).not.toBeNull();
  });
  return me;
}

it("uses the API's admin decision and links the person's address to their settings", async () => {
  for (const [roles, allowed] of [
    [[], false],
    [["admin"], true],
  ] as const) {
    const me = await open([...roles]);
    expect(document.querySelector('a[href="/admin/access"]') !== null).toBe(
      allowed,
    );
    expect(
      document.querySelector(`${account(me.email)} span.truncate`)?.textContent,
    ).toBe(me.email);
    act(() => root?.unmount());
    root = undefined;
  }
});

it("loads the stored theme and persists a toggle through the real API", async () => {
  await open(["viewer"]);
  expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  act(() => {
    document
      .querySelector<HTMLButtonElement>('[aria-label="Switch to light mode"]')
      ?.click();
  });
  await vi.waitFor(async () => {
    expect((await read(api.GET("/api/v1/me", { baseUrl: origin }))).theme).toBe(
      "light",
    );
  });
  await vi.waitFor(() => {
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });
});

it("applies default_mode to a demo visitor who has not chosen, and their stored choice wins", async () => {
  localStorage.removeItem("mb-demo-theme");
  await open(["viewer"], "dark", { default_mode: "dark" });
  await vi.waitFor(() => {
    expect(
      document.querySelector('[aria-label="Switch to light mode"]'),
    ).not.toBeNull();
  });
  expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  act(() => root?.unmount());
  root = undefined;
  localStorage.setItem("mb-demo-theme", "system");
  await open(["viewer"], "dark", { default_mode: "dark" });
  expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  localStorage.removeItem("mb-demo-theme");
});

it("shows a refused save and keeps the stored theme", async () => {
  const me = await open(["viewer"]);
  await fetch(`${origin}/__test/refuse`, {
    method: "POST",
    body: JSON.stringify({ email: me.email }),
  });
  act(() => {
    document
      .querySelector<HTMLButtonElement>('[aria-label="Switch to light mode"]')
      ?.click();
  });
  await vi.waitFor(() => {
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
  });
  expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
});

it("starts the Tab order with a link past the navigation to the screen", async () => {
  await open(["viewer"]);
  const first = document.querySelector("a[href], button, input, select");
  expect(first?.textContent).toBe("Skip to content");
  expect(first?.getAttribute("href")).toBe("#main");
  const main = document.getElementById("main");
  expect(main?.tagName).toBe("MAIN");
  expect(main?.getAttribute("tabindex")).toBe("-1");
});

it("names the browser tab after the page's heading and the brand", async () => {
  await open(["viewer"]);
  const heading = await vi.waitFor(() => {
    const element = document.querySelector("h1");
    expect(element?.textContent).toBeTruthy();
    return element;
  });
  await vi.waitFor(() => {
    expect(document.title).toBe(`${String(heading?.textContent)} · Acme`);
  });
  if (heading) heading.textContent = "Another page";
  await vi.waitFor(() => {
    expect(document.title).toBe("Another page · Acme");
  });
  heading?.remove();
  await vi.waitFor(() => {
    expect(document.title).toBe("Acme");
  });
});

it("truncates a long address and preserves its full title", async () => {
  const me = await open(["viewer"]);
  const address = document.querySelector(account(me.email));
  expect(address?.getAttribute("title")).toBe(`Settings for ${me.email}`);
  expect(address?.classList.contains("min-w-0")).toBe(true);
  expect(address?.querySelector("span.truncate")?.textContent).toBe(me.email);
});
