import type { QueryClient } from "@tanstack/react-query";

/**
 * Whether the page has drawn. A block that draws after its data has arrived
 * marks itself with `data-custom-settled` until it has: a custom block's
 * frame, and a chart whose code loads lazily, from its loading state until
 * its chart's first render has finished.
 *
 * Every loading state also carries `data-loading`: the shared `Loading`
 * component, and a chart or custom frame until it has drawn. A page is pending
 * while one of its blocks shows one: code that loads late has no query to wait
 * for, and a picture draws one block, so no other block holds the page back.
 * The app around a page, which an export does not draw, is not counted, so the
 * reader's own page timing does not wait for it. When the
 * page runs out of time, the export renderer counts the rendered ones
 * and fails the export with `preview_block_not_drawn`, naming each such block
 * by its wrapper's `data-block-id` and `data-block`, rather than print it
 * loading. A loading state that is not rendered would not print.
 */
export function pageSettled(
  client: QueryClient,
): "pending" | "passed" | "failed" {
  const frames = [...document.querySelectorAll("[data-custom-settled]")].map(
    (frame) => frame.getAttribute("data-custom-settled"),
  );
  if (frames.includes("failed")) return "failed";
  if (frames.some((state) => state !== "passed")) return "pending";
  const queries = client
    .getQueryCache()
    .getAll()
    .filter(
      (query) => query.state.fetchStatus !== "idle" || !query.isDisabled(),
    );
  if (
    queries.some(
      ({ state, meta }) =>
        state.status === "error" && !saysWhy(meta?.says, state.error),
    )
  )
    return "failed";
  if (
    !queries.some(
      (query) => query.queryKey[0] === "pages" && query.queryKey[1] === "page",
    ) ||
    queries.some(
      (query) =>
        query.state.fetchStatus !== "idle" ||
        query.state.status === "pending" ||
        readOpen(query.queryKey, query.state.data),
    )
  )
    return "pending";
  return showsLoading() ? "pending" : "passed";
}

/** Whether a block shows a loading state, by the export renderer's own rule. */
const showsLoading = () =>
  [
    ...document.querySelectorAll(
      "[data-block] [data-loading], [data-block][data-loading]",
    ),
  ].some(
    // jsdom has no checkVisibility.
    (node) =>
      (node as { checkVisibility?: () => boolean }).checkVisibility?.() ?? true,
  );

/** Whether the block draws this error as its answer, by its query's `meta.says`. */
const saysWhy = (says: unknown, error: unknown) =>
  typeof says === "function" &&
  (says as (error: unknown) => unknown)(error) === true;

/**
 * Whether this is the page's read with its stream not yet ended: the page is
 * done only once the read's last line, or the line that stops it, has arrived.
 */
function readOpen(key: readonly unknown[], data: unknown) {
  return (
    key[0] === "pages" &&
    key[1] === "read" &&
    typeof data === "object" &&
    data !== null &&
    "phase" in data &&
    data.phase === "reading"
  );
}

/** Two paints let child blocks subscribe and charts draw before the marker appears. */
export function watchPageSettled(client: QueryClient): () => void {
  let generation = 0;
  let stopped = false;
  const update = () => {
    const current = ++generation;
    document.body.removeAttribute("data-page-settled");
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (stopped || current !== generation) return;
        if (document.fonts.status !== "loaded") {
          void document.fonts.ready.then(update);
          return;
        }
        const state = pageSettled(client);
        if (state !== "pending")
          document.body.setAttribute("data-page-settled", state);
      }),
    );
  };
  const unsubscribe = client.getQueryCache().subscribe(update);
  const observer = new MutationObserver(update);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["data-custom-settled", "data-loading"],
  });
  update();
  return () => {
    stopped = true;
    unsubscribe();
    observer.disconnect();
  };
}
