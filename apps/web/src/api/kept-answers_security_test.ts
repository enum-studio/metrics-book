import { accessRolesQuery } from "../admin/access";
import { QueryClient } from "@tanstack/react-query";
import { beforeEach, expect, it } from "vitest";
import { finishSignOut } from "../settings/connections";
import type { Account } from "./account-reference";
import {
  applyFreshWindow,
  cacheQuery,
  freshWindow,
  watchVersion,
} from "./answer-cache";
import {
  decode,
  encode,
  forgetKept,
  KEPT_FOR_MS,
  KEPT_KEY,
  keepAnswers,
  restoreKept,
  takeProfile,
} from "./kept-answers";
import { meQuery } from "./account";
import { LAST_VIEW_KEY, LAST_VIEW_LAYER } from "../pages/last-view";
import { shellQueryKey } from "../pages/shell-key";

const ada: Account = {
  kind: "person",
  id: "person-ada",
  email: "ada@example.com",
  name: "Ada",
  theme: "system",
  may_admin: false,
  access_version: "v1",
};
const bo: Account = { ...ada, id: "person-bo", email: "bo@example.com" };

/** Keeps `client`'s answers in `storage` as a tab does when it goes away. */
function leave(client: QueryClient, storage: Storage = sessionStorage) {
  const stop = keepAnswers(client, storage);
  window.dispatchEvent(new Event("pagehide"));
  stop();
}

/** Fills the tab's storage as `me` reading net sales under `version` would leave it. */
function keptBy(me: Account, version?: string) {
  const client = new QueryClient();
  client.setQueryData(["me"], me);
  if (version !== undefined)
    client.setQueryData(cacheQuery.queryKey, { version, fresh_seconds: 300 });
  client.setQueryData(["values", "net_sales"], { rows: [[1, 2]] });
  leave(client);
}

/** A reloaded tab whose `/api/v1/me` answered `me`, and `/api/v1/cache` `version`. */
function reloadedAs(me: Account, version?: string, fresh_seconds = 300) {
  const client = new QueryClient();
  client.setQueryData(["me"], me);
  if (version !== undefined)
    client.setQueryData(cacheQuery.queryKey, { version, fresh_seconds });
  return client;
}

beforeEach(() => {
  sessionStorage.clear();
});

it("puts a tab's answers back for the account that kept them, stale when the version is unknown", async () => {
  keptBy(ada);
  const client = reloadedAs(ada);
  await restoreKept(client);
  const query = client
    .getQueryCache()
    .find({ queryKey: ["values", "net_sales"] });
  expect(query?.state.data).toEqual({ rows: [[1, 2]] });
  expect(query?.state.isInvalidated).toBe(true);
});

it("never shows one account's answers to another", async () => {
  keptBy(ada);
  const client = reloadedAs(bo);
  await restoreKept(client);
  expect(client.getQueryData(["values", "net_sales"])).toBeUndefined();
  expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
});

it("drops the answers once the account's access has changed", async () => {
  keptBy(ada);
  const client = reloadedAs({ ...ada, access_version: "v2" });
  await restoreKept(client);
  expect(client.getQueryData(["values", "net_sales"])).toBeUndefined();
  expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
});

it("drops a painted page when the account's access has changed", async () => {
  keptBy(ada);
  sessionStorage.setItem(LAST_VIEW_KEY, "{}");
  document.body.insertAdjacentHTML(
    "afterbegin",
    `<div id="${LAST_VIEW_LAYER}"></div>`,
  );
  await restoreKept(reloadedAs({ ...ada, access_version: "v2" }));
  expect(document.getElementById(LAST_VIEW_LAYER)).toBeNull();
  expect(sessionStorage.getItem(LAST_VIEW_KEY)).toBeNull();
});

it("drops the answers when the account cannot be confirmed", async () => {
  keptBy(ada);
  // No account in the cache, and the test has no api: /api/v1/me fails.
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await restoreKept(client);
  expect(client.getQueryData(["values", "net_sales"])).toBeUndefined();
  expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
});

it("drops answers older than an hour", async () => {
  keptBy(ada);
  const client = reloadedAs(ada);
  await restoreKept(client, sessionStorage, Date.now() + KEPT_FOR_MS + 1);
  expect(client.getQueryData(["values", "net_sales"])).toBeUndefined();
  expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
});

