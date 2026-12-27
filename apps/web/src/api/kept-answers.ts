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
import { applyFreshWindow, cacheQuery } from "./answer-cache";
import { forgetEarlyReads } from "../pages/early-read";
import { endLastView, forgetLastView, LAST_VIEW_KEY } from "../pages/last-view";
import { onReader } from "./reader";

/**
 * A tab keeps its answers across a reload. Each answer is keyed as its screen
 * asked it, filter values included, so every page and filter combination is
 * kept on its own. The answers sit in this tab's sessionStorage, so no other
 * tab reads them. They come back only for the account that kept them,
 * checked against the document's own `/api/v1/me` before anything renders
 * (the HTML's head preloads it, index.html), so a view as someone else, which
 * loads a new document, never shows a previous account's answers. A sign-in
 * as another person from another tab after the head was read is caught at
 * the next reload; a sign-out, at the next 401. Every answer names whom it
 * was read for, and a tab keeps answers for one reader only: a second reader,
 * as when a view as another person starts or ends in another tab of the same
 * session, makes it forget all it kept until the page goes away, so nothing
 * read as one person is kept under another. When the version (`/api/v1/cache`) is the one they were
 * read under, an answer inside the project's fresh window is shown without
 * asking the api; otherwise every answer is shown and asked again. Sign-out,
 * an ended session and the start or end of a view remove them
 * (`forgetKept`).
 */
export const KEPT_KEY = "mb-kept-answers";

/** An answer read longer ago than this is not put back. */
export const KEPT_FOR_MS = 60 * 60 * 1000;

/** Writes wait this long after a change, so a burst of answers writes once. */
const WRITE_AFTER_MS = 1000;
// After that, the write waits for a quiet moment, no longer than this: a
// page of many charts is still drawing a second after its answers land.
const IDLE_WAIT_MS = 2000;

/**
 * Queries never kept: whom the tab views as and the version must always be
 * asked afresh, and the admin screens' people, access, audit and team
 * curation (`neverKept`) are not worth a reload's speed. What was sent is
 * asked again too, since it is read before something is sent a second time. The Secrets page's
 * names and hints never reach storage (secrets screen spec, S8). A project's
 * font files would fill the tab's storage, and the browser keeps them itself.
 */
const NEVER_KEPT = new Set([
  "answer-cache",
  "viewing-as",
  "access",
  "ai-spending",
  "alert-recipient-directory",
  "audit",
  "own-fonts",
  "own-work",
  "people",
  "requests",
  "secrets",
  "sent",
  "service-accounts",
]);

/** Set once the tab leaves its account: nothing is kept after that. */
let forgotten = false;

/** Whom the tab's answers were read for, once one has said. */
let reader: string | undefined;

type Kept = {
  owner: string;
  build: string;
  /** The version the answers were read under; null when it was not known. */
  version: string | null;
  /**
   * Answers whose query sets a window of its own: put back, they are asked
   * again, since the project's window is the only one a restore honours.
   */
  own_window: string[];
  saved_at: number;
  state: DehydratedState;
};

/**
 * The account a kept answer belongs to, with the access it had: a new access
 * version drops what was kept for the old one (`boot.ts` reads the same).
 */
export function ownerOf(me: Account) {
  return `${me.kind}:${me.id}:${me.access_version}`;
}

/**
 * The build these answers were read by. In a production build the module's
 * own address carries its content hash, so a new release starts empty
 * instead of handing old shapes to new code.
 */
const BUILD = import.meta.url;

/** The one wrapper the stored JSON uses: a Map's entries. */
const MAP = "__mb_map__";

class NotKeepable extends Error {}

/**
 * The answer as JSON can carry it: plain values, arrays, plain objects and
 * Maps, which a page read holds. An object property that is undefined is
 * left out, as JSON does. Anything else (a Date, a class, an error) throws:
 * that answer is not kept.
 */
export function encode(value: unknown, depth = 0): unknown {
  if (depth > 64) throw new NotKeepable();
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new NotKeepable();
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => encode(item, depth + 1));
  if (value instanceof Map)
    return {
      [MAP]: [...(value as Map<unknown, unknown>)].map(([key, item]) => [
        encode(key, depth + 1),
        encode(item, depth + 1),
      ]),
    };
  if (typeof value !== "object") throw new NotKeepable();
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new NotKeepable();
  if (Object.hasOwn(value, MAP)) throw new NotKeepable();
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, encode(item, depth + 1)]),
  );
}

