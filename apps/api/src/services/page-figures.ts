import { columnsOf, tableSortColumn } from "@metrics-book/charts/page-queries";
import type { Authorizer } from "../access/authorize.js";
import type { CatalogPage } from "../access/page-catalog.js";
import {
  decideTags,
  InvalidPolicyTag,
  maskingAudit,
  type MaskingAudit,
} from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import type { ReadPool } from "./catalog.js";
import { dimensionTags, invalidPolicyTagRefusal } from "./query-masking.js";
import { readSnapshot } from "./read-snapshot.js";
import { unavailable } from "./service-error.js";

type Sections = CatalogPage["sections"];
type Inputs = Sections[number]["blocks"][number][string];

/** The fields an entry of a block's metrics or columns is limited by. */
const fieldsOf = (entry: unknown): string[] =>
  typeof entry === "object" &&
  entry !== null &&
  "where" in entry &&
  Array.isArray(entry.where)
    ? entry.where.map((each: { field: string }) => each.field)
    : [];

const entriesOf = (inputs: Inputs): unknown[] => [
  ...(inputs.metrics ?? []),
  ...(Array.isArray(inputs.columns) ? inputs.columns : []),
];

/**
 * One block's inputs without its hidden figures. A table sorted by one opens
 * in its usual order: the sort names the figure's label.
 */
function withoutHidden(
  inputs: Inputs,
  shown: (entry: unknown) => boolean,
): Inputs {
  const { sort, direction, ...rest } = inputs;
  const columns = Array.isArray(inputs.columns) ? inputs.columns : [];
  const hidden = columnsOf({
    columns: columns.filter((entry) => !shown(entry)),
  });
  return {
    ...rest,
    ...(tableSortColumn(hidden, sort) === undefined && {
      ...(sort !== undefined && { sort }),
      ...(direction !== undefined && { direction }),
    }),
    ...(inputs.metrics && { metrics: inputs.metrics.filter(shown) }),
    ...(columns.length > 0 && { columns: columns.filter(shown) }),
  };
}

/**
 * The sections without the figures a page limits by a field this reader sees
 * masked. The page names the field and its values, as git wrote them, and a
 * query filtering on a masked field is refused, so neither the figure nor its
 * filter is sent: never the whole metric in its place. A block left with no
 * figure goes too, as a block over a dataset the reader may not see does.
 * Cerbos failing refuses the page. The query's own masking decides every
 * figure that is left (query-masking.ts).
 */
export async function readableFigures(
  deps: { pool: ReadPool; authorizer: Authorizer },
  principal: Principal,
  sections: Sections,
  readTags: (fields: readonly string[]) => ReturnType<typeof dimensionTags> = (
    fields,
  ) => readSnapshot(deps.pool, (db) => dimensionTags(db, fields)),
): Promise<{ sections: Sections; masking?: MaskingAudit }> {
  const fields = [
    ...new Set(
      sections.flatMap(({ blocks }) =>
        blocks.flatMap((block) =>
          Object.values(block).flatMap((inputs) =>
            entriesOf(inputs).flatMap(fieldsOf),
          ),
        ),
      ),
    ),
  ];
  if (fields.length === 0) return { sections };
  const tags = await readTags(fields);
  if (tags === null) return { sections };
  const found = fields.map((field) => ({ field, carried: tags.get(field) }));
  const decision = await decideTags(
    deps.authorizer,
    principal,
    found.flatMap(({ carried }) =>
      carried === undefined || carried.lineage
        ? []
        : [...carried.tags, ...carried.unfit],
    ),
  ).catch((error: unknown) => {
    throw error instanceof InvalidPolicyTag
      ? invalidPolicyTagRefusal(error)
      : unavailable(error);
  });
  const hidden = new Set(
    found.flatMap(({ field, carried }) =>
      carried === undefined ||
      carried.lineage ||
      [...carried.tags, ...carried.unfit].some((tag) =>
        decision.masked.has(tag),
      )
        ? [field]
        : [],
    ),
  );
  const masking = maskingAudit(decision);
  if (hidden.size === 0) return { sections, masking };
  const shown = (entry: unknown) =>
    !fieldsOf(entry).some((field) => hidden.has(field));
  return {
    masking,
    sections: sections.flatMap((section) => {
      const blocks = section.blocks.flatMap((block) => {
        if (
          Object.values(block).every((inputs) => entriesOf(inputs).every(shown))
        )
          return [block];
        const kept = Object.fromEntries(
          Object.entries(block).map(([kind, inputs]) => [
            kind,
            withoutHidden(inputs, shown),
          ]),
        );
        return Object.values(kept).some(
          ({ metrics, columns }) =>
            metrics?.length === 0 || columns?.length === 0,
        )
          ? []
          : [kept];
      });
      return blocks.length === 0 ? [] : [{ ...section, blocks }];
    }),
  };
}
