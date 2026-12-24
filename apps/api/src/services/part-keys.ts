/*
 * What names a part's rows leaves the browser for an app (D17), and so does the
 * key a table's row opens one by (D8) or acts on (D5), with the columns an
 * action's fields start from. `mb check` holds the file to the tags the project
 * declares; this holds the answer to the tags the column carries now, which a run
 * may have added since the build.
 */
import type { Authorizer } from "../access/authorize.js";
import { decideTags } from "../access/policy-tags.js";
import type {
  CatalogAction,
  PageCatalog,
  ProjectApp,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { Logger } from "../log.js";
import { openApps } from "./apps.js";
import type { ReadPool } from "./catalog.js";
import { dimensionTags, metricTags } from "./query-masking.js";
import { readSnapshot } from "./read-snapshot.js";

type Provided = NonNullable<ProjectApp["provides"]>[string];
type View = NonNullable<ProjectApp["views"]>[string];

/**
 * Those of these columns that may not leave, by the tags each carries now: one the
 * lineage step flags or that cannot be decided, one with a tag outside `unmask`, or one
 * with a tag this person sees masked. The tags are read once and decided once, however
 * many columns there are.
 */
export async function columnsStaying(
  { pool, authorizer }: { pool: ReadPool; authorizer: Authorizer },
  principal: Principal,
  columns: readonly string[],
  unmask: readonly string[] = [],
): Promise<string[]> {
  const tags = await readSnapshot(pool, (db) => dimensionTags(db, columns));
  if (tags === null) return [];
  // Null where the column stays whoever asks.
  const carried = columns.map((column) => {
    const found = tags.get(column);
    if (found === undefined || found.lineage !== undefined) return null;
    const all = [...new Set([...found.tags, ...found.unfit])];
    return all.some((tag) => !unmask.includes(tag)) ? null : all;
  });
  const { masked } = await decideTags(
    authorizer,
    principal,
    carried.flatMap((each) => each ?? []),
  );
  return columns.filter(
    (_, at) => carried[at]?.some((tag) => masked.has(tag)) ?? true,
  );
}

/**
 * True where every tag the column `by` carries is listed under the part's
 * `unmask` and is one this person sees in the clear. A column the lineage step
 * flags, or one that cannot be decided, never leaves. A part without `by`
 * takes no key.
 */
export async function keysMayLeave(
  deps: { pool: ReadPool; authorizer: Authorizer },
  principal: Principal,
  { by, unmask }: Pick<Provided, "by" | "unmask">,
): Promise<boolean> {
  if (by === undefined) return true;
  return (await columnsStaying(deps, principal, [by], unmask)).length === 0;
}

/**
 * True where what a view's address holds may leave: the open entity's key and
 * the values of the filters it takes, each held as a part's `by` is. A taken
 * name that is no dimension filter of the project never leaves.
 */
export async function viewMayLeave(
  deps: { pool: ReadPool; authorizer: Authorizer },
  principal: Principal,
  { entity, takes = [], unmask }: Pick<View, "entity" | "takes" | "unmask">,
  filters: PageCatalog["shell"]["filters"],
): Promise<boolean> {
  const named = entity === undefined ? [] : [entity];
  for (const taken of takes) {
    if (taken === "period") continue;
    const dimension = filters.find(
      (filter) => filter.kind === "dimension" && filter.name === taken,
    )?.dimension;
    if (dimension === undefined) return false;
    named.push(dimension);
  }
  for (const by of named)
    if (!(await keysMayLeave(deps, principal, { by, unmask }))) return false;
  return true;
}

type Sections = PageCatalog["pages"][number]["sections"];
type RowDeps = {
  pool: ReadPool;
  authorizer: Authorizer;
  logger?: Logger | undefined;
};

/** Whether the key of a table's rows may leave for the app: no where that cannot be read. */
async function rowKeyMayLeave(
  deps: RowDeps,
  principal: Principal,
  app: string,
  taken: { entity?: string | undefined; unmask?: string[] | undefined } = {},
): Promise<boolean> {
  if (taken.entity === undefined) return false;
  try {
    return await keysMayLeave(deps, principal, {
      by: taken.entity,
      unmask: taken.unmask,
    });
  } catch (error) {
    deps.logger?.warn("what a row hands an app is not checked", {
      app,
      error: error instanceof Error ? error.message : "failed",
    });
    return false;
  }
}

/**
 * The names of the actions on an app's operation that a table here lists and whose
 * rows' key may not leave for the app. The table then has no button and says why, and
 * the press is refused by the same rule (action-decision.ts).
 */
export async function heldActions(
  deps: RowDeps,
  principal: Principal,
  actions: readonly Pick<CatalogAction, "name" | "target" | "entity">[],
  sections: Sections,
): Promise<ReadonlySet<string>> {
  const listed = new Set(
    sections.flatMap(({ blocks }) =>
      blocks.flatMap((block) => block.table?.actions ?? []),
    ),
  );
  const held = await Promise.all(
    actions.map(async ({ name, target, entity }) =>
      listed.has(name) &&
      "app" in target &&
      !(await rowKeyMayLeave(deps, principal, target.app, {
        entity,
        unmask: target.unmask,
      }))
        ? [name]
        : [],
    ),
  );
  return new Set(held.flat());
}

/**
 * The sections without a table's `open` where the person does not hold the
 * entry's permission, asked as for the menu (openApps), so that the answer tells
 * them nothing of the entry, or where its rows' key may not leave for the app:
 * the entry's `entity` is held as a part's `by` is. An entry that is gone, or a
 * check that fails, leaves it out too, so the rows open nothing.
 */
export async function heldOpens(
  deps: RowDeps,
  principal: Principal,
  apps: readonly ProjectApp[],
  sections: Sections,
): Promise<Sections> {
  const named = new Set(
    sections.flatMap(({ blocks }) =>
      blocks.flatMap(({ table }) => table?.open?.app ?? []),
    ),
  );
  const opened = await openApps(
    deps.authorizer,
    principal,
    apps.filter(({ name }) => named.has(name)),
  ).catch((error: unknown) => {
    deps.logger?.warn("who may open an app is not checked", {
      error: error instanceof Error ? error.message : "failed",
    });
    return [];
  });
  const mayOpen = async (open: { app: string; name: string }) => {
    const found = opened.find(({ app }) => app.name === open.app);
    const opens = found?.app.opens ?? {};
    const entry = Object.hasOwn(opens, open.name)
      ? opens[open.name]
      : undefined;
    return (
      entry !== undefined &&
      found?.held.includes(entry.permission) === true &&
      (await rowKeyMayLeave(deps, principal, open.app, entry))
    );
  };
  return Promise.all(
    sections.map(async (section) => ({
      ...section,
      blocks: await Promise.all(
        section.blocks.map(async (block) => {
          if (block.table?.open === undefined) return block;
          const { open, ...table } = block.table;
          return (await mayOpen(open)) ? block : { ...block, table };
        }),
      ),
    })),
  );
}

type TableInputs = NonNullable<Sections[number]["blocks"][number]["table"]>;
type Unmask = readonly string[];

/**
 * True where the column `ref` names may leave: a dimension as a part's `by`
 * does, a metric by the same rule on the tags it carries. A column that is not
 * one plain dimension or metric of the table never does.
 */
async function columnMayLeave(
  deps: RowDeps,
  principal: Principal,
  { rows, columns }: TableInputs,
  ref: string,
  unmask: Unmask,
): Promise<boolean> {
  // Every column of that name: the browser takes the first.
  const named = (Array.isArray(columns) ? columns : []).flatMap(
    (column): { dimension?: string; metric?: string; dataset?: string }[] => {
      if (typeof column === "string")
        return column === ref ? [{ dimension: column }] : [];
      if ("dimension" in column)
        return column.dimension === ref ? [column] : [];
      if (!("metric" in column) || column.where !== undefined) return [];
      return column.metric === ref ||
        `${column.dataset}.${column.metric}` === ref
        ? [column]
        : [];
    },
  );
  if (named.length === 0) return false;
  for (const { dimension, metric, dataset } of named) {
    if (dimension !== undefined) {
      // A bare name is a field of the rows' model.
      const by =
        dimension.includes(".") || typeof rows !== "string"
          ? dimension
          : `${rows.slice(0, rows.lastIndexOf(".") + 1)}${dimension}`;
      if (!(await keysMayLeave(deps, principal, { by, unmask: [...unmask] })))
        return false;
      continue;
    }
    if (metric === undefined || dataset === undefined) return false;
    const tags = await readSnapshot(deps.pool, (db) =>
      metricTags(db, dataset, metric),
    );
    if (tags === null || tags.some((tag) => !unmask.includes(tag)))
      return false;
    const { masked } = await decideTags(deps.authorizer, principal, [...tags]);
    if (masked.size > 0) return false;
  }
  return true;
}

/**
 * The tags a column may carry and still start a field of this action: those an
 * app's operation lists under `unmask`. An action with a handler takes them from
 * its own `unmask`, which no action has yet, so it is none. Undefined for an
 * action whose fields start from no row.
 */
function fillTags(
  action: Pick<CatalogAction, "target" | "starts_from"> & {
    unmask?: readonly string[] | undefined;
  },
): readonly string[] | undefined {
  const { target } = action;
  if ("app" in target) return target.unmask ?? [];
  if (!("handler" in target) || action.starts_from === "nothing")
    return undefined;
  return action.unmask ?? [];
}

/**
 * The sections with a table's `fill` holding only the fields whose column may
 * leave through its action: every tag it carries now is among `fillTags`, and
 * this person sees it in the clear. A field left out opens empty. An action not
 * offered here, and a check that fails, keep none.
 */
export async function heldFill(
  deps: RowDeps,
  principal: Principal,
  actions: readonly Pick<CatalogAction, "name" | "target" | "starts_from">[],
  sections: Sections,
): Promise<Sections> {
  const fillOf = async (table: TableInputs) =>
    Object.fromEntries(
      await Promise.all(
        Object.entries(table.fill ?? {}).map(async ([action, fields]) => {
          const offered = actions.find(({ name }) => name === action);
          const unmask = offered && fillTags(offered);
          if (unmask === undefined) return [action, {}] as const;
          const kept = await Promise.all(
            Object.entries(fields).map(async ([field, ref]) => {
              const may = await columnMayLeave(
                deps,
                principal,
                table,
                ref,
                unmask,
              ).catch((error: unknown) => {
                deps.logger?.warn("what a row hands an action is not checked", {
                  action,
                  error: error instanceof Error ? error.message : "failed",
                });
                return false;
              });
              return may ? [[field, ref] as const] : [];
            }),
          );
          return [action, Object.fromEntries(kept.flat())] as const;
        }),
      ),
    );
  return Promise.all(
    sections.map(async (section) => ({
      ...section,
      blocks: await Promise.all(
        section.blocks.map(async (block) => {
          const { table } = block;
          if (table?.fill === undefined) return block;
          return { ...block, table: { ...table, fill: await fillOf(table) } };
        }),
      ),
    })),
  );
}
