import type { QueryClient } from "@tanstack/react-query";
import { api, read } from "../api/client";
import type { FilterSearch } from "./filters";

/**
 * What the tab has read ahead of a click (docs/decisions/page_prefetch.md):
 * a page's definition, then its data, once the pointer has rested on a link
 * to it (hover-prefetch.ts). The api marks the rows of both, and
 * usage leaves them out until the page opens and says which it took.
 */

/** Names one read ahead of a click; the api's PREFETCH_HEADER. */
export const PREFETCH_HEADER = "X-Page-Prefetch";
/** An unclicked page is forgotten after this, inside the minute the api allows. */
export const PREFETCH_HELD_MS = 45_000;

export type ReadAhead = {
  /** The UUID the api knows it by. */
  name: string;
  key: readonly unknown[];
  hash: string;
  filters: FilterSearch;
  parameter: string | null;
  /** The answer is this read's, not one of the page's own that followed it. */
  answered: boolean;
  /** Settles with the read. */
  settled?: Promise<unknown>;
};
export type Hover = {
  path: string;
  /** The definition's UUID, and when its answer landed. */
  definition?: { name: string; landed?: number };
  /** Settles with the definition. */
  loading?: Promise<unknown>;
  read?: ReadAhead;
  /** The person clicked, or the page is open: its read is now a real one. */
  wanted: boolean;
};

const hovers = new Map<string, Hover>();
/** Reads a page is about to take, by hash: fresh until then, whatever the project's window. */
const held = new Map<string, number>();

const definitionKey = (path: string) => ["pages", "page", path] as const;

/** Forgets one query nothing on screen uses, and stops it if it still runs. */
function forget(client: QueryClient, queryKey: readonly unknown[]) {
  const query = client.getQueryCache().find({ queryKey, exact: true });
  if (query === undefined || query.getObserversCount() > 0) return;
  void client.cancelQueries({ queryKey, exact: true });
  client.removeQueries({ queryKey, exact: true });
}

/** The pointer left without a click: what has not landed stops. */
export function leaveHover(client: QueryClient, hover: Hover) {
  if (hover.wanted) return;
  if (hover.read !== undefined && !hover.read.answered)
    stopReadAhead(client, hover);
  if (hover.definition !== undefined && hover.definition.landed === undefined) {
    delete hover.definition;
    forget(client, definitionKey(hover.path));
  }
}

/** Stops a hover's data read, unless the person clicked. */
export function stopReadAhead(client: QueryClient, hover: Hover) {
  if (hover.read === undefined || hover.wanted) return;
  const { key, hash } = hover.read;
  delete hover.read;
  held.delete(hash);
  forget(client, key);
}

/** Stops every data read ahead but this one: a page's own read goes first. */
export function yieldToRead(client: QueryClient, hash: string) {
  for (const hover of hovers.values())
    if (hover.read !== undefined && hover.read.hash !== hash)
      stopReadAhead(client, hover);
}

/** The hover of a page's link, kept until it opens or a while has passed. */
export function hoverOf(client: QueryClient, path: string): Hover {
  const known = hovers.get(path);
  if (known !== undefined) return known;
  const hover: Hover = { path, wanted: false };
  hovers.set(path, hover);
  setTimeout(() => {
    if (hovers.get(path) !== hover) return;
    hovers.delete(path);
    if (hover.wanted) return;
    stopReadAhead(client, hover);
    // Opened later, the page loads its definition again and is counted by it.
    if (hover.definition !== undefined) forget(client, definitionKey(path));
  }, PREFETCH_HELD_MS);
  return hover;
}

/** The headers that mark a read ahead of a click. */
export const prefetchHeaders = (name: string) => ({ [PREFETCH_HEADER]: name });

/** Loads a page's definition ahead of a click, marked when it has to ask for it. */
export async function readDefinitionAhead(
  client: QueryClient,
  hover: Hover,
  load: () => Promise<unknown>,
): Promise<void> {
  const known = hover.definition;
  const loading = load().then(
    () => {
      const { definition } = hover;
      if (definition !== undefined && definition !== known)
        definition.landed = client.getQueryState(
          definitionKey(hover.path),
        )?.dataUpdatedAt;
    },
    () => {
      if (hover.definition !== known) delete hover.definition;
    },
  );
  hover.loading = loading;
  await loading;
}

/** The name a definition is asked for with, when a hover is what asks. */
export function nameDefinition(path: string): string | undefined {
  const hover = hovers.get(path);
  if (hover === undefined || hover.wanted) return undefined;
  hover.definition = { name: crypto.randomUUID() };
  return hover.definition.name;
}

/** The hover whose data read this is, while it is still one ahead of a click. */
export const hoverReading = (hash: string): Hover | undefined =>
  [...hovers.values()].find((hover) => hover.read?.hash === hash);

/** Holds a data read ahead as fresh until its page takes it. */
export function holdRead(read: ReadAhead) {
  held.set(read.hash, Date.now() + PREFETCH_HELD_MS);
}
/** Whether a read is one the tab holds for a page that is about to take it. */
export const holdsRead = (hash: string) => (held.get(hash) ?? 0) > Date.now();

/**
 * The page is open and has asked for its data: it takes what was read ahead
 * for exactly this read, and everything else read ahead stops. Once what it
 * took has landed the api hears that the page was opened, so the visit
 * counts. Nothing waits for that call, and a lost one is a visit uncounted.
 * Returns the data read it took.
 */
export function openedPage(
  client: QueryClient,
  path: string,
  hash: string,
): ReadAhead | undefined {
  for (const hover of [...hovers.values()])
    if (hover.path !== path) stopReadAhead(client, hover);
  const hover = hovers.get(path);
  if (hover === undefined) return undefined;
  hovers.delete(path);
  if (hover.read !== undefined && hover.read.hash !== hash) {
    hover.wanted = false;
    stopReadAhead(client, hover);
  }
  hover.wanted = true;
  const taken = hover.read;
  // A render that mounts twice still takes it once.
  if (taken !== undefined) held.set(hash, Date.now() + 1_000);
  void report(client, hover, taken);
  return taken;
}

async function report(
  client: QueryClient,
  hover: Hover,
  taken: ReadAhead | undefined,
) {
  await Promise.allSettled([hover.loading, taken?.settled]);
  const { definition } = hover;
  // A definition the page loaded again for itself is counted by that load.
  const state = client.getQueryState(definitionKey(hover.path));
  const kept =
    definition?.landed !== undefined &&
    state?.fetchStatus === "idle" &&
    state.dataUpdatedAt === definition.landed;
  if (!kept && taken?.answered !== true) return;
  await read(
    api.POST("/api/v1/pages/{path}/opened", {
      params: { path: { path: hover.path } },
      body: {
        ...(kept && { definition: definition.name }),
        ...(taken?.answered === true && {
          read: {
            prefetch: taken.name,
            ...(Object.keys(taken.filters).length > 0 && {
              filters: taken.filters,
            }),
            ...(taken.parameter !== null && { parameter: taken.parameter }),
          },
        }),
      },
      keepalive: true,
    }),
  ).catch(() => undefined);
}

/** For tests: a tab that has read nothing ahead. */
export function forgetHovers() {
  hovers.clear();
  held.clear();
}
