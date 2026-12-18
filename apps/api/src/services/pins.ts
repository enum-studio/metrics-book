import { createHash } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { ReportCatalog } from "../access/report-catalog.js";
import type { AuditLog } from "../audit/audit-log.js";
import { type DatasetCatalog, notFound, unavailable } from "./query.js";
import { visibleReportIds } from "./reports.js";
import { linked, linkTarget, served, type LinkTarget } from "./links.js";
import { ServiceError } from "./service-error.js";
import type { Ui } from "./ui.js";
import { visibleDatasets } from "./visibility.js";
import type { HiddenNumbers } from "./hidden-numbers.js";

/**
 * A person's pins and saved things (docs/specs/2026-11-30-saved-usage-questions-adoption.md
 * S1, home spec H2). The pin, saved_folder and saved_item constraints and
 * guards decide what is valid; these shapes only read the request and
 * describe the answer.
 */
export const PIN_KINDS = [
  "metric",
  "page",
  "report",
  "dataset",
  "model",
  "term",
  "source",
  "view",
] as const;
/** What a folder can hold: every pin kind but a saved view, and a page's block. */
export const SAVED_KINDS = [
  ...PIN_KINDS.filter((kind) => kind !== "view"),
  "block",
] as const;
export const PIN_LIMIT = 50;

const targetText = z.string().min(1).max(1024);
export const pinTarget = z.strictObject({
  kind: z.enum(PIN_KINDS),
  target: targetText,
});
export const pinOrder = z.strictObject({
  order: z.array(pinTarget).max(PIN_LIMIT),
  revision: z.string().min(1).max(64),
});
export const pinState = z.enum(["ok", "moved_or_removed"]);
export const pinItemShape = z.object({
  kind: z.enum(PIN_KINDS),
  target: z.string(),
  position: z.number().int(),
  label: z.string(),
  href: z.string().nullable(),
  /** The resource the link names, so a custom frontend can build its own. */
  link_target: linkTarget.nullable(),
  /** `hidden`: a metric the person finds in the catalog and may not see the number of. */
  state: z.enum([...pinState.options, "hidden"]),
});
export const pinsShape = z.object({
  items: z.array(pinItemShape),
  revision: z.string(),
});
export const pinChangeShape = z.object({
  changed: z.boolean(),
  count: z.number().int(),
  revision: z.string(),
});

export type Target = z.infer<typeof pinTarget>;
export type Resolved = {
  label: string;
  href: string | null;
  link_target: LinkTarget | null;
  state: z.infer<typeof pinState>;
};
/**
 * What a person reads of a pin or saved item they may no longer open, hidden
 * from them or deleted from the project alike: the one "No longer
 * available" card, built only from what they stored, so the two answers are
 * the same and nothing says which it is.
 */
export const noLongerAvailable = (label: string): Resolved => ({
  label,
  href: null,
  link_target: null,
  state: "moved_or_removed",
});
export const targetKey = (kind: string, target: string) =>
  `${kind}\u0000${target}`;

/** Invalid text representation, untranslatable or unsupported character. */
const UNSTORABLE = new Set(["22P02", "22P05", "22021"]);
const PERSON_REQUIRED = () =>
  new ServiceError(
    403,
    "saved.person_required",
    "Pins and saved folders belong to a person. Sign in as yourself in the browser or the Metrics Book CLI.",
    undefined,
    {
      field: "principal",
      rule: "a person's own browser or mb-cli sign-in",
      suggestion: "Sign in with your own account to pin or save.",
    },
  );
export const invalidBody = (field: string, rule: string, suggestion: string) =>
  new ServiceError(
    400,
    "invalid_body",
    `Use a ${field} that follows the rule: ${rule}.`,
    undefined,
    { field, rule, suggestion },
  );

/** The constraint name of a Postgres error, or "unstorable" for text it cannot hold. */
export function constraintOf(cause: unknown): string {
  const failure =
    typeof cause === "object" && cause !== null
      ? (cause as { constraint?: unknown; code?: unknown })
      : {};
  return UNSTORABLE.has(String(failure.code))
    ? "unstorable"
    : String(failure.constraint);
}

/**
 * A person's own sign-in: their browser session or the mb-cli client, never a
 * service account, demo visitor, impersonation, export renderer or another
 * client. Pins, saved folders, recents and the home's choices need it.
 */
export function ownSignIn(principal: Principal): boolean {
  return (
    principal.kind === "person" &&
    !principal.impersonation &&
    !principal.page_export &&
    (principal.via === "browser" ||
      (["api", "cli"].includes(principal.via) &&
        principal.client_id === "mb-cli"))
  );
}

