import type { CatalogPage } from "../access/page-catalog.js";

// What a block says of itself: its `title` and the questions of its `about:`
// (docs/specs/2026-12-23-questions-on-blocks.md, D4). The author wrote the
// words for the whole block, so a reader whose view leaves something out of it
// gets the block without them: nothing can tell which line is about the part
// that is gone. The block then goes by its section's title.

type Block = CatalogPage["sections"][number]["blocks"][number];

/** The sections without the questions of their blocks: paper and previews draw none. */
export const withoutAbout = <T extends { blocks: Block[] }>(
  sections: readonly T[],
): T[] =>
  sections.map((section) => ({
    ...section,
    blocks: section.blocks.map((block) =>
      Object.fromEntries(
        Object.entries(block).map(([kind, inputs]) => {
          const rest = { ...inputs };
          delete rest.about;
          return [kind, rest];
        }),
      ),
    ),
  }));

/** The block without its title and questions. */
export const withoutWords = (block: Block): Block =>
  Object.fromEntries(
    Object.entries(block).map(([kind, inputs]) => {
      const rest = { ...inputs };
      delete rest.title;
      delete rest.about;
      return [kind, rest];
    }),
  );
