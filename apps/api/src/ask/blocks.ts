import type { PageCatalog } from "../access/page-catalog.js";
import { questionsOf } from "../services/page-about.js";
import { blockRefs, type SeenBlock } from "../services/search-blocks.js";
import { blockKind, blockLabel } from "../services/space-blocks.js";
import type { FieldNode, ListBlock } from "./list.js";

// The blocks of the list, from the blocks finding says this reader gets
// (`readerBlocks`): what each is called, asks and measures, and what it can be
// split and narrowed by.

type Split = { rows: string; button?: string; label?: string };

export function listBlocks(
  seen: readonly SeenBlock[],
  pages: Pick<PageCatalog, "pages" | "shell">,
  fields: ReadonlyMap<string, FieldNode>,
): ListBlock[] {
  const dimensions = new Map(
    pages.shell.filters.flatMap((each) =>
      each.dimension ? [[each.name, each.dimension] as const] : [],
    ),
  );
  const filters = new Map(
    pages.pages.map((page) => [
      page.path,
      page.filters.flatMap((name) => dimensions.get(name) ?? []),
    ]),
  );
  const labelOf = (field: string) => {
    const node = fields.get(field);
    return node === undefined || node.hidden || node.tags.length > 0
      ? undefined
      : node.label;
  };
  return seen.map(({ page, place, section, block }) => {
    const inputs = Object.values(block)[0] ?? {};
    const refs = blockRefs(block);
    const splits = (inputs.splits ?? []) as readonly Split[];
    return {
      page: { path: page.path, title: page.title },
      place,
      section,
      name: blockLabel(block, page.title, section),
      kind: blockKind(block),
      questions: questionsOf(inputs.about),
      metrics: [...refs.metrics],
      splitBy: [
        ...new Set([...refs.fields].flatMap((each) => labelOf(each) ?? [])),
      ],
      choices: splits.flatMap(({ rows, button, label }) => {
        const held = labelOf(rows);
        return held === undefined
          ? []
          : [{ label: button ?? label ?? held, field: rows, splitLabel: held }];
      }),
      buttons: splits.map(({ rows }) => rows),
      filters: filters.get(page.path) ?? [],
    };
  });
}
