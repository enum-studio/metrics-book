import { hashKey, type QueryClient } from "@tanstack/react-query";
import { defaultParseSearch } from "@tanstack/react-router";
import { noEntity } from "@metrics-book/charts/page-queries";
import { freshWindow } from "../api/answer-cache";
import { openedHere } from "../api/client";
import { meQuery } from "../shell/theme";
import { pathOn, uiOf } from "../shell/ui";
import { viewingQuery } from "../shell/viewing";
import { pagesSearch } from "../url-state";
import { pageQuery, shellQuery, type Shell } from "./data";
import {
  filtersOf,
  openFilters,
  readFilters,
  blockChoices,
  type FilterSearch,
} from "./filters";
import { pageReadQuery } from "./page-read";
import {
  holdRead,
  hoverOf,
  leaveHover,
  readDefinitionAhead,
  stopReadAhead,
  yieldToRead,
  type Hover,
  type ReadAhead,
} from "./prefetch";
import { arrivalSearch, readShared } from "./shared-filters";
import { personViewer } from "./viewer";

/**
 * Reads a page's data once the pointer has rested on a link to it, so a click
 * finds it on its way or already here (docs/decisions/page_prefetch.md): the
 * page's definition, then the read that definition asks for. The router loads
 * the page's code on the same hover.
 *
 * The read gives way to everything else: it waits until the tab asks for
 * nothing, only one runs at a time, and it stops when the pointer leaves
 * without a click. The api holds it to half of the person's read allowance.
 */

/** The pointer crosses links on its way; one it means to click it rests on. */
export const REST_MS = 120;
/** How often a resting pointer looks again while the tab is still loading. */
const LOOK_AGAIN_MS = 100;

const PAGES = "/pages/";

/** Starts listening; the app calls it once. Returns how to stop. */
export function prefetchOnRest(
  client: QueryClient,
  root: Document = document,
): () => void {
  let resting: {
    link: HTMLAnchorElement;
    timer: number;
    hover?: Hover;
  } | null = null;

  const leave = () => {
    if (resting === null) return;
    clearTimeout(resting.timer);
    if (resting.hover !== undefined) leaveHover(client, resting.hover);
    resting = null;
  };

  const look = () => {
    const now = resting;
    if (now === null) return;
    // Whatever the tab is loading goes first.
    if (client.isFetching() > 0) {
      now.timer = window.setTimeout(look, LOOK_AGAIN_MS);
      return;
    }
    const target = targetOf(client, now.link);
    if (target === undefined) return;
    const hover = hoverOf(client, target.path);
    now.hover = hover;
    void readDefinitionAhead(hover, () => {
      const ahead = pageQuery(target.path);
      return client.query({
        ...ahead,
        meta: { ...ahead.meta, prefetch: true },
      });
    }).then(() => {
      // Left, or clicked: an open page sends its own read.
      if (resting === now) startRead(client, hover, target);
    });
  };

  const over = (event: PointerEvent) => {
    const link = linkOf(event.target);
    if (link === resting?.link) return;
    leave();
    // A touch has no hover: its press is the click.
    if (link === undefined || event.pointerType === "touch") return;
    resting = { link, timer: window.setTimeout(look, REST_MS) };
  };
  const out = (event: PointerEvent) => {
    const { relatedTarget } = event;
    if (relatedTarget instanceof Node && resting?.link.contains(relatedTarget))
      return;
    leave();
  };
  const click = (event: MouseEvent) => {
    if (resting === null || linkOf(event.target) !== resting.link) return;
    // Another tab opens the page for itself.
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      resting.link.target === "_blank"
    )
      return;
    if (resting.hover !== undefined) resting.hover.wanted = true;
    clearTimeout(resting.timer);
    resting = null;
  };
  root.addEventListener("pointerover", over, { passive: true });
  root.addEventListener("pointerout", out, { passive: true });
  root.addEventListener("click", click, { capture: true });
  return () => {
    leave();
    root.removeEventListener("pointerover", over);
    root.removeEventListener("pointerout", out);
    root.removeEventListener("click", click, { capture: true });
  };
}

const linkOf = (target: EventTarget | null): HTMLAnchorElement | undefined => {
  const link =
    target instanceof Element
      ? target.closest<HTMLAnchorElement>(`a[href^="${PAGES}"]`)
      : null;
  return link ?? undefined;
};

const savesData = () => {
  const connection: unknown = Reflect.get(navigator, "connection");
  return (
    typeof connection === "object" &&
    connection !== null &&
    Reflect.get(connection, "saveData") === true
  );
};

type Target = {
  path: string;
  person: string;
  shell: Shell;
  address: FilterSearch;
};

/** The page a link opens, when it may be read ahead at all. */
function targetOf(
  client: QueryClient,
  link: HTMLAnchorElement,
): Target | undefined {
  // A document another site opened reads only what it shows.
  if (savesData() || document.visibilityState !== "visible" || !openedHere())
    return undefined;
  const url = new URL(link.href, location.href);
  if (url.pathname === location.pathname) return undefined;
  const me = client.getQueryData(meQuery.queryKey);
  const shell = client.getQueryData(shellQuery.queryKey);
  if (
    me?.kind !== "person" ||
    // A person's own sign-in only, never a view as someone else.
    client.getQueryData(viewingQuery.queryKey) !== null ||
    shell === undefined ||
    !pathOn(uiOf(shell), url.pathname)
  )
    return undefined;
  const address = pagesSearch(defaultParseSearch(url.search));
  if (address["export"] !== undefined) return undefined;
  try {
    const path = decodeURIComponent(url.pathname.slice(PAGES.length));
    return path === "" ? undefined : { path, person: me.id, shell, address };
  } catch {
    return undefined;
  }
}

/** Sends the read the page will send: the same person, filters and entity. */
function startRead(
  client: QueryClient,
  hover: Hover,
  { path, person, shell, address }: Target,
) {
  const page = client.getQueryData(pageQuery(path).queryKey);
  if (page === undefined || hover.read !== undefined) return;
  // An entity page at its own path, products/[product], has no entity to read.
  if (noEntity(page.parameter)) return;
  // The filters the page will arrive with (use-filters.ts).
  const declared = filtersOf(shell, page);
  const search =
    arrivalSearch(address, declared, readShared(person)) ?? address;
  // With a needed filter open the page offers its values and reads nothing.
  if (openFilters(declared, search).length > 0) return;
  const filters = { ...readFilters(declared, search), ...blockChoices(search) };
  const parameter = page.parameter?.value ?? null;
  const options = pageReadQuery(path, filters, parameter, personViewer(person));
  const hash = hashKey(options.queryKey);
  const query = client.getQueryCache().get(hash);
  // The tab has the answer already, so a click would not read either.
  if (query?.state.data !== undefined && !query.isStaleByTime(freshWindow()))
    return;
  yieldToRead(client, hash);
  const read: ReadAhead = {
    name: crypto.randomUUID(),
    key: options.queryKey,
    hash,
    filters,
    parameter,
    answered: false,
  };
  hover.read = read;
  holdRead(read);
  read.settled = client
    .query({ ...options, meta: { ...options.meta, prefetch: true } })
    .catch(() => {
      // Silent: the page reads for itself if the person clicks.
      if (hover.read === read) stopReadAhead(client, hover);
    });
}
