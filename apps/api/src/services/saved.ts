import { linked, linkTarget, type LinkTarget } from "./links.js";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import {
  constraintOf,
  createGate,
  invalidBody,
  SAVED_KINDS,
  targetKey,
  type TargetResolver,
} from "./pins.js";
import { notFound, unavailable } from "./query.js";
import { ServiceError } from "./service-error.js";
import {
  blockAt,
  blockKey,
  blockKind,
  blockLabel,
  findBlock,
  hasBlock,
  MEMBER_BLOCKS,
  PLACE,
  type PageSections,
} from "./space-blocks.js";
import { DEFAULT_UI, type Ui } from "./ui.js";

/**
 * A person's saved folders and the things filed in them (spec S1). The
 * saved_folder and saved_item constraints and guards decide what is valid.
 */
export const FOLDER_LIMIT = 100;
export const ITEM_LIMIT = 500;
export const FOLDER_DEPTH = 3;
/** The page filters a block may keep, as the page's address holds them. */
const blockFilters = z
  .record(
    z.string().min(1).max(128),
    z.union([z.string().max(1024), z.array(z.string().max(1024)).max(100)]),
  )
  .refine((filters) => Object.keys(filters).length <= 32, {
    message: "At most 32 filters.",
  });

const savedKind = z.enum(SAVED_KINDS);
const targetText = z.string().min(1).max(1024);
const folderName = z.string().trim().min(1).max(60);
export const savedTarget = z.strictObject({
  kind: savedKind,
  target: targetText,
});
export const savedItemInput = z.strictObject({
  kind: savedKind,
  target: targetText,
  folder_id: z.uuid().nullable(),
});
export const folderInput = z.strictObject({
  name: folderName,
  parent_id: z.uuid().nullable(),
});
export const folderPatch = z
  .strictObject({
    name: folderName.optional(),
    parent_id: z.uuid().nullable().optional(),
    position: z.number().int().min(0).max(1_000_000).optional(),
    /** Its place among its siblings, from 0: the siblings renumber around it. */
    index: z.number().int().min(0).max(1_000).optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, {
    message: "Send at least one of name, parent_id, position and index.",
  })
  .refine(
    (patch) => patch.position === undefined || patch.index === undefined,
    {
      message: "Send position or index, not both.",
    },
  );
/** A block of a page, put in the person's space (spec Y1). */
export const blockInput = z.strictObject({
  page: z.string().min(1).max(512),
  /** Its place on the page as the person sees it, `<section>.<block>`. */
  place: z.string().regex(PLACE),
  /** The page's own filters to keep; null reads with the page's defaults. */
  filters: blockFilters.nullable(),
  folder_id: z.uuid().nullable(),
  name: folderName.nullable().optional(),
});
/** Moves, places or renames one saved item (spec Y4). */
export const itemPatch = z
  .strictObject({
    kind: savedKind,
    target: targetText,
    folder_id: z.uuid().nullable().optional(),
    /** Its place among the items of its folder, from 0. */
    index: z.number().int().min(0).max(1_000).optional(),
    /** The person's own label; null gives back the resource's. */
    name: folderName.nullable().optional(),
  })
  .refine(
    (patch) =>
      patch.folder_id !== undefined ||
      patch.index !== undefined ||
      patch.name !== undefined,
    { message: "Send at least one of folder_id, index and name." },
  );
export const folderId = z.strictObject({ id: z.uuid() });
export const stateQuery = z.strictObject({
  kind: z.enum([
    "metric",
    "page",
    "report",
    "dataset",
    "model",
    "term",
    "source",
    "view",
  ]),
  target: targetText,
});

export const folderShape = z.object({
  id: z.uuid(),
  name: z.string(),
  parent_id: z.uuid().nullable(),
  position: z.number().int(),
  count: z
    .number()
    .int()
    .describe(
      "Saved items the person can see in this folder and every folder below it.",
    ),
});
export const savedBlockShape = z
  .object({
    page: z.string(),
    /** Where the block is on the page now, as the page read names it. */
    place: z.string(),
    kind: z.string(),
    filters: z
      .record(z.string(), z.union([z.string(), z.array(z.string())]))
      .nullable(),
  })
  .meta({ id: "SavedBlock" });
export const savedItemShape = z.object({
  kind: savedKind,
  target: z.string(),
  folder_id: z.uuid().nullable(),
  /** Its order within its folder. */
  position: z.number().int(),
  created_at: z.iso.datetime({ offset: true }),
  /** The person's own name for it, which label then shows; null for none. */
  name: z.string().nullable(),
  label: z.string(),
  href: z.string().nullable(),
  link_target: linkTarget.nullable(),
  state: z.enum(["ok", "moved_or_removed"]),
  /** A block's page, place and kept filters; null for every other kind. */
  block: savedBlockShape.nullable(),
});
export const savedShape = z.object({
  folders: z.array(folderShape),
  items: z.array(savedItemShape),
  pinned_count: z.number().int(),
});
export const savedStateShape = z.object({
  pinned: z.boolean(),
  saved: z.boolean(),
  folder_id: z.uuid().nullable(),
});
export const savedChangeShape = z.object({
  changed: z.boolean(),
  kind: savedKind,
  target: z.string(),
  folder_id: z.uuid().nullable(),
});
export const savedRemovedShape = z.object({ removed: z.literal(true) });
export const itemChangedShape = z.object({
  changed: z.boolean(),
  kind: savedKind,
  target: z.string(),
  folder_id: z.uuid().nullable(),
  position: z.number().int(),
  name: z.string().nullable(),
});
/** Everything needed to put a deleted folder back. */
export const undoShape = z.strictObject({
  folder: z.strictObject({
    id: z.uuid(),
    name: folderName,
    parent_id: z.uuid().nullable(),
    position: z.number().int().min(0).max(1_000_000),
  }),
  folder_ids: z.array(z.uuid()).max(FOLDER_LIMIT),
  items: z.array(savedTarget).max(ITEM_LIMIT),
});
export const folderRemovedShape = z.object({
  removed: z.literal(true),
  undo: undoShape,
});
export const restoreInput = z.strictObject({ undo: undoShape });
export const folderRestoredShape = z.object({
  restored: z.literal(true),
  previous_id: z.uuid(),
  folder: folderShape,
});

type FolderRow = {
  id: string;
  name: string;
  parent_id: string | null;
  position: number;
};
type ItemRow = {
  kind: string;
  target: string;
  folder_id: string | null;
  position: number;
  created_at: Date;
  name: string | null;
  page_path: string | null;
  block_place: string | null;
  block_key: string | null;
  filters: Record<string, string | string[]> | null;
};

/** The pages a space's blocks are found on (spec Y3). */
export type SpacePages = {
  /** The pages the person may open, each with the sections they may see; Cerbos decided, audited. */
  linkPages: (
    principal: Principal,
    requestId?: string,
  ) => Promise<
    readonly { path: string; title: string; sections: PageSections }[]
  >;
  /** A page's whole definition, whoever reads it; undefined for no such page. */
  definition: (
    path: string,
  ) => { kind: string; sections: PageSections } | undefined;
};

/** A page's address with the filters a block keeps, as a view's is built. */
function pageHref(
  ui: Ui,
  path: string,
  filters: Record<string, string | string[]> | null,
) {
  const page = linked(ui, "page", { path });
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(filters ?? {}))
    for (const one of Array.isArray(value) ? value : [value])
      search.append(key, one);
  const query = search.toString();
  return {
    href:
      page.link?.startsWith("/") && query ? `${page.link}?${query}` : page.link,
    link_target: page.link_target,
  };
}

