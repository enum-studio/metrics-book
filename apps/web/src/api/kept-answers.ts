import {
  dehydrate,
  hashKey,
  hydrate,
  type DehydratedState,
  type Query,
  type QueryClient,
} from "@tanstack/react-query";
import { meQuery } from "./account";
import type { Account } from "./account-reference";

/**
 * A tab keeps its answers across a reload: the page shows what it showed
 * before at once and asks the api again behind it. The answers sit in this
 * tab's sessionStorage, so no other tab reads them. They come back only for
 * the account that kept them, checked against a fresh `/api/v1/me` before
 * anything renders, so another person's sign-in or a view as someone else
 * never shows a previous account's answers. Sign-out, an ended session and
 * the start or end of a view remove them (`forgetKept`).
 */
export const KEPT_KEY = "mb-kept-answers";

/** An answer read longer ago than this is not put back. */
export const KEPT_FOR_MS = 60 * 60 * 1000;

/** Writes wait this long after a change, so a burst of answers writes once. */
const WRITE_AFTER_MS = 1000;

/**
 * Queries never kept: whom the tab views as must always be asked afresh, and
 * the admin screens' people, access and audit are not worth a reload's speed.
 */
const NEVER_KEPT = new Set([
  "viewing-as",
  "access",
  "alert-recipient-directory",
  "audit",
  "people",
  "service-accounts",
]);

/** Set once the tab leaves its account: nothing is kept after that. */
let forgotten = false;

type Kept = {
  owner: string;
  build: string;
  saved_at: number;
  state: DehydratedState;
};

/** The account a kept answer belongs to. */
export function ownerOf(me: Account) {
  return `${me.kind}:${me.id}`;
}

/**
 * The build these answers were read by. In a production build the module's
 * own address carries its content hash, so a new release starts empty
 * instead of handing old shapes to new code.
 */
const BUILD = import.meta.url;

/** Only plain JSON survives sessionStorage: no Map, Set, Date or class. */
function isPlain(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (value === null) return true;
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object": {
      if (Array.isArray(value))
        return value.every((item) => isPlain(item, depth + 1));
      const proto: unknown = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) return false;
      return Object.values(value).every((item) => isPlain(item, depth + 1));
    }
    default:
      return false;
  }
}

function neverKept(key: readonly unknown[]) {
  const head = key[0];
  return typeof head === "string" && NEVER_KEPT.has(head);
}

/**
 * A query worth keeping: answered, plain JSON and not one of NEVER_KEPT. A
 * query read with `staleTime: "static"` is never asked again once it has
 * data, so putting it back would skip the api's check; it is not kept.
 */
function keepable(query: Query) {
  return (
    query.state.status === "success" &&
    // client.query() leaves its staleTime on the query, though not in its type.
    Reflect.get(query.options, "staleTime") !== "static" &&
    !query.isStatic() &&
    !neverKept(query.queryKey) &&
    isPlain(query.state.data)
  );
}

function read(storage: Storage, now: number): Kept | null {
  let kept: Partial<Kept> | null;
  try {
    const text = storage.getItem(KEPT_KEY);
    if (text === null) return null;
    kept = JSON.parse(text) as Partial<Kept> | null;
  } catch {
    kept = null;
  }
  if (
    typeof kept?.owner === "string" &&
    kept.build === BUILD &&
    typeof kept.saved_at === "number" &&
    now - kept.saved_at <= KEPT_FOR_MS &&
    Array.isArray(kept.state?.queries)
  )
    return kept as Kept;
  storage.removeItem(KEPT_KEY);
  return null;
}

/**
 * Puts the tab's kept answers back into `client` when the signed-in account
 * is the one that kept them. Asks `/api/v1/me` first, and only when there is
 * something to put back, so a tab with nothing kept renders as before. Each
 * answer put back is marked stale, so the screen that shows it asks again;
 * when that ask fails, the answer put back is dropped rather than shown
 * beside the error.
 */
export async function restoreKept(
  client: QueryClient,
  storage: Storage = sessionStorage,
  now = Date.now(),
) {
  const kept = read(storage, now);
  if (kept === null) return;
  let me: Account;
  try {
    me = await client.query(meQuery);
  } catch {
    storage.removeItem(KEPT_KEY);
    return;
  }
  if (ownerOf(me) !== kept.owner) {
    storage.removeItem(KEPT_KEY);
    return;
  }
  // The same rules as when kept: storage is checked, not trusted.
  const restored = kept.state.queries.filter(
    (query) =>
      Array.isArray(query.queryKey) &&
      query.queryHash === hashKey(query.queryKey) &&
      query.queryHash !== hashKey(meQuery.queryKey) &&
      !neverKept(query.queryKey) &&
      query.state.status === "success" &&
      now - query.state.dataUpdatedAt <= KEPT_FOR_MS &&
      isPlain(query.state.data),
  );
  hydrate(client, { mutations: [], queries: restored });
  const unasked = new Set(restored.map((query) => query.queryHash));
  await client.invalidateQueries({
    predicate: (query) => unasked.has(query.queryHash),
    refetchType: "none",
  });
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || !unasked.has(event.query.queryHash)) return;
    if (event.action.type === "success") unasked.delete(event.query.queryHash);
    if (event.action.type !== "error") return;
    unasked.delete(event.query.queryHash);
    // A refused or failed ask must not leave the kept answer on screen.
    event.query.setState({ data: undefined, dataUpdatedAt: 0 });
  });
  if (unasked.size === 0) unsubscribe();
}

/**
 * Removes the tab's kept answers and keeps nothing more until the page goes
 * away. Called as the tab leaves its account: sign-out, an ended session, the
 * start or end of a view as someone else.
 */
export function forgetKept(storage: Storage = sessionStorage) {
  forgotten = true;
  storage.removeItem(KEPT_KEY);
}

function write(client: QueryClient, storage: Storage, now: number) {
  const me = client.getQueryData(meQuery.queryKey);
  // A cleared client has signed out: what was kept goes with it.
  if (forgotten || me === undefined) {
    storage.removeItem(KEPT_KEY);
    return;
  }
  const queries = dehydrate(client, {
    shouldDehydrateQuery: keepable,
    shouldDehydrateMutation: () => false,
  }).queries.sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
  // When the tab's storage is full, the oldest answers go first.
  while (queries.length > 0) {
    const kept: Kept = {
      owner: ownerOf(me),
      build: BUILD,
      saved_at: now,
      state: { mutations: [], queries },
    };
    try {
      storage.setItem(KEPT_KEY, JSON.stringify(kept));
      return;
    } catch {
      queries.pop();
    }
  }
  storage.removeItem(KEPT_KEY);
}

/**
 * Keeps the client's answers in the tab from now on: after each change, at
 * most once a second, and once more as the page goes away. Returns a stop.
 */
export function keepAnswers(
  client: QueryClient,
  storage: Storage = sessionStorage,
) {
  forgotten = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    write(client, storage, Date.now());
  };
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" && event.type !== "removed") return;
    timer ??= setTimeout(flush, WRITE_AFTER_MS);
  });
  window.addEventListener("pagehide", flush);
  return () => {
    unsubscribe();
    clearTimeout(timer);
    window.removeEventListener("pagehide", flush);
  };
}