it("never keeps whom the tab views as, or data JSON cannot carry", () => {
  const client = new QueryClient();
  client.setQueryData(["me"], ada);
  client.setQueryData(["viewing-as"], null);
  client.setQueryData(["budget"], { at: new Date() });
  client.setQueryData(["catalog"], { names: ["net_sales"] });
  leave(client);
  const kept = JSON.parse(sessionStorage.getItem(KEPT_KEY) ?? "null") as {
    owner: string;
    state: { queries: { queryKey: string[] }[] };
  };
  expect(kept.owner).toBe("person:person-ada:v1");
  expect(kept.state.queries.map((query) => query.queryKey[0]).sort()).toEqual([
    "catalog",
    "me",
  ]);
});

it("keeps nothing before the account is known", () => {
  const client = new QueryClient();
  client.setQueryData(["catalog"], { names: ["net_sales"] });
  leave(client);
  expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
});

it("lets the oldest answers go when the tab's storage is full", () => {
  const client = new QueryClient();
  client.setQueryData(["me"], ada, { updatedAt: 3 });
  client.setQueryData(["old"], { n: 1 }, { updatedAt: 1 });
  client.setQueryData(["new"], { n: 2 }, { updatedAt: 2 });
  const saved: string[] = [];
  const storage = {
    getItem: () => null,
    removeItem: () => undefined,
    setItem: (_key: string, value: string) => {
      if (value.includes('"old"'))
        throw new DOMException("full", "QuotaExceededError");
      saved.push(value);
    },
  } as unknown as Storage;
  leave(client, storage);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toContain('"new"');
});

it("removes the kept answers when the person signs out", () => {
  keptBy(ada);
  const client = new QueryClient();
  client.setQueryData(["me"], ada);
  client.setQueryData(["catalog"], { names: ["net_sales"] });
  const stop = keepAnswers(client);
  finishSignOut(client, () => undefined);
  window.dispatchEvent(new Event("pagehide"));
  stop();
  expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
});

it("keeps nothing more once the tab has left its account", () => {
  const client = new QueryClient();
  client.setQueryData(["me"], ada);
  client.setQueryData(["catalog"], { names: ["net_sales"] });
  const stop = keepAnswers(client);
  // The session ended or a view started: the page writes once more as it goes.
  forgetKept();
  window.dispatchEvent(new Event("pagehide"));
  stop();
  expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
});

it("keeps the tab's access when the theme is saved, and forgets all it kept once that access moved", () => {
  const client = new QueryClient();
  client.setQueryData(["me"], ada);
  takeProfile(client, { ...ada, theme: "dark" });
  expect(client.getQueryData(meQuery.queryKey)).toEqual({
    ...ada,
    theme: "dark",
  });

  keptBy(ada);
  client.setQueryData(["catalog"], { names: ["net_sales"] });
  const stop = keepAnswers(client);
  // An admin changed the reader's access mid-session, then they saved a theme.
  takeProfile(client, { ...ada, theme: "light", access_version: "v2" });
  window.dispatchEvent(new Event("pagehide"));
  stop();
  expect(client.getQueryData(meQuery.queryKey)?.access_version).toBe("v1");
  expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
});

it("never keeps the admin screens or a query read as static", async () => {
  const client = new QueryClient();
  client.setQueryData(["me"], ada);
  for (const head of [
    "audit",
    "people",
    "access",
    "ai-spending",
    "own-work",
    "requests",
    "sent",
    "service-accounts",
  ])
    client.setQueryData([head], { rows: [] });
  client.setQueryData(["requests", "r-1"], { shown: { digest: "a" } });
  client.setQueryData(accessRolesQuery.queryKey, {
    datasets: 0,
    restricted_datasets: 0,
    restricted_domain_datasets: {},
    truncated: false,
    roles: [],
  });
  await client.query({
    queryKey: ["catalog", "metric", "net_sales"],
    queryFn: () => ({ name: "net_sales" }),
    staleTime: "static",
  });
  leave(client);
  const kept = JSON.parse(sessionStorage.getItem(KEPT_KEY) ?? "null") as {
    state: { queries: { queryKey: string[] }[] };
  };
  expect(kept.state.queries.map((query) => query.queryKey[0])).toEqual(["me"]);
});

it("never keeps the curation screen's teams, only the person's own home", () => {
  const client = new QueryClient();
  client.setQueryData(["me"], ada);
  client.setQueryData(["curation", "home"], { sections: [] });
  client.setQueryData(["curation", "teams"], [{ role: "viewer" }]);
  client.setQueryData(["curation", "team", "viewer"], { sections: [] });
  client.setQueryData(["curation", "alert-editors"], []);
  leave(client);
  const kept = JSON.parse(sessionStorage.getItem(KEPT_KEY) ?? "null") as {
    state: { queries: { queryKey: string[] }[] };
  };
  expect(
    kept.state.queries.map((query) => query.queryKey.join("/")).sort(),
  ).toEqual(["curation/home", "me"]);
});

