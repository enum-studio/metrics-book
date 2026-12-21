import type { Page } from "../data";

/**
 * The code a page's blocks draw with that the app loads on first use: the
 * line chart and the Markdown renderer. A block asks for it only once its data
 * has arrived, which puts one more round trip after the data. The page's
 * definition already says which blocks it has, so the code starts loading as
 * soon as the definition arrives, beside the page's read.
 */
export const loadLine = () => import("../../charts/line");
export const loadMarkdown = () => import("../../catalog/markdown/markdown");

export type Renderer = "line" | "markdown" | "custom";

/**
 * Which first-use code a block, as its page definition gives it, draws
 * with. boot.ts holds a copy, as it imports nothing: renderers.test.ts holds
 * the two equal.
 */
export function renderersOf(block: object): Renderer[] {
  // A block with `draw` draws its marks with the custom block's code
  // (pages/content.tsx), whatever its name; a table keeps its own around them.
  const drawn = Object.values(block).some(
    (inputs: unknown) =>
      typeof inputs === "object" &&
      inputs !== null &&
      Reflect.get(inputs, "draw") !== undefined,
  );
  if (drawn || "custom" in block) return ["custom"];
  if ("trend" in block) return ["line"];
  if ("kpi_tiles" in block) {
    const inputs: unknown = Reflect.get(block, "kpi_tiles");
    return typeof inputs === "object" &&
      inputs !== null &&
      !Array.isArray(inputs) &&
      Reflect.get(inputs, "sparkline") === true
      ? ["line"]
      : [];
  }
  if ("prose" in block || "metric_card" in block) return ["markdown"];
  return [];
}

/** Starts loading the renderers a page's blocks will draw with. */
export function preloadRenderers(
  page: Pick<Page, "sections">,
  load: Record<"line" | "markdown", () => Promise<unknown>> = {
    line: loadLine,
    markdown: loadMarkdown,
  },
) {
  // Only a head start: a definition it cannot read leaves each block to load
  // its own renderer, as before.
  try {
    const wanted = new Set(
      page.sections.flatMap((section) => section.blocks.flatMap(renderersOf)),
    );
    for (const each of wanted)
      // A custom block loads its own frame (blocks/registry.ts). A failed
      // preload is asked again when the block draws, which reports it.
      if (each !== "custom") void load[each]().catch(() => undefined);
  } catch {
    return;
  }
}
