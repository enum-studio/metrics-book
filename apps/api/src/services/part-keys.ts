/*
 * What names a part's rows leaves the browser for an app (D17), and so does the
 * key a table's row opens one by (D8). `mb check` holds the file to the tags
 * the project declares; this holds the answer to the tags the column carries
 * now, which a run may have added since the build.
 */
import type { Authorizer } from "../access/authorize.js";
import { decideTags } from "../access/policy-tags.js";
import type { PageCatalog, ProjectApp } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { Logger } from "../log.js";
import type { ReadPool } from "./catalog.js";
import { dimensionTags } from "./query-masking.js";
import { readSnapshot } from "./read-snapshot.js";

type Provided = NonNullable<ProjectApp["provides"]>[string];
type View = NonNullable<ProjectApp["views"]>[string];

/**
 * True where every tag the column `by` carries is listed under the part's
 * `unmask` and is one this person sees in the clear. A column the lineage step
 * flags, or one that cannot be decided, never leaves. A part without `by`
 * takes no key.
 */
export async function keysMayLeave(
  { pool, authorizer }: { pool: ReadPool; authorizer: Authorizer },
  principal: Principal,
  { by, unmask = [] }: Pick<Provided, "by" | "unmask">,
): Promise<boolean> {
  if (by === undefined) return true;
  const tags = await readSnapshot(pool, (db) => dimensionTags(db, [by]));
  if (tags === null) return true;
  const found = tags.get(by);
  if (found === undefined || found.lineage !== undefined) return false;
  const carried = [...new Set([...found.tags, ...found.unfit])];
  if (carried.some((tag) => !unmask.includes(tag))) return false;
  return (await decideTags(authorizer, principal, carried)).masked.size === 0;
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

/**
 * The sections without a table's `open` where its rows' key may not leave for
 * the app: the entry's `entity` is held as a part's `by` is. An entry that is
 * gone, or a check that fails, leaves it out too, so the rows open nothing.
 */
export async function heldOpens(
  deps: {
    pool: ReadPool;
    authorizer: Authorizer;
    logger?: Logger | undefined;
  },
  principal: Principal,
  apps: readonly ProjectApp[],
  sections: Sections,
): Promise<Sections> {
  const mayOpen = async (open: { app: string; name: string }) => {
    const opens = apps.find(({ name }) => name === open.app)?.opens ?? {};
    const entry = Object.hasOwn(opens, open.name)
      ? opens[open.name]
      : undefined;
    if (entry?.entity === undefined) return false;
    try {
      return await keysMayLeave(deps, principal, {
        by: entry.entity,
        unmask: entry.unmask,
      });
    } catch (error) {
      deps.logger?.warn("what a row opens an app by is not checked", {
        app: open.app,
        error: error instanceof Error ? error.message : "failed",
      });
      return false;
    }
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
