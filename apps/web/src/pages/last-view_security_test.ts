import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import bootSource from "../boot.ts?raw";
import { meQuery } from "../api/account";
import type { Account } from "../api/account-reference";
import { KEPT_FOR_MS, KEPT_KEY } from "../api/kept-answers";
import { ANSWERED_FOR_HEADER } from "../api/reader";
import { pageReadRequest } from "@metrics-book/charts/page-queries";
import { finishSignOut } from "../settings/connections";
import {
  DROPPED_ATTRIBUTES,
  endLastView,
  keepLastView,
  LAST_VIEW_ENDED,
  LAST_VIEW_KEY,
  LAST_VIEW_LAYER,
  LAST_VIEW_MOST_CHARS,
  UNSAFE_ELEMENTS,
} from "./last-view";

/**
 * A page painted from the tab's last view before the app arrives
 * (last-view.ts, boot.ts) shows nothing kept answers would not: only to the
 * account that drew it, never after a failed check, and never anything that
 * can load or run, whatever storage holds.
 */
const ADDRESS = "/pages/sales/overview?period=last_30_days";
const ME = { kind: "person", id: "p-1", access_version: "v1" } as Account;
const HEAD =
  '<script type="module" src="/assets/boot-a.js"></script><script type="module" src="/assets/index-a.js"></script>';

function signedIn(me: Account = ME) {
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, me);
  return client;
}

function drawn(html: string) {
  document.body.innerHTML = `<div id="root">${html}</div>`;
}

/** Keeps `html` as the screen drawn at the open address. */
function kept(html: string, at = Date.now(), me: Account = ME) {
  drawn(html);
  keepLastView(
    signedIn(me),
    location.pathname + location.search,
    sessionStorage,
    at,
  );
  document.body.innerHTML = '<div id="root"></div>';
}

/** Runs the boot script as the browser does, answering /api/v1/me. */
async function boot(me: unknown = ME, status = 200) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", (input: string) => {
    asked.push(input);
    return Promise.resolve(
      new Response(JSON.stringify(me), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
  });
  vi.resetModules();
  await import("../boot");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  return asked;
}

const layer = () => document.getElementById(LAST_VIEW_LAYER);

