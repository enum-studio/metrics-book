import type pg from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import { validPagePath } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { invalidName } from "./audit-name.js";
import { unavailable } from "./query.js";
import { notFound, ServiceError } from "./service-error.js";
import type { openPages } from "./visibility.js";

/**
 * A person's saved filters of one page (docs/specs/2026-11-30-web-polish-port.md,
 * D3). The saved_view constraints decide what is valid; these shapes only
 * read the request and describe the answer.
 */
const searchParams = z.record(
  z.string(),
  z.union([z.string(), z.array(z.string())]),
);
export const savedViewInput = z.strictObject({
  page_path: z.string(),
  name: z.string().trim(),
  search_params: searchParams,
});
export const savedViewQuery = z.strictObject({
  page: z.string().max(512).optional(),
});
export const savedViewId = z.strictObject({ id: z.uuid() });
export const savedViewShape = z.object({
  id: z.uuid(),
  page_path: z.string(),
  name: z.string(),
  search_params: searchParams,
  created_at: z.iso.datetime({ offset: true }),
});
export const savedViewsShape = z.object({ views: z.array(savedViewShape) });
export const removedSavedViewShape = z.object({ removed: z.literal(true) });

type Input = z.infer<typeof savedViewInput>;
type Action = "list" | "create" | "remove";
type Row = {
  id: string;
  page_path: string;
  name: string;
  search_params: Record<string, string | string[]>;
  created_at: Date;
};

const COLUMNS = "id,page_path,name,search_params,created_at";
const LIST_LIMIT = 200;
/** How many views one person keeps; the saved_view_guard trigger holds it. */
export const VIEW_LIMIT = 100;
/** Invalid text representation, untranslatable or unsupported character. */
const UNSTORABLE = new Set(["22P02", "22P05", "22021"]);

/** What a person reads back for each constraint that refused their view. */
const REFUSALS: Record<string, () => ServiceError> = {
  saved_view_owner_page_name: () =>
    new ServiceError(
      409,
      "views.name_exists",
      "You already have a view with this name on this page.",
      undefined,
      {
        field: "name",
        rule: "unique per person and page",
        suggestion: "Choose another name or delete the old view first.",
      },
    ),
  saved_view_name: () =>
    new ServiceError(
      400,
      "invalid_body",
      "Use a name of 1 to 60 characters with no control characters.",
      undefined,
      {
        field: "name",
        rule: "1 to 60 characters after trimming",
        suggestion:
          "Name the view in a few words, such as Nordics last quarter.",
      },
    ),
  saved_view_page_path: () =>
    new ServiceError(
      400,
      "invalid_body",
      "Use the page's path, such as sales/overview.",
      undefined,
      {
        field: "page_path",
        rule: "1 to 512 characters of plain path segments",
        suggestion: "Send the path of the page the view filters.",
      },
    ),
  saved_view_search_params: () =>
    new ServiceError(
      400,
      "invalid_body",
      "Send the page's search params as an object of strings or string lists, at most 4 KB.",
      undefined,
      {
        field: "search_params",
        rule: "object of string or string-array values, at most 4096 bytes",
        suggestion: "Save fewer filters in one view.",
      },
    ),
};

REFUSALS.saved_view_limit = () =>
  new ServiceError(
    409,
    "views.limit_reached",
    "Delete a saved view before adding another. You can keep up to 100.",
    undefined,
    {
      field: "views",
      value: VIEW_LIMIT,
      rule: "at most 100 saved views per person",
      suggestion:
        "Delete a view you no longer use with DELETE /api/v1/me/views/{id}.",
    },
  );

/** The list's page filter when it is not a page path. */
const invalidPage = () =>
  new ServiceError(
    400,
    "invalid_body",
    "Use the page's path, such as sales/overview.",
    undefined,
    {
      field: "page",
      rule: "plain path segments: no control characters, backslash, empty, . or ..",
      suggestion:
        "Send the path of a page, or leave page out to list every view.",
    },
  );

REFUSALS.unstorable = () =>
  new ServiceError(
    400,
    "invalid_body",
    "Send the view as text without NUL or other characters Postgres cannot store.",
    undefined,
    {
      field: "body",
      rule: "storable UTF-8 text",
      suggestion: "Remove control characters from the name, path and filters.",
    },
  );

