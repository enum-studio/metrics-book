import type { PageCatalog } from "../access/page-catalog.js";
import { opensOf } from "../services/block-opens.js";
import { withoutWords } from "../services/block-about.js";
import { questionsOf } from "../services/page-about.js";
import { blockRefs, type SeenBlock } from "../services/search-blocks.js";
import { addressKey, blockKind, blockLabel } from "../services/space-blocks.js";
import type { FieldNode, ListBlock } from "./list.js";

// The blocks of the list, from the blocks finding says this reader gets
// (`readerBlocks`): what each is called, asks and measures, and what it can be
// split and narrowed by. A block that also shows a number withheld from this
// reader keeps its place and loses its author's words, which may be about that
// number: they are on the reader's page, and need not go to a provider.

type Split = { rows: string; button?: string; label?: string };

export function listBlocks(
  seen: readonly SeenBlock[],
  pages: Pick<PageCatalog, "pages" | "shell">,
  fields: ReadonlyMap<string, FieldNode>,
  withheld: (metric: string) => boolean = () => false,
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
    const quiet = [...refs.metrics].some(withheld);
    const splits = (inputs.splits ?? []) as readonly Split[];
    return {
      page: { path: page.path, title: page.title },
      place,
      key: addressKey(block),
      section,
      name: blockLabel(
        quiet ? withoutWords(block) : block,
        page.title,
        section,
      ),
      kind: blockKind(block),
      questions: quiet ? [] : questionsOf(inputs.about),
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
            label: quiet ? held : (button ?? label ?? held),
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
