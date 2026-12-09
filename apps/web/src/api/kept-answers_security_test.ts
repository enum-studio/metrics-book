import { QueryClient } from "@tanstack/react-query";
import { beforeEach, expect, it } from "vitest";
import { finishSignOut } from "../settings/connections";
import type { Account } from "./account-reference";
import {
  forgetKept,
  KEPT_FOR_MS,
  KEPT_KEY,
  keepAnswers,
  restoreKept,
} from "./kept-answers";

const ada: Account = {
  kind: "person",
  id: "person-ada",
  email: "ada@example.com",
  name: "Ada",
  theme: "system",
  may_admin: false,
};
const bo: Account = { ...ada, id: "person-bo", email: "bo@example.com" };

/** Keeps `client`'s answers in `storage` as a tab does when it goes away. */
function leave(client: QueryClient, storage: Storage = sessionStorage) {
  const stop = keepAnswers(client, storage);
  window.dispatchEvent(new Event("pagehide"));
  stop();
}

/** Fills the tab's storage as `me` reading net sales would leave it. */
function keptBy(me: Account) {
  const client = new QueryClient();
  client.setQueryData(["me"], me);
  client.setQueryData(["values", "net_sales"], { rows: [[1, 2]] });
  leave(client);
}

/** A reloaded tab whose `/api/v1/me` answered `me`. */
function reloadedAs(me: Account) {
  const client = new QueryClient();
  client.setQueryData(["me"], me);
  return client;
}

beforeEach(() => {
  sessionStorage.clear();
});

it("puts a tab's answers back for the account that kept them, marked stale", async () => {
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
  client.setQueryData(["budget"], new Map([["a", 1]]));
  client.setQueryData(["catalog"], { names: ["net_sales"] });
  leave(client);
  const kept = JSON.parse(sessionStorage.getItem(KEPT_KEY) ?? "null") as {
    owner: string;
    state: { queries: { queryKey: string[] }[] };
  };
  expect(kept.owner).toBe("person:person-ada");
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

it("never keeps the admin screens or a query read as static", async () => {
  const client = new QueryClient();
  client.setQueryData(["me"], ada);
  for (const head of ["audit", "people", "access", "service-accounts"])
    client.setQueryData([head], { rows: [] });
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