export function createSavedViews(deps: {
  pool: pg.Pool;
  audit: AuditLog;
  /** An assistant is listed no view of a page it may not open. */
  assistants?: {
    authorizer: Pick<Authorizer, "forAssistant">;
    openPages: ReturnType<typeof openPages>;
  };
}) {
  const { pool, audit } = deps;
  async function record(
    principal: Principal,
    requestId: string,
    action: Action,
    id: string,
    error?: ServiceError,
  ) {
    try {
      await audit.record({
        principal,
        requestId,
        action,
        resource: { kind: "saved_view", id },
        decision: error ? "deny" : "allow",
        status: error?.code ?? "ok",
      });
    } catch (cause) {
      throw unavailable(cause);
    }
  }
  /** A view belongs to one person's own sign-in: no service account, demo visitor, impersonation or export. */
  function requireOwnSignIn(principal: Principal) {
    const own =
      principal.kind === "person" &&
      !principal.impersonation &&
      !principal.page_export &&
      (principal.via === "browser" ||
        (["api", "cli"].includes(principal.via) &&
          principal.client_id === "mb-cli"));
    if (!own)
      throw new ServiceError(
        403,
        "views.person_required",
        "Saved views belong to a person. Sign in as yourself in the browser or the Metrics Book CLI.",
        undefined,
        {
          field: "principal",
          rule: "a person's own browser or mb-cli sign-in",
          suggestion: "Sign in with your own account to save views.",
        },
      );
  }
  async function decide<T>(
    principal: Principal,
    requestId: string,
    action: Action,
    id: string,
    work: (allow: (resourceId?: string) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    try {
      requireOwnSignIn(principal);
      return await work((resourceId = id) =>
        record(principal, requestId, action, resourceId),
      );
    } catch (cause) {
      if (cause instanceof ServiceError && cause.code === "unavailable")
        throw cause;
      const error = cause instanceof ServiceError ? cause : unavailable(cause);
      // An impersonating principal is not recorded here: impersonation_record
      // refuses list, create and remove. The impersonation guard
      // (auth/impersonation-guard.ts) has already written a fail-closed deny
      // row for every /api/v1/me/views call before the route, so this refusal
      // only stands behind it.
      if (!principal.impersonation)
        await record(principal, requestId, action, id, error);
      throw error;
    }
  }
  /** Runs a change with its allow audit row recorded before commit: the change never lands unaudited. */
  async function transaction<T>(work: (client: pg.PoolClient) => Promise<T>) {
    const client = await pool.connect().catch((cause: unknown) => {
      throw unavailable(cause);
    });
    try {
      await client.query("begin");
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
  /** Every view for a person; for their assistant those of pages it may open. */
  async function openTo(principal: Principal, rows: Row[]) {
    const { assistants } = deps;
    if (assistants?.authorizer.forAssistant?.(principal) !== true) return rows;
    const open = await assistants.openPages(
      principal,
      rows.map((row) => row.page_path),
    );
    return rows.filter((row) => open.has(row.page_path));
  }
  const present = (row: Row) =>
    savedViewShape.parse({ ...row, created_at: row.created_at.toISOString() });
  return {
    list(principal: Principal, requestId: string, page?: string) {
      // A page path is recorded as it is; any other text only as its digest.
      const valid = page === undefined || validPagePath(page);
      const subject =
        page === undefined ? "all" : valid ? page : invalidName(page);
      return decide(principal, requestId, "list", subject, async (allow) => {
        if (!valid) throw invalidPage();
        const { rows } = await pool
          .query<Row>(
            `select ${COLUMNS} from saved_view where user_id=$1 and ($2::text is null or page_path=$2)
             order by page_path,created_at,id limit $3`,
            [principal.id, page ?? null, LIST_LIMIT],
          )
          .catch((cause: unknown) => {
            throw unavailable(cause);
          });
        const listed = await openTo(principal, rows);
        await allow();
        return { views: listed.map(present) };
      });
    },
    create(principal: Principal, requestId: string, input: Input) {
      return decide(principal, requestId, "create", "new", (allow) =>
        transaction(async (client) => {
          const rows = await client
            .query<Row>(
              `insert into saved_view(user_id,page_path,name,search_params) values($1,$2,$3,$4::jsonb) returning ${COLUMNS}`,
              [
                principal.id,
                input.page_path,
                input.name,
                JSON.stringify(input.search_params),
              ],
            )
            .then(
              (result) => result.rows,
              (cause: unknown) => {
                const failure =
                  typeof cause === "object" && cause !== null
                    ? (cause as { constraint?: unknown; code?: unknown })
                    : {};
                // Text Postgres cannot store, such as a NUL character, refuses
                // like a broken constraint, never as an outage.
                const constraint = UNSTORABLE.has(String(failure.code))
                  ? "unstorable"
                  : String(failure.constraint);
                throw REFUSALS[constraint]?.() ?? cause;
              },
            );
          const [row] = rows;
          if (row === undefined) throw unavailable();
          const created = present(row);
          await allow(created.id);
          return created;
        }),
      );
    },
    remove(principal: Principal, requestId: string, { id }: { id: string }) {
      return decide(principal, requestId, "remove", id, (allow) =>
        transaction(async (client) => {
          const deleted = await client
            .query("delete from saved_view where user_id=$1 and id=$2", [
              principal.id,
              id,
            ])
            .catch((cause: unknown) => {
              throw unavailable(cause);
            });
          // Another person's view answers exactly like a missing one.
          if (deleted.rowCount !== 1) throw notFound("not_found");
          await allow();
          return { removed: true as const };
        }),
      );
    },
  };
}

export type SavedViews = ReturnType<typeof createSavedViews>;