const refusal = (
  status: 400 | 409,
  code: ConstructorParameters<typeof ServiceError>[1],
  message: string,
  detail: ConstructorParameters<typeof ServiceError>[4],
) => new ServiceError(status, code, message, undefined, detail);

/** What a person reads back for each constraint that refused their folder or item. */
const REFUSALS: Record<string, () => ServiceError> = {
  saved_folder_limit: () =>
    refusal(
      409,
      "saved.folder_limit",
      "Delete a folder before adding another. You can keep up to 100.",
      {
        field: "folders",
        value: FOLDER_LIMIT,
        rule: "at most 100 folders per person",
        suggestion:
          "Delete a folder with DELETE /api/v1/me/saved/folders/{id}.",
      },
    ),
  saved_item_limit: () =>
    refusal(
      409,
      "saved.item_limit",
      "Remove a saved item before saving another. You can keep up to 500.",
      {
        field: "items",
        value: ITEM_LIMIT,
        rule: "at most 500 saved items per person",
        suggestion:
          "Remove an item with DELETE /api/v1/me/saved/items?kind=&target=.",
      },
    ),
  saved_folder_depth: () =>
    refusal(409, "saved.depth", "Folders nest at most three deep.", {
      field: "parent_id",
      value: FOLDER_DEPTH,
      rule: "a folder and its sub-folders span at most 3 levels",
      suggestion: "Pick a parent nearer the top.",
    }),
  saved_folder_cycle: () =>
    refusal(
      409,
      "saved.cycle",
      "A folder cannot move into itself or one of its sub-folders.",
      {
        field: "parent_id",
        rule: "a folder's parent is never the folder or below it",
        suggestion: "Pick a parent outside this folder.",
      },
    ),
  saved_folder_name_key: () =>
    refusal(
      409,
      "saved.name_taken",
      "A folder with this name is already in that place.",
      {
        field: "name",
        rule: "unique within its parent folder, the top level included",
        suggestion: "Choose another name or put the folder somewhere else.",
      },
    ),
  saved_folder_name_check: () =>
    invalidBody(
      "name",
      "1 to 60 characters with no control characters, no space at either end",
      "Name the folder in a few words, such as Board pack.",
    ),
  saved_folder_position_check: () =>
    invalidBody("position", "a whole number from 0", "Send 0 or more."),
  saved_item_target_check: () =>
    invalidBody(
      "target",
      "a name that fits its kind, such as dataset.metric for a metric",
      "Use a target the catalog lists for this kind.",
    ),
  saved_item_name_check: () =>
    invalidBody(
      "name",
      "1 to 60 characters with no control characters, no space at either end",
      "Name it in a few words, such as Weekly sales.",
    ),
  saved_item_block_check: () =>
    invalidBody(
      "filters",
      "an object of page filters of at most 8 KiB",
      "Keep fewer filter values, or send null to read with the page's defaults.",
    ),
  saved_folder_parent_owner: () => notFound("saved.folder_unavailable"),
  saved_item_folder_owner: () => notFound("saved.folder_unavailable"),
  unstorable: () =>
    invalidBody(
      "body",
      "storable UTF-8 text",
      "Remove control characters from the name and target.",
    ),
};
REFUSALS.saved_folder_parent_id_saved_folder_id_fk =
  REFUSALS.saved_folder_parent_owner as () => ServiceError;