it("puts back no single answer read more than an hour before", async () => {
  const client = new QueryClient();
  client.setQueryData(["me"], ada);
  client.setQueryData(
    ["old"],
    { n: 1 },
    { updatedAt: Date.now() - KEPT_FOR_MS - 1 },
  );
  client.setQueryData(["new"], { n: 2 });
  leave(client);
  const reloaded = reloadedAs(ada);
  await restoreKept(reloaded);
  expect(reloaded.getQueryData(["old"])).toBeUndefined();
  expect(reloaded.getQueryData(["new"])).toEqual({ n: 2 });
});

it("checks a tampered entry as it would a kept one", async () => {
  keptBy(ada);
  const entry = JSON.parse(sessionStorage.getItem(KEPT_KEY) ?? "null") as {
    state: { queries: unknown[] };
  };
  const stamp = { dataUpdatedAt: Date.now(), status: "success" };
  entry.state.queries.push(
    {
      queryKey: ["viewing-as"],
      queryHash: '["viewing-as"]',
      state: { ...stamp, data: null },
    },
    { queryKey: ["a"], queryHash: '["b"]', state: { ...stamp, data: 1 } },
  );
  sessionStorage.setItem(KEPT_KEY, JSON.stringify(entry));
  const client = reloadedAs(ada);
  await restoreKept(client);
  expect(
    client.getQueryCache().find({ queryKey: ["viewing-as"] }),
  ).toBeUndefined();
  expect(client.getQueryCache().find({ queryKey: ["a"] })).toBeUndefined();
  expect(client.getQueryData(["values", "net_sales"])).toEqual({
    rows: [[1, 2]],
  });
});

it("drops an answer put back once asking again fails", async () => {
  keptBy(ada);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(["me"], ada);
  await restoreKept(client);
  await client
    .query({
      queryKey: ["values", "net_sales"],
      queryFn: () => Promise.reject(new Error("refused")),
    })
    .catch(() => undefined);
  const query = client
    .getQueryCache()
    .find({ queryKey: ["values", "net_sales"] });
  expect(query?.state.status).toBe("error");
  expect(query?.state.data).toBeUndefined();
});

it("shows an answer inside the fresh window without asking, under the same version", async () => {
  keptBy(ada, "v1");
  const client = reloadedAs(ada, "v1", 600);
  expect(await restoreKept(client)).toBe("v1");
  expect(freshWindow()).toBe(600_000);
  const query = client
    .getQueryCache()
    .find({ queryKey: ["values", "net_sales"] });
  expect(query?.state.data).toEqual({ rows: [[1, 2]] });
  expect(query?.state.isInvalidated).toBe(false);
  expect(query?.isStaleByTime(freshWindow())).toBe(false);
  // Outside the window it asks again, version or not.
  expect(query?.isStaleByTime(0)).toBe(true);
});

it("asks every answer again when the version changed since it was kept", async () => {
  keptBy(ada, "v1");
  const client = reloadedAs(ada, "v2");
  expect(await restoreKept(client)).toBe("v2");
  const query = client
    .getQueryCache()
    .find({ queryKey: ["values", "net_sales"] });
  expect(query?.state.data).toEqual({ rows: [[1, 2]] });
  expect(query?.state.isInvalidated).toBe(true);
});

it("never shows a kept menu as fresh across a deploy: the version is read first, and the menu asked again", async () => {
  const shell = { groups: [{ pages: [{ path: "members/base" }] }] };
  const kept = new QueryClient();
  kept.setQueryData(["me"], ada);
  kept.setQueryData(cacheQuery.queryKey, { version: "v1", fresh_seconds: 300 });
  kept.setQueryData(shellQueryKey, shell);
  leave(kept);
  // After the deploy the api answers another version (its process changed).
  const reloaded = reloadedAs(ada, "v2");
  await restoreKept(reloaded);
  const query = reloaded.getQueryCache().find({ queryKey: shellQueryKey });
  // It is put back, so the page can draw at once, but marked stale: the
  // screen that shows it asks the api again behind it.
  expect(query?.state.data).toEqual(shell);
  expect(query?.state.isInvalidated).toBe(true);
  // With the version unreadable (the api is restarting) it is stale as well.
  const unknown = reloadedAs(ada);
  await restoreKept(unknown);
  expect(
    unknown.getQueryCache().find({ queryKey: shellQueryKey })?.state
      .isInvalidated,
  ).toBe(true);
});