/** The answer back from its stored JSON; throws on anything encode never writes. */
export function decode(value: unknown, depth = 0): unknown {
  if (depth > 64) throw new NotKeepable();
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new NotKeepable();
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => decode(item, depth + 1));
  if (typeof value !== "object") throw new NotKeepable();
  const entries = Object.entries(value);
  if (Object.hasOwn(value, MAP)) {
    const pairs: unknown = Reflect.get(value, MAP);
    if (entries.length !== 1 || !Array.isArray(pairs)) throw new NotKeepable();
    return new Map(
      pairs.map((pair: unknown) => {
        if (!Array.isArray(pair) || pair.length !== 2) throw new NotKeepable();
        return [decode(pair[0], depth + 1), decode(pair[1], depth + 1)];
      }),
    );
  }
  return Object.fromEntries(
    entries.map(([key, item]) => [key, decode(item, depth + 1)]),
  );
}

function neverKept(key: readonly unknown[]) {
  const [head, part] = key;
  return (
    typeof head === "string" &&
    (NEVER_KEPT.has(head) ||
      // Under curation the person's own home is a reader's screen; the rest
      // is the admin's editing of every team's, which must show what is
      // stored now.
      (head === "curation" && part !== "home"))
  );
}

/**
 * The answer's stored form, or undefined when it is not kept. A query has its
 * own say as `meta: { keep: (data) => boolean }`: a page read is kept only
 * once it has read everything.
 */
function storedForm(query: Query): unknown {
  if (
    query.state.status !== "success" ||
    // A query read with staleTime "static" is never asked again once it has
    // data, so putting it back would skip the api. client.query() leaves its
    // staleTime on the query, though not in its type.
    Reflect.get(query.options, "staleTime") === "static" ||
    query.isStatic() ||
    neverKept(query.queryKey)
  )
    return undefined;
  const keep = query.meta?.keep as ((data: unknown) => unknown) | undefined;
  if (typeof keep === "function" && keep(query.state.data) !== true)
    return undefined;
  try {
    return encode(query.state.data);
  } catch {
    return undefined;
  }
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
    (typeof kept.version === "string" || kept.version === null) &&
    Array.isArray(kept.own_window) &&
    kept.own_window.every((hash) => typeof hash === "string") &&
    typeof kept.saved_at === "number" &&
    now - kept.saved_at <= KEPT_FOR_MS &&
    Array.isArray(kept.state?.queries)
  )
    return kept as Kept;
  storage.removeItem(KEPT_KEY);
  return null;
}

type Restored = DehydratedState["queries"][number];

/** A stored query as it was kept, checked again: storage is not trusted. */
function restorable(query: Restored, now: number): Restored | null {
  if (
    !Array.isArray(query.queryKey) ||
    query.queryHash !== hashKey(query.queryKey) ||
    query.queryHash === hashKey(meQuery.queryKey) ||
    neverKept(query.queryKey) ||
    query.state.status !== "success" ||
    !(now - query.state.dataUpdatedAt <= KEPT_FOR_MS)
  )
    return null;
  try {
    return {
      ...query,
      state: { ...query.state, data: decode(query.state.data) },
    };
  } catch {
    return null;
  }
}

/**
 * Puts the tab's kept answers back into `client` when the signed-in account
 * is the one that kept them. Asks `/api/v1/me` and `/api/v1/cache` first,
 * and only when there is something to put back, so a tab with nothing kept
 * renders as before. Under the same version, an answer read inside the fresh
 * window is shown without asking; under another or an unknown version,
 * every answer put back is marked stale, so its screen asks again. When an
 * ask fails, the answer put back is dropped rather than shown beside the
 * error. Returns the version the tab now reads under.
 */