beforeEach(() => {
  window.history.replaceState(null, "", ADDRESS);
  document.head.innerHTML = HEAD;
  document.documentElement.removeAttribute(LAST_VIEW_ENDED);
});
afterEach(() => {
  sessionStorage.clear();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

it("holds the boot script's key, rules and limits equal to the app's", () => {
  for (const value of [
    LAST_VIEW_KEY,
    LAST_VIEW_LAYER,
    LAST_VIEW_ENDED,
    UNSAFE_ELEMENTS,
    DROPPED_ATTRIBUTES,
  ])
    expect(bootSource).toContain(`"${value}"`);
  expect(bootSource).toContain(
    `KEPT_FOR_MS = ${String(KEPT_FOR_MS / 60_000)} * 60 * 1000`,
  );
});

it("paints the page as last drawn, inert, with styles set through CSSOM", async () => {
  kept(
    '<section data-block="a" style="height: 40px"><b onclick="alert(1)">1 204</b>' +
      '<a href="/catalog">x</a><h2 id="mb-page">MB page</h2>' +
      '<svg><path d="M0 0" style="fill: red"></path></svg></section>',
  );

  expect(await boot()).toContain("/api/v1/me");

  expect(layer()?.getAttribute("aria-hidden")).toBe("true");
  expect(layer()?.querySelector("b")?.textContent).toBe("1 204");
  expect(
    layer()?.querySelector("[onclick],[href],[id],[data-mb-style]"),
  ).toBeNull();
  expect(
    layer()?.querySelector<HTMLElement>("[data-block]")?.style.height,
  ).toBe("40px");
});

it("strips what storage holds again, as storage is not trusted", async () => {
  kept("<p>Kept</p>");
  const stored = JSON.parse(sessionStorage.getItem(LAST_VIEW_KEY) ?? "") as {
    views: Record<string, { html: string }>;
  };
  const view = stored.views[ADDRESS];
  if (view === undefined) throw new Error("nothing kept");
  view.html =
    '<p onclick="alert(1)" style="background:url(https://example.com/x)">x</p>' +
    '<svg><script>alert(1)</script><a xlink:href="javascript:alert(1)"><text>y</text></a>' +
    '<use href="https://example.com/s.svg#a"></use><animate attributeName="href" to="javascript:alert(1)"></animate></svg>' +
    '<meta http-equiv="refresh" content="0;url=https://example.com"><base href="https://example.com/">' +
    '<iframe srcdoc="<script>alert(1)</script>"></iframe><img src="java\tscript:alert(1)" srcset="https://example.com/a.png 1x">' +
    '<form action="https://example.com"><button formaction="https://example.com">z</button></form>' +
    '<video poster="https://example.com/p.png"></video><link rel="stylesheet" href="https://example.com/a.css">';
  sessionStorage.setItem(LAST_VIEW_KEY, JSON.stringify(stored));

  await boot();

  const painted = layer();
  expect(painted?.textContent).toContain("x");
  expect(
    painted?.querySelector(
      "script,meta,base,iframe,form,button,video,link,animate,[onclick],[href],[srcset],[formaction],[action],[poster]",
    ),
  ).toBeNull();
  // The one styled element is the mark the boot script appends itself.
  expect([...(painted?.querySelectorAll("[style]") ?? [])]).toEqual([
    painted?.lastElementChild,
  ]);
  expect(painted?.lastElementChild?.textContent).toBe("Updating…");
  for (const element of painted?.querySelectorAll("*") ?? [])
    expect(element.getAttribute("xlink:href")).toBeNull();
  expect(painted?.querySelector("img")?.hasAttribute("src")).toBe(false);
  expect(document.head.querySelector('link[href^="https:"]')).toBeNull();
});

it("paints nothing for another account and forgets what was kept", async () => {
  kept("<p>Kept</p>");

  await boot({ kind: "person", id: "p-2" });

  expect(layer()).toBeNull();
  expect(sessionStorage.getItem(LAST_VIEW_KEY)).toBeNull();
});

it("says on the layer that it is updating, in the project's look", async () => {
  kept("<p>Kept</p>");

  await boot();

  const mark = layer()?.querySelector<HTMLElement>("[data-mb-last-view-mark]");
  expect(mark?.textContent).toBe("Updating…");
  // Inside the inert, hidden layer, so it goes when the app takes over.
  expect(mark?.closest("[aria-hidden=true]")).toBe(layer());
  // Light and dark come from the tokens the theme sets, never fixed colours.
  for (const token of [
    "--mb-surface-raised",
    "--mb-ink-secondary",
    "--mb-border",
  ])
    expect(mark?.style.cssText).toContain(`var(${token})`);
  expect(mark?.style.cssText).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(/i);

  endLastView();
  expect(document.querySelector("[data-mb-last-view-mark]")).toBeNull();
});

it("paints nothing once the account's access has changed, and forgets every kept page", async () => {
  kept("<p>Kept</p>");
  window.history.replaceState(null, "", "/pages/other");
  kept("<p>Other</p>");
  window.history.replaceState(null, "", ADDRESS);

  await boot({ ...ME, access_version: "v2" });

  expect(layer()).toBeNull();
  expect(sessionStorage.getItem(LAST_VIEW_KEY)).toBeNull();

  // An answer with no version cannot show the access is unchanged, even
  // against a page kept without one.
  const unversioned = { kind: "person", id: "p-1" } as Account;
  kept("<p>Kept</p>", Date.now(), unversioned);
  await boot(unversioned);
  expect(layer()).toBeNull();
  expect(sessionStorage.getItem(LAST_VIEW_KEY)).toBeNull();
});

it("paints nothing after a refused or failed check, and forgets it", async () => {
  for (const status of [401, 403, 500]) {
    kept("<p>Kept</p>");

    await boot({ error: "unauthorized" }, status);

    expect(layer()).toBeNull();
    expect(sessionStorage.getItem(LAST_VIEW_KEY)).toBeNull();
  }
});

it("paints nothing kept by another build, at another address or too long ago", async () => {
  kept("<p>Kept</p>");
  window.history.replaceState(null, "", "/pages/sales/overview");
  expect(await boot()).toEqual([]);

  window.history.replaceState(null, "", ADDRESS);
  document.head.innerHTML =
    '<script type="module" src="/assets/index-b.js"></script>';
  expect(await boot()).toEqual([]);

  document.head.innerHTML = HEAD;
  sessionStorage.clear();
  kept("<p>Kept</p>", Date.now() - KEPT_FOR_MS - 1);
  expect(await boot()).toEqual([]);
  expect(layer()).toBeNull();
});

it("paints nothing once the app's page has taken over", async () => {
  kept("<p>Kept</p>");
  endLastView();

  await boot();

  expect(layer()).toBeNull();
});

it("keeps nothing for a page the tab has left or a tab with no account", () => {
  drawn("<p>Admin</p>");
  keepLastView(signedIn(), "/pages/elsewhere");
  keepLastView(new QueryClient(), ADDRESS);

  expect(sessionStorage.getItem(LAST_VIEW_KEY)).toBeNull();
});

it("keeps a few pages, all of them under the storage limit", () => {
  for (let i = 0; i < 5; i++) {
    window.history.replaceState(null, "", `/pages/p${String(i)}`);
    kept(`<p>${String(i)}</p>`, Date.now() + i);
  }
  const stored = () =>
    JSON.parse(sessionStorage.getItem(LAST_VIEW_KEY) ?? "{}") as {
      views: Record<string, unknown>;
    };
  expect(Object.keys(stored().views).sort()).toEqual([
    "/pages/p2",
    "/pages/p3",
    "/pages/p4",
  ]);

  const large = `<p>${"9".repeat(LAST_VIEW_MOST_CHARS * 0.6)}</p>`;
  window.history.replaceState(null, "", "/pages/a");
  kept(large, Date.now() + 10);
  window.history.replaceState(null, "", "/pages/b");
  kept(large, Date.now() + 11);
  expect(Object.keys(stored().views)).toEqual(["/pages/b"]);
  expect(sessionStorage.getItem(LAST_VIEW_KEY)?.length).toBeLessThanOrEqual(
    LAST_VIEW_MOST_CHARS,
  );

  window.history.replaceState(null, "", "/pages/huge");
  kept(`<p>${"9".repeat(LAST_VIEW_MOST_CHARS)}</p>`, Date.now() + 20);
  expect(Object.keys(stored().views)).not.toContain("/pages/huge");
});

// Above the sign-out below: after it this module keeps nothing more.
it("keeps no value an app answered", () => {
  kept(
    '<p data-live-cell data-kpi-missing="" style="--value-length: 9" title="Held back">Held back</p>' +
      '<div class="command-notice-region"><p>Said by the app</p></div>' +
      "<span>Sales 20</span>",
  );
  const stored = sessionStorage.getItem(LAST_VIEW_KEY) ?? "";
  expect(stored).toContain("Sales 20");
  expect(stored).toContain("data-live-cell");
  for (const gone of [
    "Held back",
    "Said by the app",
    "value-length",
    "data-kpi-missing",
  ])
    expect(stored).not.toContain(gone);
});

// Last: it leaves the module keeping nothing until the page goes away.
it("goes with the kept answers at sign-out, and stays gone", () => {
  kept("<p>Kept</p>");
  document.body.insertAdjacentHTML(
    "afterbegin",
    `<div id="${LAST_VIEW_LAYER}"></div>`,
  );

  finishSignOut(signedIn(), () => undefined);
  drawn("<p>Later</p>");
  keepLastView(signedIn(), ADDRESS);

  expect(sessionStorage.getItem(LAST_VIEW_KEY)).toBeNull();
  expect(layer()).toBeNull();
});

const ADMIN = {
  kind: "person",
  id: "p-admin",
  access_version: "va",
} as Account;
const VIEWED = { kind: "person", id: "p-bo", access_version: "vb" } as Account;
const nameOf = (me: Account) => `${me.kind}:${me.id}:${me.access_version}`;

/**
 * A freshly loaded tab of the app whose api answers, through the app's own
 * client, as read for whomever `reader` names at the time.
 */
async function tab(reader: () => Account) {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      new Response(JSON.stringify(reader()), {
        headers: {
          "Content-Type": "application/json",
          [ANSWERED_FOR_HEADER]: nameOf(reader()),
        },
      }),
    ),
  );
  vi.resetModules();
  const [{ api }, kept, lastView] = await Promise.all([
    import("../api/client"),
    import("../api/kept-answers"),
    import("./last-view"),
  ]);
  const ask = () => api.GET("/api/v1/me", { baseUrl: location.origin });
  return { ask, kept, lastView };
}