it("keeps each filter combination of a page read on its own, once it read everything", async () => {
  const client = new QueryClient();
  // As main.tsx does: the project's window is every query's default.
  applyFreshWindow(client, 300);
  client.setQueryData(["me"], ada);
  client.setQueryData(cacheQuery.queryKey, {
    version: "v1",
    fresh_seconds: 300,
  });
  const done = (rows: number) => ({
    generation: 7,
    phase: "done",
    parts: new Map([["kpi net", { status: "answer", answer: { rows } }]]),
    stop: null,
    queries: 1,
  });
  const keep = (snapshot: { phase: string }) => snapshot.phase === "done";
  const read = (channel: string) => ["pages", "read", "overview", { channel }];
  for (const [channel, snapshot] of [
    ["web", done(1)],
    ["shop", done(2)],
    ["app", { ...done(3), phase: "reading" }],
  ] as const)
    await client.query({
      queryKey: read(channel),
      queryFn: () => snapshot,
      meta: { keep },
      // As a page read's: no window while reading, the project's once done.
      staleTime: (query) =>
        (query.state.data as { phase: string } | undefined)?.phase === "reading"
          ? 0
          : freshWindow(),
    });
  leave(client);
  const reloaded = reloadedAs(ada, "v1");
  await restoreKept(reloaded);
  const web = reloaded.getQueryData<{ parts: Map<string, unknown> }>(
    read("web"),
  );
  expect(web?.parts).toBeInstanceOf(Map);
  // Under the same version and inside the window, it is not asked again.
  expect(
    reloaded.getQueryCache().find({ queryKey: read("web") })?.state
      .isInvalidated,
  ).toBe(false);
  expect(web?.parts.get("kpi net")).toEqual({
    status: "answer",
    answer: { rows: 1 },
  });
  expect(
    reloaded
      .getQueryData<{ parts: Map<string, unknown> }>(read("shop"))
      ?.parts.get("kpi net"),
  ).toEqual({ status: "answer", answer: { rows: 2 } });
  expect(reloaded.getQueryData(read("app"))).toBeUndefined();
});

it("stores only what JSON can carry back exactly", () => {
  const value = {
    a: 1,
    b: undefined,
    c: [null, "x"],
    d: new Map([["k", { e: true }]]),
  };
  expect(decode(JSON.parse(JSON.stringify(encode(value))))).toEqual({
    a: 1,
    c: [null, "x"],
    d: new Map([["k", { e: true }]]),
  });
  for (const value of [
    new Date(),
    new Error("x"),
    Number.NaN,
    [undefined],
    { __mb_map__: [] },
  ])
    expect(() => encode(value)).toThrow();
});

it("asks every answer again once the version changes, but not the session", async () => {
  const client = new QueryClient();
  client.setQueryData(["me"], ada);
  client.setQueryData(cacheQuery.queryKey, {
    version: "v1",
    fresh_seconds: 120,
  });
  client.setQueryData(["values", "net_sales"], { rows: [[1, 2]] });
  const stop = watchVersion(client, "v1");
  expect(freshWindow()).toBe(120_000);
  const answer = () =>
    client.getQueryCache().find({ queryKey: ["values", "net_sales"] })?.state
      .isInvalidated;
  expect(answer()).toBe(false);
  client.setQueryData(cacheQuery.queryKey, {
    version: "v2",
    fresh_seconds: 120,
  });
  await Promise.resolve();
  expect(answer()).toBe(true);
  expect(
    client.getQueryCache().find({ queryKey: ["me"] })?.state.isInvalidated,
  ).toBe(false);
  stop();
});

it("asks again an answer that keeps a window of its own, even under the same version", async () => {
  const client = new QueryClient();
  client.setQueryData(["me"], ada);
  client.setQueryData(cacheQuery.queryKey, { version: "v1", fresh_seconds: 0 });
  await client.query({
    queryKey: ["shell"],
    queryFn: () => ({ groups: [] }),
    staleTime: Infinity,
  });
  client.setQueryData(["values", "net_sales"], { rows: [[1, 2]] });
  leave(client);
  const reloaded = reloadedAs(ada, "v1", 0);
  await restoreKept(reloaded);
  const state = (key: string[]) =>
    reloaded.getQueryCache().find({ queryKey: key })?.state;
  expect(state(["shell"])?.data).toEqual({ groups: [] });
  expect(state(["shell"])?.isInvalidated).toBe(true);
  expect(state(["values", "net_sales"])?.isInvalidated).toBe(false);
});
