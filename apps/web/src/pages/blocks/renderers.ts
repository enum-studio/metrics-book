import type { Page } from "../data";

/**
 * The code a page's blocks draw with that the app loads on first use: the
 * line chart and the Markdown renderer. A block asks for it only once its data
 * has arrived, which puts one more round trip after the data. The page's
 * definition already says which blocks it has, so the code starts loading as
 * soon as the definition arrives, beside the page's read.
 */
export const loadLine = loadOnce(() => import("../../charts/line"));
export const loadMarkdown = loadOnce(
  () => import("../../catalog/markdown/markdown"),
);

/**
 * A module promise that says whether it has settled, as React's `use` reads
 * it: a renderer whose code has arrived draws in the same render, with no
 * fallback first. React shows nothing it has suspended on for at least 300 ms
 * after the last fallback, so a fallback for code that is already here holds
 * the page back by that much.
 */
type Loading<T> = Promise<T> & {
  status?: "pending" | "fulfilled" | "rejected";
  value?: T;
  reason?: unknown;
};

/** Loads a module once; a failed load is asked again at the next call. */
export function loadOnce<T>(load: () => Promise<T>): () => Promise<T> {
  let loading: Loading<T> | undefined;
  return () => {
    if (loading === undefined || loading.status === "rejected") {
      const next: Loading<T> = load();
      next.status = "pending";
      next.then(
        (value) => {
          next.status = "fulfilled";
          next.value = value;
        },
        (reason: unknown) => {
          next.status = "rejected";
          next.reason = reason;
        },
      );
      loading = next;
    }
    return loading;
  };
}

type Block = Page["sections"][number]["blocks"][number];

/** Which deferred renderers a block draws with as the page opens. */
export function renderersOf(block: Block): ("line" | "markdown")[] {
  if ("trend" in block) return ["line"];
  if ("kpi_tiles" in block) {
    const inputs = block.kpi_tiles;
    return typeof inputs === "object" &&
      inputs !== null &&
      !Array.isArray(inputs) &&
      inputs.sparkline === true
      ? ["line"]
      : [];
  }
  if ("prose" in block || "metric_card" in block) return ["markdown"];
  return [];
}

/**
 * Starts loading the renderers a page's blocks will draw with. Settles, never
 * failing, once each has loaded or failed.
 */
export function preloadRenderers(
  page: Pick<Page, "sections">,
  load: Record<"line" | "markdown", () => Promise<unknown>> = {
    line: loadLine,
    markdown: loadMarkdown,
  },
): Promise<void> {
  // Only a head start: a definition it cannot read leaves each block to load
  // its own renderer, as before.
  try {
    const wanted = new Set(
      page.sections.flatMap((section) => section.blocks.flatMap(renderersOf)),
    );
    return Promise.all(
      [...wanted].map((each) =>
        // A failed preload is asked again when the block draws, which reports it.
        load[each]().then(
          () => undefined,
          () => undefined,
        ),
      ),
    ).then(() => undefined);
  } catch {
    return Promise.resolve();
  }
}