/** The checks and transactions saved views run, shared by pins and saved folders. */
export function createGate(deps: { pool: pg.Pool; audit: AuditLog }) {
  const { pool, audit } = deps;
  async function record(
    kind: string,
    principal: Principal,
    requestId: string,
    action: string,
    id: string,
    error?: ServiceError,
  ) {
    try {
      await audit.record({
        principal,
        requestId,
        action,
        resource: { kind, id },
        decision: error ? "deny" : "allow",
        status: error?.code ?? "ok",
      });
    } catch (cause) {
      throw unavailable(cause);
    }
  }
  /** Pins belong to one person's own sign-in: no service account, demo visitor, impersonation or export. */
  function requireOwnSignIn(principal: Principal) {
    if (!ownSignIn(principal)) throw PERSON_REQUIRED();
  }
  /**
   * Runs work for a person's own sign-in. work calls allow(id) once, before
   * its change commits; a refusal is recorded as a deny row, except for an
   * impersonating principal, which the impersonation guard has already denied
   * and impersonation_record would refuse.
   */
  async function decide<T>(
    kind: string,
    principal: Principal,
    requestId: string,
    action: string,
    id: string,
    work: (allow: (resourceId?: string) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    try {
      requireOwnSignIn(principal);
      return await work((resourceId = id) =>
        record(kind, principal, requestId, action, resourceId),
      );
    } catch (cause) {
      if (cause instanceof ServiceError && cause.code === "unavailable")
        throw cause;
      const error = cause instanceof ServiceError ? cause : unavailable(cause);
      if (!principal.impersonation)
        await record(kind, principal, requestId, action, id, error);
      throw error;
    }
  }
  /** One person's changes run one at a time: the lock is held to commit. */
  async function transaction<T>(
    lock: string,
    work: (client: pg.PoolClient) => Promise<T>,
  ) {
    const client = await pool.connect().catch((cause: unknown) => {
      throw unavailable(cause);
    });
    try {
      await client.query("begin");
      await client.query(
        "select pg_advisory_xact_lock(hashtextextended($1,0))",
        [lock],
      );
      const result = await work(client);
      await client.query("commit");
      client.release();
      return result;
    } catch (cause) {
      try {
        await client.query("rollback");
        client.release();
      } catch (rollbackError) {
        client.release(true);
        throw unavailable(rollbackError);
      }
      throw cause;
    }
  }
  return { decide, transaction };
}
export type Gate = ReturnType<typeof createGate>;

const encode = encodeURIComponent;

type NodeRow = {
  id: string;
  kind: string;
  name: string;
  dataset: string | null;
  label: string | null;
  visible: boolean;
};
type ViewRow = {
  id: string;
  name: string;
  page_path: string;
  search_params: Record<string, string | string[]>;
};

/**
 * Resolves what a pin or saved item points at, through the visibility the
 * catalog uses. A target the person may not see is left out of the answer,
 * and one that is gone shows as moved_or_removed under its target, so the
 * answer tells the two apart: a caller must treat everything that is not
 * `ok` alike, as one `noLongerAvailable` card or by leaving it out, as the
 * pins, saved, recents and home readers do. Cerbos is asked before a
 * connection is taken.
 */
export function createTargetResolver(deps: {
  pool: pg.Pool;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  reports: ReportCatalog;
  linkPages: (
    principal: Principal,
    requestId?: string,
  ) => Promise<readonly { path: string; title: string }[]>;
  /** What the project serves; links follow it. */
  ui: Ui;
}) {
  const { pool, authorizer, catalog, reports } = deps;
  const { ui } = deps;
  /** The link and its target as a pin carries them. */
  const hrefOf = (answer: ReturnType<typeof linked>) => ({
    href: answer.link,
    link_target: answer.link_target,
  });
  return async function resolve(
    principal: Principal,
    items: readonly Target[],
    requestId?: string,
  ): Promise<Map<string, Resolved>> {
    const names = (...kinds: string[]) =>
      items.filter((item) => kinds.includes(item.kind)).map((i) => i.target);
    const found = new Map<string, Resolved>();
    const put = (kind: string, target: string, resolved: Resolved) =>
      found.set(targetKey(kind, target), resolved);
    const gone = (kind: string, target: string) =>
      put(kind, target, {
        label: target,
        href: null,
        link_target: null,
        state: "moved_or_removed",
      });
    const wantsDatasets = items.some((item) =>
      ["metric", "dataset", "model", "term", "source"].includes(item.kind),
    );
    const datasets = wantsDatasets
      ? await visibleDatasets(authorizer, catalog, principal)
      : [];
    const visibleReports = names("report").length
      ? await visibleReportIds(
          authorizer,
          {
            names: () => [...reports.keys()],
            attributes: (path) => {
              const report = reports.get(path);
              return Promise.resolve(
                report
                  ? {
                      audience: [...report.audience],
                      owner: report.owner,
                      datasets: [...report.datasets],
                    }
                  : null,
              );
            },
          },
          principal,
        )
      : [];
    const wantsPages = items.some((i) => ["page", "view"].includes(i.kind));
    const visiblePages = new Map(
      wantsPages
        ? (await deps.linkPages(principal, requestId)).map((page) => [
            page.path,
            page.title,
          ])
        : [],
    );

    for (const target of names("dataset")) {
      if (datasets.includes(target))
        put("dataset", target, {
          label: target,
          ...hrefOf(linked(ui, "dataset", { name: target })),
          state: "ok",
        });
      else if (!catalog.names().includes(target)) gone("dataset", target);
    }
    for (const target of names("report")) {
      const report = reports.get(target);
      if (report === undefined) gone("report", target);
      else if (visibleReports.includes(`report:${target}`))
        put("report", target, {
          label: report.label,
          ...hrefOf(linked(ui, "report", { path: target })),
          state: "ok",
        });
    }
    // A page, and a view of one, answers only when the person may open it:
    // a hidden page and a deleted one are both left out, so a person who
    // lost a page cannot watch whether it still exists.
    for (const target of names("page")) {
      const title = visiblePages.get(target);
      if (title !== undefined)
        put("page", target, {
          label: title,
          ...hrefOf(linked(ui, "page", { path: target })),
          state: "ok",
        });
    }

    const catalogItems = names("metric", "model", "term", "source");
    if (catalogItems.length > 0) {
      const { rows } = await pool
        .query<NodeRow>(
          `select id, kind, name, label, dataset,
                  ((datasets && $1::text[] or (kind = 'term' and datasets = '{}'))
                   and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]))) as visible
             from catalog_node
            where id not like 'template:%' and not (attrs @> '{"hidden": true}'::jsonb)
              and ((kind = 'metric' and dataset || '.' || name = any($2::text[]))
                or (kind = 'dbt_model' and name = any($3::text[]))
                or (kind = 'term' and name = any($4::text[]))
                or (kind = 'dimension' and attrs @> '{"term": true}'::jsonb and name = any($4::text[]))
                or (kind = 'source' and name = any($5::text[])))`,
          [
            datasets,
            names("metric"),
            names("model"),
            names("term"),
            names("source"),
          ],
        )
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
      const kindOf = (row: NodeRow) =>
        row.kind === "dbt_model"
          ? "model"
          : row.kind === "dimension"
            ? "term"
            : row.kind;
      const keyOf = (row: NodeRow) =>
        targetKey(
          kindOf(row),
          kindOf(row) === "metric"
            ? `${row.dataset ?? ""}.${row.name}`
            : row.name,
        );
      // A visible match wins over a hidden one of the same name; a target only
      // a hidden row matched stays out, and one no row matched is gone.
      const matched = new Set(rows.map(keyOf));
      for (const row of rows.filter((one) => one.visible)) {
        const kind = kindOf(row);
        put(kind, keyOf(row).slice(kind.length + 1), {
          label: row.label ?? row.name,
          ...(kind === "metric"
            ? hrefOf(
                linked(ui, "metric", {
                  dataset: row.dataset ?? "",
                  name: row.name,
                }),
              )
            : kind === "term"
              ? hrefOf(linked(ui, "term", { name: row.name }))
              : kind === "source"
                ? // A data source has no link kind: ours while the catalog is served.
                  {
                    href: served(ui, "catalog")
                      ? `/catalog/data-sources/${encode(row.id)}`
                      : null,
                    link_target: null,
                  }
                : hrefOf(linked(ui, "model", { name: row.name }))),
          state: "ok",
        });
      }
      for (const item of items)
        if (
          ["metric", "model", "term", "source"].includes(item.kind) &&
          !matched.has(targetKey(item.kind, item.target))
        )
          gone(item.kind, item.target);
    }

    const views = names("view");
    if (views.length > 0) {
      const { rows } = await pool
        .query<ViewRow>(
          "select id, name, page_path, search_params from saved_view where user_id=$1 and id::text = any($2::text[])",
          [principal.id, views],
        )
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
      for (const row of rows) {
        if (visiblePages.has(row.page_path)) {
          const search = new URLSearchParams();
          for (const [key, value] of Object.entries(row.search_params))
            for (const one of Array.isArray(value) ? value : [value])
              search.append(key, one);
          const query = search.toString();
          // A saved view's parameters ride on our page only; a template link
          // is the page's own address and carries none.
          const page = linked(ui, "page", { path: row.page_path });
          put("view", row.id, {
            label: row.name,
            href:
              page.link?.startsWith("/") && query
                ? `${page.link}?${query}`
                : page.link,
            link_target: page.link_target,
            state: "ok",
          });
        }
      }
    }
    return found;
  };
}
export type TargetResolver = ReturnType<typeof createTargetResolver>;

const viewCheck = () =>
  invalidBody(
    "target",
    "a view pin's target is its saved view's id",
    "Send the id of one of your saved views as the target.",
  );
/**
 * What a person reads back for each constraint that refused their pin.
 * pin_pkey has no entry: adding reads the person's pins under their lock
 * first and answers an existing pin as unchanged, so it cannot be raised.
 */
const REFUSALS: Record<string, () => ServiceError> = {
  pin_limit: () =>
    new ServiceError(
      409,
      "pins.limit",
      "Unpin something before pinning another. You can keep up to 50 pins.",
      undefined,
      {
        field: "pins",
        value: PIN_LIMIT,
        rule: "at most 50 pins per person",
        suggestion: "Remove a pin with DELETE /api/v1/me/pins?kind=&target=.",
      },
    ),
  pin_view_owner: () => notFound("saved.target_unavailable"),
  pin_target_check: () =>
    invalidBody(
      "target",
      "a name that fits its kind, such as dataset.metric for a metric",
      "Use a target that the pins or catalog routes list for this kind.",
    ),
  pin_view_check: viewCheck,
  unstorable: () =>
    invalidBody(
      "target",
      "storable UTF-8 text",
      "Remove control characters from the target.",
    ),
};

/** The revision of a person's pins: any add, remove or reorder changes it. */
const revisionOf = (rows: readonly { kind: string; target: string }[]) =>
  createHash("sha256")
    .update(rows.map((row) => `${row.kind}\u0000${row.target}`).join("\n"))
    .digest("hex")
    .slice(0, 16);

const isView = (target: Target) => target.kind === "view";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type PinRow = { kind: Target["kind"]; target: string; position: number };

export function createPins(deps: {
  pool: pg.Pool;
  audit: AuditLog;
  resolve: TargetResolver;
  hidden?: HiddenNumbers;
}) {
  const { pool, resolve } = deps;
  const { decide, transaction } = createGate(deps);
  const lock = (principal: Principal) => `pin:${principal.id}`;
  const change = (rows: readonly PinRow[], changed: boolean) =>
    pinChangeShape.parse({
      changed,
      count: rows.length,
      revision: revisionOf(rows),
    });
  const readAll = (client: pg.Pool | pg.PoolClient, id: string) =>
    client
      .query<PinRow>(
        "select kind, target, position from pin where user_id=$1 order by position",
        [id],
      )
      .then((result) => result.rows)
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });
  /** The names a person gave their pinned views: what a view's card shows. */
  const namesOfViews = async (user: string, rows: readonly PinRow[]) => {
    const ids = rows.filter((row) => isView(row)).map((row) => row.target);
    if (ids.length === 0) return new Map<string, string>();
    const { rows: views } = await pool
      .query<{ id: string; name: string }>(
        "select id::text as id, name from saved_view where user_id=$1 and id::text = any($2::text[])",
        [user, ids],
      )
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });
    return new Map(views.map((view) => [view.id, view.name]));
  };
  return {
    list(principal: Principal, requestId: string) {
      return decide(
        "pin",
        principal,
        requestId,
        "describe",
        "list",
        async (allow) => {
          const rows = await readAll(pool, principal.id);
          const [found, viewNames] = await Promise.all([
            resolve(principal, rows, requestId),
            namesOfViews(principal.id, rows),
          ]);
          // A pinned metric the person may open and not see the number of
          // says so, so their home draws no empty tile and they can unpin it.
          const open = rows.filter(
            (row) =>
              row.kind === "metric" &&
              found.get(targetKey(row.kind, row.target))?.state === "ok",
          );
          const unseen = await deps.hidden?.(
            principal,
            open.map(({ target }) => {
              const dot = target.indexOf(".");
              return {
                dataset: target.slice(0, dot),
                metric: target.slice(dot + 1),
              };
            }),
            requestId,
          );
          // Every pin keeps its place: one the person may no longer open,
          // hidden or deleted, is the same card under the name they stored.
          const items = rows.map((row) => {
            const resolved = found.get(targetKey(row.kind, row.target));
            return pinItemShape.parse({
              ...row,
              ...(resolved?.state === "ok"
                ? {
                    ...resolved,
                    ...(row.kind === "metric" &&
                      unseen?.has(row.target) && { state: "hidden" }),
                  }
                : noLongerAvailable(
                    isView(row)
                      ? (viewNames.get(row.target) ?? "A saved view")
                      : row.target,
                  )),
            });
          });
          await allow();
          return pinsShape.parse({ items, revision: revisionOf(rows) });
        },
      );
    },
    add(principal: Principal, requestId: string, input: Target) {
      return decide(
        "pin",
        principal,
        requestId,
        "add",
        "new",
        async (allow) => {
          if (isView(input) && !UUID.test(input.target)) throw viewCheck();
          const found = await resolve(principal, [input], requestId);
          if (found.get(targetKey(input.kind, input.target))?.state !== "ok")
            throw notFound("saved.target_unavailable");
          return transaction(lock(principal), async (client) => {
            const rows = await readAll(client, principal.id);
            if (
              rows.some(
                (row) => row.kind === input.kind && row.target === input.target,
              )
            ) {
              await allow(`${input.kind}:${input.target}`);
              return change(rows, false);
            }
            const position =
              Math.max(-1, ...rows.map((row) => row.position)) + 1;
            await client
              .query(
                "insert into pin(user_id,kind,target,position,saved_view_id) values($1,$2,$3,$4,$5)",
                [
                  principal.id,
                  input.kind,
                  input.target,
                  position,
                  isView(input) ? input.target : null,
                ],
              )
              .catch((cause: unknown) => {
                throw REFUSALS[constraintOf(cause)]?.() ?? unavailable(cause);
              });
            await allow(`${input.kind}:${input.target}`);
            return change([...rows, { ...input, position }], true);
          });
        },
      );
    },
    reorder(
      principal: Principal,
      requestId: string,
      input: z.infer<typeof pinOrder>,
    ) {
      return decide("pin", principal, requestId, "reorder", "order", (allow) =>
        transaction(lock(principal), async (client) => {
          const rows = await readAll(client, principal.id);
          const current = revisionOf(rows);
          if (input.revision !== current)
            throw new ServiceError(
              409,
              "pins.revision_conflict",
              "Your pins changed since you read them. Read them again, then reorder.",
              undefined,
              {
                field: "revision",
                value: current,
                rule: "the revision must match the pins as they are now",
                suggestion: "GET /api/v1/me/pins and send its revision.",
              },
            );
          const wanted = input.order.map((one) =>
            targetKey(one.kind, one.target),
          );
          const have = new Set(
            rows.map((row) => targetKey(row.kind, row.target)),
          );
          if (
            new Set(wanted).size !== wanted.length ||
            wanted.some((key) => !have.has(key))
          )
            throw new ServiceError(
              400,
              "pins.order_invalid",
              "List each of your pins at most once.",
              undefined,
              {
                field: "order",
                value: wanted.length,
                rule: "each entry is one of your pins, with no repeats",
                suggestion:
                  "Send the kind and target of pins GET /api/v1/me/pins listed.",
              },
            );
          // Pins left out of the order keep their relative order after the listed ones.
          const listed = new Set(wanted);
          const next = [
            ...input.order,
            ...rows.filter(
              (row) => !listed.has(targetKey(row.kind, row.target)),
            ),
          ];
          await client
            .query(
              `update pin p set position = v.position
                   from unnest($2::text[], $3::text[], $4::int[]) as v(kind, target, position)
                  where p.user_id = $1 and p.kind = v.kind and p.target = v.target`,
              [
                principal.id,
                next.map((row) => row.kind),
                next.map((row) => row.target),
                next.map((_, position) => position),
              ],
            )
            .catch((cause: unknown) => {
              throw unavailable(cause);
            });
          await allow();
          return change(next as PinRow[], true);
        }),
      );
    },
    remove(principal: Principal, requestId: string, input: Target) {
      return decide("pin", principal, requestId, "remove", "target", (allow) =>
        transaction(lock(principal), async (client) => {
          const deleted = await client
            .query(
              "delete from pin where user_id=$1 and kind=$2 and target=$3",
              [principal.id, input.kind, input.target],
            )
            .catch((cause: unknown) => {
              throw unavailable(cause);
            });
          // Another person's pin answers exactly like a missing one.
          if (deleted.rowCount !== 1)
            throw notFound("saved.target_unavailable");
          await allow(`${input.kind}:${input.target}`);
          return change(await readAll(client, principal.id), true);
        }),
      );
    },
  };
}

export type Pins = ReturnType<typeof createPins>;