REFUSALS.saved_item_folder_id_saved_folder_id_fk =
  REFUSALS.saved_item_folder_owner as () => ServiceError;
const refuse = (cause: unknown): never => {
  if (cause instanceof ServiceError) throw cause;
  throw REFUSALS[constraintOf(cause)]?.() ?? unavailable(cause);
};
const restoreConflict = (field: string) =>
  refusal(
    409,
    "saved.restore_conflict",
    "Something changed since the folder was deleted, so it was not restored.",
    {
      field,
      rule: "the folder's old place, sub-folders and items are as they were",
      suggestion: "Read your saved folders and file the items again by hand.",
    },
  );

export function createSaved(deps: {
  pool: pg.Pool;
  audit: AuditLog;
  resolve: TargetResolver;
  /** Without it a space holds no blocks: none are listed, none can be added. */
  pages?: SpacePages;
  /** What the project serves; a block's link follows it. */
  ui?: Ui;
}) {
  const { pool, resolve } = deps;
  const ui = deps.ui ?? DEFAULT_UI;
  const { decide, transaction } = createGate(deps);
  const lock = (principal: Principal) => `saved:${principal.id}`;
  const KIND = "saved";
  const folders = (client: pg.Pool | pg.PoolClient, id: string) =>
    client
      .query<FolderRow>(
        'select id, name, parent_id, position from saved_folder where user_id=$1 order by position, name collate "C", id',
        [id],
      )
      .then((result) => result.rows);
  const toShape = (row: FolderRow, count = 0) =>
    folderShape.parse({ ...row, count });
  const nextPosition = async (
    client: pg.PoolClient,
    id: string,
    parent: string | null,
  ) => {
    const { rows } = await client.query<{ next: number }>(
      "select coalesce(max(position) + 1, 0)::int as next from saved_folder where user_id=$1 and parent_id is not distinct from $2",
      [id, parent],
    );
    return rows[0]?.next ?? 0;
  };
  /** Saved items the person can see in the folder and every folder below it. */
  const visibleCount = async (
    client: pg.PoolClient,
    principal: Principal,
    requestId: string,
    id: string,
  ) => {
    const { rows } = await client
      .query<ItemRow>(
        `with recursive tree(id) as (
           select id from saved_folder where user_id=$1 and id=$2
           union all
           select f.id from saved_folder f join tree t on f.parent_id=t.id where f.user_id=$1
         )
         select kind, target, folder_id, position, created_at, name, page_path, block_place, block_key, filters
           from saved_item where user_id=$1 and folder_id in (select id from tree)`,
        [principal.id, id],
      )
      .catch(refuse);
    const [found, blocks] = await Promise.all([
      resolve(
        principal,
        rows
          .filter((row) => row.kind !== "block")
          .map(({ kind, target }) => ({ kind: kind as never, target })),
        requestId,
      ),
      findBlocks(
        principal,
        rows.filter((row) => row.kind === "block"),
        requestId,
      ),
    ]);
    return rows.filter((row) =>
      row.kind === "block"
        ? blocks.has(row.target)
        : found.has(targetKey(row.kind, row.target)),
    ).length;
  };
  /**
   * Each block item as the person may see it now (spec Y3): left out when
   * its page or its block is hidden from them, moved_or_removed when the
   * project no longer has it, else at its place on the page as they see it.
   */
  async function findBlocks(
    principal: Principal,
    rows: readonly ItemRow[],
    requestId: string,
  ) {
    const found = new Map<
      string,
      {
        label: string;
        href: string | null;
        link_target: LinkTarget | null;
        state: "ok" | "moved_or_removed";
        block: z.infer<typeof savedBlockShape>;
      }
    >();
    const pages = deps.pages;
    if (rows.length === 0 || pages === undefined) return found;
    const visible = new Map(
      (await pages.linkPages(principal, requestId)).map((page) => [
        page.path,
        page,
      ]),
    );
    for (const row of rows) {
      const path = row.page_path ?? "";
      const key = row.block_key ?? "";
      const definition = pages.definition(path);
      const page = visible.get(path);
      const place =
        page === undefined
          ? null
          : findBlock(page.sections, row.block_place ?? "", key);
      const block =
        place === null ? undefined : blockAt(page?.sections ?? [], place);
      if (page !== undefined && place !== null && block !== undefined) {
        found.set(row.target, {
          label: blockLabel(
            block,
            page.title,
            page.sections[Number(place.split(".")[0])]?.title,
          ),
          ...pageHref(ui, path, row.filters),
          state: "ok",
          block: {
            page: path,
            place,
            kind: blockKind(block),
            filters: row.filters,
          },
        });
        continue;
      }
      // A page or block the person may not see answers like nothing at all.
      if (
        definition !== undefined &&
        (page === undefined || hasBlock(definition.sections, key))
      )
        continue;
      found.set(row.target, {
        label: "A block that was removed",
        href: null,
        link_target: null,
        state: "moved_or_removed",
        block: {
          page: path,
          place: row.block_place ?? "",
          kind: "",
          filters: row.filters,
        },
      });
    }
    return found;
  }
  /** The place after the last item of a folder. */
  const nextItemPosition = async (
    client: pg.PoolClient,
    id: string,
    folder: string | null,
  ) => {
    const { rows } = await client
      .query<{ next: number }>(
        "select coalesce(max(position) + 1, 0)::int as next from saved_item where user_id=$1 and folder_id is not distinct from $2",
        [id, folder],
      )
      .catch(refuse);
    return rows[0]?.next ?? 0;
  };
  /**
   * Puts one row at index among its siblings, in their current order, and
   * numbers them all from 0. `rows` are the siblings in order, the moved one
   * left out.
   */
  const placed = <Row>(rows: readonly Row[], moved: Row, index: number) => [
    ...rows.slice(0, index),
    moved,
    ...rows.slice(index),
  ];
  return {
    read(principal: Principal, requestId: string) {
      return decide(
        KIND,
        principal,
        requestId,
        "describe",
        "list",
        async (allow) => {
          const [folderRows, items, pins] = await Promise.all([
            folders(pool, principal.id),
            pool
              .query<ItemRow>(
                `select kind, target, folder_id, position, created_at, name, page_path, block_place, block_key, filters
                   from saved_item where user_id=$1 order by position, created_at, kind, target limit $2`,
                [principal.id, ITEM_LIMIT],
              )
              .then((result) => result.rows),
            pool
              .query<{ kind: string; target: string }>(
                "select kind, target from pin where user_id=$1",
                [principal.id],
              )
              .then((result) => result.rows),
          ]).catch(refuse);
          const [found, blocks] = await Promise.all([
            resolve(
              principal,
              [...items, ...pins]
                .filter((row) => row.kind !== "block")
                .map(({ kind, target }) => ({ kind: kind as never, target })),
              requestId,
            ),
            findBlocks(
              principal,
              items.filter((row) => row.kind === "block"),
              requestId,
            ),
          ]);
          // Counts and items include only what the person can see.
          const shown = items.flatMap((row) => {
            const block = blocks.get(row.target);
            const resolved =
              row.kind === "block"
                ? block
                : found.get(targetKey(row.kind, row.target));
            return resolved === undefined
              ? []
              : [
                  savedItemShape.parse({
                    kind: row.kind,
                    target: row.target,
                    folder_id: row.folder_id,
                    position: row.position,
                    created_at: row.created_at.toISOString(),
                    name: row.name,
                    block: null,
                    ...resolved,
                    label: row.name ?? resolved.label,
                  }),
                ];
          });
          const parentOf = new Map(
            folderRows.map((row) => [row.id, row.parent_id]),
          );
          const counts = new Map<string, number>();
          for (const item of shown)
            for (
              let at = item.folder_id;
              at !== null;
              at = parentOf.get(at) ?? null
            )
              counts.set(at, (counts.get(at) ?? 0) + 1);
          await allow();
          return savedShape.parse({
            folders: folderRows.map((row) => toShape(row, counts.get(row.id))),
            items: shown,
            pinned_count: pins.filter((pin) =>
              found.has(targetKey(pin.kind, pin.target)),
            ).length,
          });
        },
      );
    },
    state(
      principal: Principal,
      requestId: string,
      input: z.infer<typeof stateQuery>,
    ) {
      return decide(
        KIND,
        principal,
        requestId,
        "describe",
        "state",
        async (allow) => {
          const [pinned, saved] = await Promise.all([
            pool.query(
              "select 1 from pin where user_id=$1 and kind=$2 and target=$3",
              [principal.id, input.kind, input.target],
            ),
            pool.query<{ folder_id: string | null }>(
              "select folder_id from saved_item where user_id=$1 and kind=$2 and target=$3",
              [principal.id, input.kind, input.target],
            ),
          ]).catch(refuse);
          await allow();
          return savedStateShape.parse({
            pinned: pinned.rowCount === 1,
            saved: saved.rowCount === 1,
            folder_id: saved.rows[0]?.folder_id ?? null,
          });
        },
      );
    },
    createFolder(
      principal: Principal,
      requestId: string,
      input: z.infer<typeof folderInput>,
    ) {
      return decide(
        KIND,
        principal,
        requestId,
        "create_folder",
        "new",
        (allow) =>
          transaction(lock(principal), async (client) => {
            const position = await nextPosition(
              client,
              principal.id,
              input.parent_id,
            );
            const { rows } = await client
              .query<FolderRow>(
                "insert into saved_folder(user_id,parent_id,name,position) values($1,$2,$3,$4) returning id, name, parent_id, position",
                [principal.id, input.parent_id, input.name, position],
              )
              .catch(refuse);
            const [row] = rows;
            if (row === undefined) throw unavailable();
            await allow(row.id);
            return toShape(row);
          }),
      );
    },
    updateFolder(
      principal: Principal,
      requestId: string,
      { id }: z.infer<typeof folderId>,
      patch: z.infer<typeof folderPatch>,
    ) {
      return decide(KIND, principal, requestId, "update_folder", id, (allow) =>
        transaction(lock(principal), async (client) => {
          const before = (await folders(client, principal.id)).find(
            (row) => row.id === id,
          );
          if (before === undefined) throw notFound("saved.folder_unavailable");
          const parent =
            patch.parent_id === undefined ? before.parent_id : patch.parent_id;
          const moved = parent !== before.parent_id;
          let position =
            patch.position ??
            (moved
              ? await nextPosition(client, principal.id, parent)
              : before.position);
          if (patch.index !== undefined) {
            // Its siblings in their order, numbered from 0 around it.
            const siblings = (await folders(client, principal.id)).filter(
              (row) => row.parent_id === parent && row.id !== id,
            );
            const order = placed(
              siblings.map((row) => row.id),
              id,
              Math.min(patch.index, siblings.length),
            );
            position = order.indexOf(id);
            await client
              .query(
                `update saved_folder f set position = v.position
                   from unnest($2::uuid[], $3::int[]) as v(id, position)
                  where f.user_id = $1 and f.id = v.id and f.id <> $4`,
                [principal.id, order, order.map((_, at) => at), id],
              )
              .catch(refuse);
          }
          const { rows } = await client
            .query<FolderRow>(
              `update saved_folder set name=$3, parent_id=$4, position=$5
                where user_id=$1 and id=$2 returning id, name, parent_id, position`,
              [principal.id, id, patch.name ?? before.name, parent, position],
            )
            .catch(refuse);
          const [row] = rows;
          if (row === undefined) throw notFound("saved.folder_unavailable");
          await allow();
          return toShape(row);
        }),
      );
    },
    removeFolder(
      principal: Principal,
      requestId: string,
      { id }: z.infer<typeof folderId>,
    ) {
      return decide(KIND, principal, requestId, "delete_folder", id, (allow) =>
        transaction(lock(principal), async (client) => {
          const all = await folders(client, principal.id);
          const folder = all.find((row) => row.id === id);
          if (folder === undefined) throw notFound("saved.folder_unavailable");
          const children = all.filter((row) => row.parent_id === id);
          // A sub-folder moves up next to the folder's siblings; one that
          // shares a sibling's name would be refused, so name it. The folder's
          // own name never counts: it is gone when the children arrive.
          const siblings = all.filter(
            (row) => row.parent_id === folder.parent_id && row.id !== folder.id,
          );
          const clash = children.find((child) =>
            siblings.some((row) => row.name === child.name),
          );
          if (clash !== undefined)
            throw refusal(
              409,
              "saved.name_taken",
              `The sub-folder ${clash.name} would move next to a folder of the same name.`,
              {
                field: "name",
                value: clash.name,
                rule: "unique within its parent folder, the top level included",
                suggestion: `Rename the sub-folder ${clash.name} with PATCH /api/v1/me/saved/folders/${clash.id}, then delete this folder again.`,
              },
            );
          const { rows: items } = await client.query<{
            kind: string;
            target: string;
          }>(
            "select kind, target from saved_item where user_id=$1 and folder_id=$2 order by kind, target",
            [principal.id, id],
          );
          // The foreign keys restrict deleting a folder that still has children,
          // so the folder gives up its name first (its id is a name nobody
          // else holds): a sub-folder with the folder's own name can then move up.
          await client
            .query(
              "update saved_folder set name=$3 where user_id=$1 and id=$2",
              [principal.id, id, id],
            )
            .catch(refuse);
          // Moving up cannot deepen anything; a sibling of the same name can still refuse it.
          await client
            .query(
              "update saved_folder set parent_id=$3 where user_id=$1 and parent_id=$2",
              [principal.id, id, folder.parent_id],
            )
            .catch(refuse);
          await client
            .query(
              "update saved_item set folder_id=$3 where user_id=$1 and folder_id=$2",
              [principal.id, id, folder.parent_id],
            )
            .catch(refuse);
          await client
            .query("delete from saved_folder where user_id=$1 and id=$2", [
              principal.id,
              id,
            ])
            .catch(refuse);
          await allow();
          return folderRemovedShape.parse({
            removed: true,
            undo: {
              folder: {
                id: folder.id,
                name: folder.name,
                parent_id: folder.parent_id,
                position: folder.position,
              },
              folder_ids: children.map((row) => row.id),
              items,
            },
          });
        }),
      );
    },
    restoreFolder(
      principal: Principal,
      requestId: string,
      { undo }: z.infer<typeof restoreInput>,
    ) {
      return decide(
        KIND,
        principal,
        requestId,
        "restore_folder",
        undo.folder.id,
        (allow) =>
          transaction(lock(principal), async (client) => {
            const all = await folders(client, principal.id);
            const parent = undo.folder.parent_id;
            if (parent !== null && !all.some((row) => row.id === parent))
              throw restoreConflict("undo.folder.parent_id");
            if (
              undo.folder_ids.some(
                (child) =>
                  all.find((row) => row.id === child)?.parent_id !== parent,
              ) ||
              all.some((row) => row.id === undo.folder.id)
            )
              throw restoreConflict("undo.folder_ids");
            const items = await client.query<{ kind: string; target: string }>(
              `select kind, target from saved_item where user_id=$1 and folder_id is not distinct from $2
               and (kind, target) in (select * from unnest($3::text[], $4::text[]))`,
              [
                principal.id,
                parent,
                undo.items.map((item) => item.kind),
                undo.items.map((item) => item.target),
              ],
            );
            if (items.rowCount !== undo.items.length)
              throw restoreConflict("undo.items");
            // The database sets a new folder's id, so the restored folder has a new one.
            const { rows } = await client
              .query<FolderRow>(
                "insert into saved_folder(user_id,parent_id,name,position) values($1,$2,$3,$4) returning id, name, parent_id, position",
                [principal.id, parent, undo.folder.name, undo.folder.position],
              )
              .catch(refuse);
            const [created] = rows;
            if (created === undefined) throw unavailable();
            await client
              .query(
                "update saved_folder set parent_id=$3 where user_id=$1 and id = any($2::uuid[])",
                [principal.id, undo.folder_ids, created.id],
              )
              .catch(refuse);
            await client
              .query(
                `update saved_item set folder_id=$2 where user_id=$1
                 and (kind, target) in (select * from unnest($3::text[], $4::text[]))`,
                [
                  principal.id,
                  created.id,
                  undo.items.map((item) => item.kind),
                  undo.items.map((item) => item.target),
                ],
              )
              .catch(refuse);
            await allow(created.id);
            return folderRestoredShape.parse({
              restored: true,
              previous_id: undo.folder.id,
              folder: toShape(
                created,
                await visibleCount(client, principal, requestId, created.id),
              ),
            });
          }),
      );
    },
    saveItem(
      principal: Principal,
      requestId: string,
      input: z.infer<typeof savedItemInput>,
    ) {
      return decide(
        KIND,
        principal,
        requestId,
        "save_item",
        "new",
        async (allow) => {
          const key = `${input.kind}:${input.target}`;
          // A target that is hidden answers exactly like one that never existed.
          const known = await pool
            .query(
              "select 1 from saved_item where user_id=$1 and kind=$2 and target=$3",
              [principal.id, input.kind, input.target],
            )
            .then((result) => result.rowCount === 1)
            .catch(refuse);
          if (!known) {
            const found = await resolve(
              principal,
              [{ kind: input.kind as never, target: input.target }],
              requestId,
            );
            if (found.get(targetKey(input.kind, input.target))?.state !== "ok")
              throw notFound("saved.target_unavailable");
          }
          return transaction(lock(principal), async (client) => {
            // A moved or new item goes last in its folder.
            const position = await nextItemPosition(
              client,
              principal.id,
              input.folder_id,
            );
            const moved = await client
              .query(
                "update saved_item set folder_id=$4, position=$5 where user_id=$1 and kind=$2 and target=$3 and folder_id is distinct from $4",
                [
                  principal.id,
                  input.kind,
                  input.target,
                  input.folder_id,
                  position,
                ],
              )
              .catch(refuse);
            let changed = moved.rowCount === 1;
            if (!changed) {
              const inserted = await client
                .query(
                  "insert into saved_item(user_id,kind,target,folder_id,position) values($1,$2,$3,$4,$5) on conflict (user_id,kind,target) do nothing",
                  [
                    principal.id,
                    input.kind,
                    input.target,
                    input.folder_id,
                    position,
                  ],
                )
                .catch(refuse);
              changed = inserted.rowCount === 1;
            }
            await allow(key);
            return savedChangeShape.parse({ changed, ...input });
          });
        },
      );
    },
    /**
     * Puts one block of a page in the person's space (spec Y1, Y6). The page
     * is decided as listing pages decides it, and the block is the one at the
     * place as the person sees the page: a hidden page or block answers like
     * a missing one.
     */
    addBlock(
      principal: Principal,
      requestId: string,
      input: z.infer<typeof blockInput>,
    ) {
      return decide(
        KIND,
        principal,
        requestId,
        "save_block",
        "new",
        async (allow) => {
          const pages = deps.pages;
          if (pages === undefined) throw notFound("saved.target_unavailable");
          const definition = pages.definition(input.page);
          const page = (await pages.linkPages(principal, requestId)).find(
            (one) => one.path === input.page,
          );
          const block =
            page === undefined
              ? undefined
              : blockAt(page.sections, input.place);
          if (
            definition === undefined ||
            page === undefined ||
            block === undefined
          )
            throw notFound("saved.target_unavailable");
          if (
            definition.kind === "guide" ||
            MEMBER_BLOCKS.has(blockKind(block))
          )
            throw invalidBody(
              "place",
              "a block of a dashboard page that is not about its reader (alerts, records)",
              "Pick a number, chart or table block.",
            );
          const target = randomUUID();
          return transaction(lock(principal), async (client) => {
            const position = await nextItemPosition(
              client,
              principal.id,
              input.folder_id,
            );
            await client
              .query(
                `insert into saved_item(user_id,kind,target,folder_id,position,name,page_path,block_place,block_key,filters)
                 values($1,'block',$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
                [
                  principal.id,
                  target,
                  input.folder_id,
                  position,
                  input.name ?? null,
                  input.page,
                  input.place,
                  blockKey(block),
                  input.filters === null ? null : JSON.stringify(input.filters),
                ],
              )
              .catch(refuse);
            await allow(`block:${target}`);
            return savedChangeShape.parse({
              changed: true,
              kind: "block",
              target,
              folder_id: input.folder_id,
            });
          });
        },
      );
    },
    /** Moves an item to a folder or a place in it, or renames it (spec Y4). */
    updateItem(
      principal: Principal,
      requestId: string,
      input: z.infer<typeof itemPatch>,
    ) {
      return decide(
        KIND,
        principal,
        requestId,
        "update_item",
        "target",
        (allow) =>
          transaction(lock(principal), async (client) => {
            const { rows } = await client
              .query<ItemRow>(
                "select kind, target, folder_id, position, name from saved_item where user_id=$1 and kind=$2 and target=$3",
                [principal.id, input.kind, input.target],
              )
              .catch(refuse);
            const [before] = rows;
            // Another person's item answers exactly like a missing one.
            if (before === undefined)
              throw notFound("saved.target_unavailable");
            const folder =
              input.folder_id === undefined
                ? before.folder_id
                : input.folder_id;
            const moved = folder !== before.folder_id;
            const name = input.name === undefined ? before.name : input.name;
            await client
              .query(
                "update saved_item set folder_id=$4, name=$5 where user_id=$1 and kind=$2 and target=$3",
                [principal.id, input.kind, input.target, folder, name],
              )
              .catch(refuse);
            let position = before.position;
            if (moved || input.index !== undefined) {
              const { rows: siblings } = await client
                .query<{ kind: string; target: string }>(
                  `select kind, target from saved_item
                    where user_id=$1 and folder_id is not distinct from $2 and not (kind=$3 and target=$4)
                    order by position, created_at, kind, target`,
                  [principal.id, folder, input.kind, input.target],
                )
                .catch(refuse);
              const order = placed(
                siblings,
                { kind: input.kind, target: input.target },
                Math.min(input.index ?? siblings.length, siblings.length),
              );
              position = order.findIndex(
                (row) => row.kind === input.kind && row.target === input.target,
              );
              await client
                .query(
                  `update saved_item s set position = v.position
                     from unnest($2::text[], $3::text[], $4::int[]) as v(kind, target, position)
                    where s.user_id = $1 and s.kind = v.kind and s.target = v.target`,
                  [
                    principal.id,
                    order.map((row) => row.kind),
                    order.map((row) => row.target),
                    order.map((_, at) => at),
                  ],
                )
                .catch(refuse);
            }
            await allow(`${input.kind}:${input.target}`);
            return itemChangedShape.parse({
              changed:
                moved || name !== before.name || position !== before.position,
              kind: input.kind,
              target: input.target,
              folder_id: folder,
              position,
              name,
            });
          }),
      );
    },
    removeItem(
      principal: Principal,
      requestId: string,
      input: z.infer<typeof savedTarget>,
    ) {
      return decide(
        KIND,
        principal,
        requestId,
        "remove_item",
        "target",
        (allow) =>
          transaction(lock(principal), async (client) => {
            const deleted = await client
              .query(
                "delete from saved_item where user_id=$1 and kind=$2 and target=$3",
                [principal.id, input.kind, input.target],
              )
              .catch(refuse);
            // Another person's item answers exactly like a missing one.
            if (deleted.rowCount !== 1)
              throw notFound("saved.target_unavailable");
            await allow(`${input.kind}:${input.target}`);
            return savedRemovedShape.parse({ removed: true });
          }),
      );
    },
  };
}

export type Saved = ReturnType<typeof createSaved>;
