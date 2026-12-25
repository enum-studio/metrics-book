import type { CatalogPage } from "../access/page-catalog.js";

// A question may need one press (docs/specs/2026-12-23-questions-on-blocks.md,
// T4): `opens:` names a split of a table's rows. Only the block as the page
// serves it to this reader says what may be named: a split they are not offered
// is never said.

type Block = CatalogPage["sections"][number]["blocks"][number];

export type Opens = {
  split: string;
  /** The name the choice goes by in `filters` and the page's address. */
  key: string;
};

/** The press for a split, where this block offers it. */
export function opensOf(
  block: Block,
  split: string | undefined,
): Opens | undefined {
  const key = block.table?.split_key;
  return split !== undefined &&
    typeof key === "string" &&
    block.table?.splits?.some(({ rows }) => rows === split) === true
    ? { split, key }
    : undefined;
}

/**
 * The block's questions in order, each with its press; none when no question
 * has one, so there is nothing to tell apart.
 */
export function openingAsks(block: Block) {
  const asks = (Object.values(block)[0]?.about ?? [])
    .flat()
    .flatMap(({ section, origin, text, opens }) =>
      section === "question" && origin === "core"
        ? [{ text, opens: opensOf(block, opens?.split) }]
        : [],
    );
  return asks.some(({ opens }) => opens !== undefined) ? asks : [];
}