/** The tab's page settles showing the viewed person's number, then goes away. */
function settlesWithTheirNumber(
  client: QueryClient,
  keepLastViewIn: typeof keepLastView,
) {
  client.setQueryData(["values", "net_sales"], { rows: [[9_876]] });
  drawn("<p>Net sales <b>9 876</b></p>");
  keepLastViewIn(client, location.pathname + location.search, sessionStorage);
  window.dispatchEvent(new Event("pagehide"));
}

/** The admin reloads the tab: what the boot script paints and the app puts back. */
async function adminReloads(
  restore: (client: QueryClient) => Promise<unknown>,
) {
  document.body.innerHTML = '<div id="root"></div>';
  await boot(ADMIN);
  const client = signedIn(ADMIN);
  await restore(client).catch(() => null);
  return {
    painted: layer(),
    answer: client.getQueryData(["values", "net_sales"]),
  };
}

it("keeps a view's answers under the person viewed as, and paints none of them to the admin once it ends", async () => {
  const { ask, kept, lastView } = await tab(() => VIEWED);
  const client = signedIn(VIEWED);
  const stop = kept.keepAnswers(client);
  await ask();
  settlesWithTheirNumber(client, lastView.keepLastView);
  stop();
  expect(JSON.parse(sessionStorage.getItem(KEPT_KEY) ?? "{}")).toMatchObject({
    owner: nameOf(VIEWED),
  });
  expect(
    JSON.parse(sessionStorage.getItem(LAST_VIEW_KEY) ?? "{}"),
  ).toMatchObject({
    owner: nameOf(VIEWED),
  });

  // The view runs out without Return; the admin reloads the same tab.
  const { painted, answer } = await adminReloads((c) => kept.restoreKept(c));
  expect(painted).toBeNull();
  expect(answer).toBeUndefined();
  expect(sessionStorage.getItem(LAST_VIEW_KEY)).toBeNull();
  expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
});

