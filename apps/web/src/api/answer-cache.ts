import {
  QueryObserver,
  queryOptions,
  type Query,
  type QueryClient,
} from "@tanstack/react-query";
import { meQuery } from "./account";
import { api, read } from "./client";

/**
 * How long an answer is shown again without asking the api, until the
 * project's own setting (shell.yml `cache.fresh_seconds`) arrives.
 */
export const DEFAULT_FRESH_MS = 300_000;

/** How often an open, visible tab asks whether its answers still hold. */
export const VERSION_EVERY_MS = 60_000;

/**
 * How soon a tab asks again after the version could not be read: the api is
 * restarting, as in a deploy. The answer that ends the old menu is the first
 * one after the api is back, not the next minute's.
 */
export const VERSION_RETRY_MS = 5_000;

/**
 * After a save that a publish follows, a saved target, the tab asks every
 * second for this long, so the new numbers show as soon as they are served, not
 * at the next minute's check. A new version ends it early.
 */
export const EXPECT_EVERY_MS = 1_000;
export const EXPECT_FOR_MS = 60_000;

let freshMs = DEFAULT_FRESH_MS;
let expectUntil = 0;

/** The project's fresh window, in milliseconds. */
export const freshWindow = () => freshMs;

/**
 * Whether the tab's answers still hold, and how long they stay fresh. The
 * version changes on a publish, a catalog sync, a deploy or a change to the
 * reader's own access. Reads no data, so it is asked every minute while the
 * tab is visible and whenever it comes back into view.
 */
export const cacheQuery = queryOptions({
  queryKey: ["answer-cache"],
  queryFn: () => read(api.GET("/api/v1/cache", { baseUrl: location.origin })),
  // The interval and a return to the tab ask again; a second covers one load.
  staleTime: 1000,
  refetchInterval: (query) =>
    Date.now() < expectUntil
      ? EXPECT_EVERY_MS
      : query.state.status === "error"
        ? VERSION_RETRY_MS
        : VERSION_EVERY_MS,
  refetchOnWindowFocus: "always",
  retry: false,
});

/**
 * Queries that are about the session, not answers: a new version keeps them. So
 * does what an assistant asks a person for: the page they approve on never
 * changes because something was published, and the api refuses values that are
 * no longer so.
 */
const SESSION = new Set([
  "me",
  "answer-cache",
  "brand",
  "requests",
  "viewing-as",
]);

const isAnswer = (query: Query) => {
  const head = query.queryKey[0];
  return !(typeof head === "string" && SESSION.has(head));
};

/** Applies the project's fresh window to every query that has no window of its own. */
export function applyFreshWindow(client: QueryClient, seconds: number) {
  freshMs = seconds * 1000;
  const defaults = client.getDefaultOptions();
  client.setDefaultOptions({
    ...defaults,
    queries: { ...defaults.queries, staleTime: freshMs },
  });
}

/**
 * A save just committed that a publish follows: ask for the version every
 * second until it changes, for at most EXPECT_FOR_MS.
 */
export function expectPublish(client: QueryClient, now = Date.now()) {
  expectUntil = now + EXPECT_FOR_MS;
  return client.refetchQueries({ queryKey: cacheQuery.queryKey });
}

/**
 * Marks every answer stale and asks again for those on screen: the version
 * changed, so none of them may be shown as fresh.
 */
export function invalidateAnswers(client: QueryClient) {
  return client.invalidateQueries({ predicate: isAnswer });
}

/**
 * Watches the version for as long as the page is open: the fresh window
 * follows the project's setting, and a new version asks every answer again.
 * `known` is the version the tab's answers were read under, when restored.
 */
export function watchVersion(client: QueryClient, known?: string | null) {
  let version = known ?? null;
  // The anonymous demo has no credential to ask with: it keeps the default
  // window, and its answers are asked again after a reload.
  const observer = new QueryObserver(client, {
    ...cacheQuery,
    enabled: () => client.getQueryData(meQuery.queryKey)?.kind !== "anonymous",
  });
  const seen = (result: ReturnType<typeof observer.getCurrentResult>) => {
    if (result.data === undefined) return;
    applyFreshWindow(client, result.data.fresh_seconds);
    if (version !== null && result.data.version !== version) {
      expectUntil = 0;
      void invalidateAnswers(client);
    }
    version = result.data.version;
  };
  const stop = observer.subscribe(seen);
  seen(observer.getCurrentResult());
  return stop;
}
