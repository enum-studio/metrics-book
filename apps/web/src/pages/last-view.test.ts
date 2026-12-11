import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import bootSource from "../boot.ts?raw";
import { meQuery } from "../api/account";
import type { Account } from "../api/account-reference";
import { forgetKept, KEPT_FOR_MS } from "../api/kept-answers";
import {
  keepLastView,
  LAST_VIEW_KEY,
  LAST_VIEW_LAYER,
  UNSAFE_ELEMENTS,
} from "./last-view";

const ADDRESS = "/pages/sales/overview?period=last_30_days";
const ME = { kind: "person", id: "p-1" } as Account;

function signedIn(me: Account = ME) {
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, me);
  return client;
}

function drawn(html: string) {
  document.body.innerHTML = `<div id="root">${html}</div>`;
}

/** Runs the boot script as the browser does, answering /api/v1/me with `me`. */
async function boot(me: unknown = ME) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", (input: string) => {
    asked.push(input);
    return Promise.resolve(
      new Response(JSON.stringify(me), {
        headers: { "Content-Type": "application/json" },
      }),
    );
  });
  vi.resetModules();
  await import("../boot");
  // The paint waits on /api/v1/me; two turns let it land.
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return asked;
}

beforeEach(() => {
  window.history.replaceState(null, "", ADDRESS);
  document.head.innerHTML =
    '<script type="module" src="/assets/boot-a.js"></script><script type="module" src="/assets/index-a.js"></script><link rel="stylesheet" href="/assets/index-a.css">';
});
afterEach(() => {
  sessionStorage.clear();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

it("names the key and limits the boot script holds as the app does", () => {
  expect(bootSource).toContain(`"${LAST_VIEW_KEY}"`);
  expect(bootSource).toContain(`"${LAST_VIEW_LAYER}"`);
  expect(bootSource).toContain(`"${UNSAFE_ELEMENTS}"`);
  expect(bootSource).toContain(
    `KEPT_FOR_MS = ${String(KEPT_FOR_MS / 60_000)} * 60 * 1000`,
  );
});

it("paints the page as last drawn, inert and without what could run", async () => {
  drawn(
    '<section data-block="a" style="height: 40px"><b onclick="alert(1)">1 204</b>' +
      '<a href="javascript:alert(1)">x</a><script>alert(1)</script>' +
      '<iframe src="/x"></iframe><svg><path d="M0 0" style="fill: red"></path></svg></section>',
  );
  keepLastView(signedIn());
  document.body.innerHTML = '<div id="root"></div>';

  const asked = await boot();

  expect(asked).toContain("/api/v1/me");
  const layer = document.getElementById(LAST_VIEW_LAYER);
  expect(layer?.getAttribute("aria-hidden")).toBe("true");
  expect(layer?.querySelector("b")?.textContent).toBe("1 204");
  expect(layer?.querySelector("[onclick],script,iframe")).toBeNull();
  expect(layer?.querySelector("a")?.hasAttribute("href")).toBe(false);
  // Set through the style object, which the SPA's policy allows.
  const section = layer?.querySelector<HTMLElement>("[data-block]");
  expect(section?.style.height).toBe("40px");
  expect(layer?.querySelector("[data-mb-style]")).toBeNull();
});

it("paints nothing for another account and forgets what was kept", async () => {
  drawn("<p>Kept</p>");
  keepLastView(signedIn());

  await boot({ kind: "person", id: "p-2" });

  expect(document.getElementById(LAST_VIEW_LAYER)).toBeNull();
  expect(sessionStorage.getItem(LAST_VIEW_KEY)).toBeNull();
});

it("paints nothing kept by another build or at another address", async () => {
  drawn("<p>Kept</p>");
  keepLastView(signedIn());
  window.history.replaceState(null, "", "/pages/sales/overview");
  expect(await boot()).toEqual([]);

  window.history.replaceState(null, "", ADDRESS);
  document.head.innerHTML =
    '<script type="module" src="/assets/index-b.js"></script>';
  expect(await boot()).toEqual([]);
  expect(document.getElementById(LAST_VIEW_LAYER)).toBeNull();
});

it("paints nothing kept longer ago than the kept answers live", async () => {
  drawn("<p>Kept</p>");
  keepLastView(signedIn(), sessionStorage, Date.now() - KEPT_FOR_MS - 1);

  expect(await boot()).toEqual([]);
});

it("keeps a few pages at once and none for a tab with no account", () => {
  for (let i = 0; i < 5; i++) {
    window.history.replaceState(null, "", `/pages/p${String(i)}`);
    drawn(`<p>${String(i)}</p>`);
    keepLastView(signedIn(), sessionStorage, Date.now() + i);
  }
  const kept = JSON.parse(sessionStorage.getItem(LAST_VIEW_KEY) ?? "{}") as {
    views: Record<string, unknown>;
  };
  expect(Object.keys(kept.views).sort()).toEqual([
    "/pages/p2",
    "/pages/p3",
    "/pages/p4",
  ]);

  sessionStorage.clear();
  keepLastView(new QueryClient());
  expect(sessionStorage.getItem(LAST_VIEW_KEY)).toBeNull();
});

it("goes with the kept answers as the tab leaves its account", () => {
  drawn("<p>Kept</p>");
  keepLastView(signedIn());
  document.body.insertAdjacentHTML(
    "afterbegin",
    `<div id="${LAST_VIEW_LAYER}"></div>`,
  );

  forgetKept();

  expect(sessionStorage.getItem(LAST_VIEW_KEY)).toBeNull();
  expect(document.getElementById(LAST_VIEW_LAYER)).toBeNull();
});