it("keeps nothing a view started in another tab read here, so the admin's reload paints none of it", async () => {
  let reader = ADMIN;
  const { ask, kept, lastView } = await tab(() => reader);
  const client = signedIn(ADMIN);
  const stop = kept.keepAnswers(client);
  await ask();
  // Another tab of the same session starts a view: this tab's answers are now
  // the viewed person's, while it still holds the admin as its account.
  reader = VIEWED;
  await ask();
  settlesWithTheirNumber(client, lastView.keepLastView);
  stop();
  expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
  expect(sessionStorage.getItem(LAST_VIEW_KEY)).toBeNull();

  // The view ends; the admin reloads this tab.
  const { painted, answer } = await adminReloads((c) => kept.restoreKept(c));
  expect(painted).toBeNull();
  expect(answer).toBeUndefined();
});

it("keeps nothing when the first answer a tab hears was read for someone its account is not", async () => {
  const { ask, kept, lastView } = await tab(() => VIEWED);
  const client = signedIn(ADMIN);
  const stop = kept.keepAnswers(client);
  await ask();
  settlesWithTheirNumber(client, lastView.keepLastView);
  stop();
  expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
  expect(sessionStorage.getItem(LAST_VIEW_KEY)).toBeNull();
});

/** Keeps something as the admin, so a test can see whether it stays kept. */
async function keepingAsAdmin() {
  const { kept } = await tab(() => ADMIN);
  const client = signedIn(ADMIN);
  client.setQueryData(["values", "net_sales"], { rows: [[1]] });
  const stop = kept.keepAnswers(client);
  return () => {
    window.dispatchEvent(new Event("pagehide"));
    stop();
    return sessionStorage.getItem(KEPT_KEY);
  };
}

it("keeps nothing once the read the boot script started was read for someone else", async () => {
  window.history.replaceState(null, "", "/pages/sales/overview");
  const leave = await keepingAsAdmin();
  const { pageReadQuery } = await import("./page-read");
  const { EARLY_READ_GLOBAL, pageReadUrl } = await import("./early-read");
  const body = pageReadRequest({
    viewer: "person:p-admin",
    interactive: true,
    filters: {},
    parameter: null,
  });
  // The boot script's read, answered while the session viewed as Bo.
  Reflect.set(globalThis, EARLY_READ_GLOBAL, {
    url: pageReadUrl("sales/overview"),
    body,
    controller: new AbortController(),
    response: Promise.resolve(
      new Response(JSON.stringify({ done: true, queries: 0 }), {
        headers: {
          "content-type": "application/x-ndjson",
          [ANSWERED_FOR_HEADER]: nameOf(VIEWED),
        },
      }),
    ),
  });
  await new QueryClient()
    .query(pageReadQuery("sales/overview", {}, null, "person:p-admin"))
    .catch(() => null);
  expect(Reflect.get(globalThis, EARLY_READ_GLOBAL)).toBeUndefined();
  expect(leave()).toBeNull();
});

it("keeps nothing once the page definition the HTML carried was read for someone else", async () => {
  window.history.replaceState(null, "", "/pages/sales/overview");
  const leave = await keepingAsAdmin();
  const { PAGE_INLINE_ID, takeInlineDefinition } =
    await import("./page-inline");
  const block = document.createElement("script");
  block.type = "application/json";
  block.id = PAGE_INLINE_ID;
  // The HTML was sent while the session viewed as Bo.
  block.textContent = JSON.stringify({
    path: "sales/overview",
    status: 200,
    answer: { title: "Bo's overview" },
    reader: nameOf(VIEWED),
  });
  document.body.append(block);
  expect(await takeInlineDefinition("sales/overview")).toEqual({
    answer: { title: "Bo's overview" },
  });
  expect(leave()).toBeNull();
});
