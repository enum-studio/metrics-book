import type { PageCatalog } from "../access/page-catalog.js";
import { opensOf } from "../services/block-opens.js";
import { questionsOf } from "../services/page-about.js";
import { blockRefs, type SeenBlock } from "../services/search-blocks.js";
import { addressKey, blockKind, blockLabel } from "../services/space-blocks.js";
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
      key: addressKey(block),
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
        if (held === undefined) return [];
        const opens = opensOf(block, rows);
        return [
          {
            label: button ?? label ?? held,
            field: rows,
            splitLabel: held,
            ...(opens && { opens }),
          },
        ];
      }),
      buttons: splits.map(({ rows }) => rows),
      filters: filters.get(page.path) ?? [],
    };
  });
}
