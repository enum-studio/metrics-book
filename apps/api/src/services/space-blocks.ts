import { createHash } from "node:crypto";
import type { CatalogPage } from "../access/page-catalog.js";

/**
 * Finding a block a person put in their space again
 * (docs/specs/2026-12-10-your-space.md, Y3). A block is named by its place on
 * the page as the reader sees it, `<section>.<block>`, which moves when the
 * page is edited and differs between readers. Its key is what the block is:
 * its kind and the metrics, what each is limited to, datasets and columns it
 * reads, and for a custom block the settings its script draws from. Titles,
 * questions, hints, widths and how a block is drawn are left out, so a renamed
 * or redrawn tile is still the same tile.
 */

export type PageSections = CatalogPage["sections"];
type Block = PageSections[number]["blocks"][number];

/**
 * Blocks about the person reading the page, an app's view among them: never put
 * in a space.
 */
export const MEMBER_BLOCKS = new Set(["alerts", "app", "records"]);

/** A place as the page read names a block. */
export const PLACE = /^[0-9]{1,4}[.][0-9]{1,4}$/u;

const refOf = (entry: unknown): string | null => {
  if (typeof entry === "string") return entry;
  if (typeof entry !== "object" || entry === null) return null;
  const value = entry as Record<string, unknown>;
  if (typeof value.metric === "string") {
    const metric = `${typeof value.dataset === "string" ? value.dataset : ""}.${value.metric}`;
    // Limited to other values it is another number, whatever its label.
    return Array.isArray(value.where)
      ? `${metric}:${canonical(
          (value.where as { field: string; values: unknown[] }[]).map(
            ({ field, values }) => [field, values],
          ),
        )}`
      : metric;
  }
  if (typeof value.dimension === "string")
    return `dimension:${value.dimension}`;
  if (typeof value.record === "string") return `record:${value.record}`;
  return null;
};

/** JSON with its object keys sorted, so the same definition gives the same text. */
const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : typeof value === "object" && value !== null
      ? `{${Object.keys(value)
          .sort()
          .map(
            (key) =>
              `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
          )
          .join(",")}}`
      : JSON.stringify(value);

const COSMETIC = new Set([
  "title",
  "about",
  "template",
  // A custom block's settings are what it is, and are keyed below.
  "settings",
  "width",
  "draw",
  "exports",
  "subtitle",
  "hint",
  "hint_metrics",
]);

/** What a block is, as 64 hex characters. */
export function blockKey(block: Block): string {
  const [kind = "", inputs = {}] = Object.entries(block)[0] ?? [];
  const columns = Array.isArray(inputs.columns)
    ? inputs.columns
    : inputs.columns === undefined
      ? []
      : [inputs.columns];
  // Elsewhere they only tune a drawing.
  const settings = kind === "custom" ? inputs.settings : undefined;
  const refs = [
    ...(inputs.datasets ?? []).map((dataset) => `dataset:${dataset}`),
    // A custom block's `metrics` only say which figures its script is told
    // of: leaving them out keeps every block saved before the key existed.
    ...[
      inputs.metric,
      ...(kind === "custom" ? [] : (inputs.metrics ?? [])),
      ...columns,
    ].map(refOf),
    // One script draws many blocks over the same datasets, told apart by these.
    ...(settings === undefined
      ? []
      : [`script:${canonical(inputs.script ?? null)}`]),
    ...(settings ?? []).map(
      ({ name, value }) => `setting:${name}:${canonical(value)}`,
    ),
  ].filter((ref): ref is string => ref !== null);
  // A block that names nothing, such as prose, is what its inputs say.
  const what =
    refs.length > 0
      ? [...new Set(refs)].sort()
      : canonical(
          Object.fromEntries(
            Object.entries(inputs).filter(([key]) => !COSMETIC.has(key)),
          ),
        );
  return createHash("sha256")
    .update(canonical([kind, what]))
    .digest("hex");
}

/**
 * The part of a block's key that an address and a search hit carry. It is a
 * hash of what the block names, so it is only ever made of the block as its
 * reader is sent it: a key of the whole block would let them test guesses
 * about a part they may not see.
 */
export const addressKey = (block: Block) => blockKey(block).slice(0, 12);

/** The block at a place, if there is one. */
export function blockAt(sections: PageSections, place: string) {
  if (!PLACE.test(place)) return undefined;
  const [section, block] = place.split(".").map(Number);
  return sections[section ?? -1]?.blocks[block ?? -1];
}

/** The block's kind, such as kpi_tiles. */
export const blockKind = (block: Block) => Object.keys(block)[0] ?? "";

/**
 * Where the block with this key is now: at its old place when it is still
 * there, else the first place with the key, else null.
 */
export function findBlock(
  sections: PageSections,
  place: string,
  key: string,
): string | null {
  const there = blockAt(sections, place);
  if (there !== undefined && blockKey(there) === key) return place;
  for (const [s, section] of sections.entries())
    for (const [b, block] of section.blocks.entries())
      if (blockKey(block) === key) return `${String(s)}.${String(b)}`;
  return null;
}

/** The words a block shows under in a space: its title, else its kind on its page. */
export function blockLabel(
  block: Block,
  pageTitle: string,
  sectionTitle?: string,
): string {
  const inputs = Object.values(block)[0] ?? {};
  const title = typeof inputs.title === "string" ? inputs.title.trim() : "";
  if (title !== "") return title.slice(0, 120);
  const section = sectionTitle?.trim() ?? "";
  if (section !== "") return section.slice(0, 120);
  const kind = blockKind(block)
    .replaceAll("_", " ")
    .replace(/^kpi\b/u, "KPI");
  return `${kind.charAt(0).toUpperCase()}${kind.slice(1)} on ${pageTitle}`.slice(
    0,
    120,
  );
}