export async function restoreKept(
  client: QueryClient,
  storage: Storage = sessionStorage,
  now = Date.now(),
): Promise<string | null> {
  const kept = read(storage, now);
  if (kept === null) return null;
  const [me, cache] = await Promise.allSettled([
    client.query(meQuery),
    client.query(cacheQuery),
  ]);
  if (me.status === "rejected" || ownerOf(me.value) !== kept.owner) {
    storage.removeItem(KEPT_KEY);
    // The screen drawn from them goes too (pages/last-view.ts), and so does
    // a layer the boot script painted before the account or its access moved.
    storage.removeItem(LAST_VIEW_KEY);
    endLastView();
    return null;
  }
  const version = cache.status === "fulfilled" ? cache.value.version : null;
  if (cache.status === "fulfilled")
    applyFreshWindow(client, cache.value.fresh_seconds);
  const restored = kept.state.queries.flatMap((query) => {
    const checked = restorable(query, now);
    return checked === null ? [] : [checked];
  });
  hydrate(client, { mutations: [], queries: restored });
  const unasked = new Set(restored.map((query) => query.queryHash));
  const sameVersion = version !== null && version === kept.version;
  const ownWindow = new Set(kept.own_window);
  await client.invalidateQueries({
    predicate: (query) =>
      unasked.has(query.queryHash) &&
      (!sameVersion || ownWindow.has(query.queryHash)),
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
  return version;
}

/**
 * Takes a fresh profile, as saving the theme answers it, into the tab's
 * account. The tab keeps the access version it started with, so whatever it
 * keeps stays under the access it was read with; a profile whose access has
 * moved since makes the tab forget all it kept, as at sign-out.
 */
export function takeProfile(
  client: QueryClient,
  person: Account,
  storage: Storage = sessionStorage,
) {
  const held = client.getQueryData(meQuery.queryKey);
  if (held !== undefined && held.access_version !== person.access_version)
    forgetKept(storage);
  client.setQueryData(
    meQuery.queryKey,
    held === undefined
      ? person
      : { ...person, access_version: held.access_version },
  );
}

/**
 * Removes the tab's kept answers and keeps nothing more until the page goes
 * away. Called as the tab leaves its account: sign-out, an ended session, the
 * start or end of a view as someone else.
 */
export function forgetKept(storage: Storage = sessionStorage) {
  forgotten = true;
  storage.removeItem(KEPT_KEY);
  // The reads this browser would start early go with them, and the screen
  // painted from them.
  forgetEarlyReads();
  forgetLastView(storage);
}

function write(client: QueryClient, storage: Storage, now: number) {
  const me = client.getQueryData(meQuery.queryKey);
  // A cleared client has signed out: what was kept goes with it. Answers
  // read for someone other than the account they would be kept under are
  // not kept for it.
  if (forgotten || me === undefined) {
    storage.removeItem(KEPT_KEY);
    return;
  }
  if (reader !== undefined && reader !== ownerOf(me)) {
    forgetKept(storage);
    return;
  }
  const stored = new Map<string, unknown>();
  const window: unknown = client.getDefaultOptions().queries?.staleTime;
  const ownWindow: string[] = [];
  const queries = dehydrate(client, {
    shouldDehydrateQuery: (query) => {
      const form = storedForm(query);
      if (form === undefined) return false;
      stored.set(query.queryHash, form);
      // A window given as a function, as a page read's is, counts as what it
      // gives for this answer now.
      const own: unknown = Reflect.get(query.options, "staleTime");
      const resolved: unknown =
        typeof own === "function"
          ? (own as (query: Query) => unknown)(query)
          : own;
      if (resolved !== window) ownWindow.push(query.queryHash);
      return true;
    },
    shouldDehydrateMutation: () => false,
  })
    .queries.map((query) => ({
      ...query,
      state: { ...query.state, data: stored.get(query.queryHash) },
    }))
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
  const version = client.getQueryData(cacheQuery.queryKey)?.version ?? null;
  // When the tab's storage is full, the oldest answers go first.
  while (queries.length > 0) {
    const kept: Kept = {
      owner: ownerOf(me),
      build: BUILD,
      version,
      own_window: ownWindow,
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
 * most once a second, and as the page goes away unless nothing has changed
 * since the last write. Returns a stop.
 */
export function keepAnswers(
  client: QueryClient,
  storage: Storage = sessionStorage,
) {
  forgotten = false;
  reader = undefined;
  // A second reader, or one the tab's account is not: what this tab holds
  // is not that account's alone, so none of it is kept.
  const stopReading = onReader((seen) => {
    reader ??= seen;
    const me = client.getQueryData(meQuery.queryKey);
    if (seen !== reader || (me !== undefined && seen !== ownerOf(me)))
      forgetKept(storage);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idle: number | undefined;
  // Whether the client holds anything not yet written since keeping began.
  let unwritten = true;
  const flush = () => {
    clearTimeout(timer);
    if (idle !== undefined) cancelIdleCallback(idle);
    timer = undefined;
    idle = undefined;
    unwritten = false;
    write(client, storage, Date.now());
  };
  const soon = () => {
    if (typeof requestIdleCallback === "function")
      idle = requestIdleCallback(flush, { timeout: IDLE_WAIT_MS });
    else flush();
  };
  // As the page goes away, only what is not yet written: writing the same
  // answers again would hold up the next page's start, a reload's above all.
  const leave = () => {
    if (unwritten) flush();
  };
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" && event.type !== "removed") return;
    unwritten = true;
    timer ??= setTimeout(soon, WRITE_AFTER_MS);
  });
  window.addEventListener("pagehide", leave);
  return () => {
    unsubscribe();
    stopReading();
    clearTimeout(timer);
    if (idle !== undefined) cancelIdleCallback(idle);
    window.removeEventListener("pagehide", leave);
  };
}
