import type { Pool } from "pg";
import type { Principal } from "../access/principal.js";
import { type AdminActions, guarded } from "./admin-action.js";
import type { ServiceCode } from "./codes.js";
import { ServiceError } from "./query.js";

export type AuditPage = {
  /** Newest first. */
  events: Record<string, unknown>[];
  /** Pass as `cursor` for the next page; null on the last. */
  next_cursor: string | null;
};

export interface AuditRead {
  read(
    principal: Principal,
    requestId: string,
    /** Every query parameter of the request, repeats included. */
    query: Map<string, string[]>,
  ): Promise<AuditPage>;
}

export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 200;

/** The filters, and what each is compared with. Anything else is refused. */
const COLUMNS = {
  principal: "principal_id",
  decision: "decision",
  dataset: "dataset",
  status: "status",
  via: "via",
} as const;
type ColumnFilter = keyof typeof COLUMNS;
type Filter = ColumnFilter | "from" | "to" | "cursor" | "limit";
const FILTERS: string[] = [
  ...Object.keys(COLUMNS),
  "from",
  "to",
  "cursor",
  "limit",
];
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;
const FORBIDDEN =
  "Reading the audit log needs a person with the admin role (read_audit). Ask an admin to change your roles through People or mb access.";

const refuse = (code: ServiceCode, message: string) =>
  new ServiceError(400, code, message);

/** The one value of a filter, or null when it is not given. */
function single(query: Map<string, string[]>, field: Filter): string | null {
  const values = query.get(field) ?? [];
  if (values.length > 1)
    throw refuse(
      `invalid_${field}`,
      `${field} was given ${String(values.length)} times; give it once.`,
    );
  return values[0] ?? null;
}

/** Whether the date part names a day the calendar has: 2026-02-30 survives Date.parse as March, so it is read back. */
function dayExists(given: string): boolean {
  const [year, month, day] = given.slice(0, 10).split("-").map(Number);
  const read = new Date(Date.UTC(year ?? 0, (month ?? 0) - 1, day ?? 0));
  return (
    read.getUTCFullYear() === year &&
    read.getUTCMonth() === (month ?? 0) - 1 &&
    read.getUTCDate() === day
  );
}

function instant(query: Map<string, string[]>, field: "from" | "to") {
  const given = single(query, field);
  if (given === null) return null;
  if (
    !ISO_TIME.test(given) ||
    Number.isNaN(Date.parse(given)) ||
    !dayExists(given)
  )
    throw refuse(
      `invalid_${field}`,
      `${field} is a time like 2026-10-25T09:00:00Z, with its zone.`,
    );
  return given;
}

/** (at, id) of the last event of a page, as Postgres prints them: the microseconds survive. */
const CURSOR = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)\|(\d{1,18})$/;

/**
 * Reads audit_event through api_rw, which can only select it. Filters are an
 * allowlist; a page is newest first and ends at a cursor made of the last
 * event's time and id, so rows written while an admin pages never shift it.
 * The read is itself audited like any other admin action: it writes a
 * decided row and then a result row, both visible to the next read (filter
 * status=decided or status=ok to tell them apart).
 */
export function createAuditRead(deps: {
  pool: Pool;
  act: AdminActions;
  redactCuration?: (
    principal: Principal,
    values: unknown[],
  ) => Promise<unknown[]>;
}): AuditRead {
  const { pool, act } = deps;

  function parse(query: Map<string, string[]>) {
    const unknown = [...query.keys()].find((field) => !FILTERS.includes(field));
    if (unknown !== undefined)
      throw refuse(
        "unknown_filter",
        `There is no filter ${unknown.slice(0, 40)}. The filters are ${FILTERS.join(", ")}.`,
      );
    const filters = Object.fromEntries(
      Object.keys(COLUMNS).map((field) => [
        field,
        single(query, field as ColumnFilter),
      ]),
    );
    if (
      filters.decision !== null &&
      filters.decision !== "allow" &&
      filters.decision !== "deny"
    )
      throw refuse("invalid_decision", "decision is allow or deny.");
    if (
      filters.via !== null &&
      ![
        "browser",
        "mcp",
        "api",
        "cli",
        "download_link",
        "web",
        "alert_check",
        "alert_test",
      ].includes(String(filters.via))
    )
      throw refuse(
        "invalid_via",
        "via is browser, mcp, api, cli, download_link, web, alert_check or alert_test.",
      );
    const from = instant(query, "from");
    const to = instant(query, "to");
    const cursor = single(query, "cursor");
    const parts =
      cursor === null
        ? null
        : CURSOR.exec(Buffer.from(cursor, "base64url").toString());
    if (cursor !== null && parts === null)
      throw refuse(
        "invalid_cursor",
        "cursor is the next_cursor of a previous page, unchanged.",
      );
    const asked = single(query, "limit");
    const limit = asked === null ? DEFAULT_PAGE : Number(asked);
    if (!/^\d{1,4}$/.test(asked ?? "1") || limit < 1 || limit > MAX_PAGE)
      throw refuse(
        "invalid_limit",
        `limit is a whole number from 1 to ${String(MAX_PAGE)}; the default is ${String(DEFAULT_PAGE)}.`,
      );
    return {
      values: [
        filters.principal,
        filters.decision,
        filters.dataset,
        filters.status,
        filters.via,
        from,
        to,
        parts?.[1] ?? null,
        parts?.[2] ?? null,
        limit + 1,
      ],
      limit,
    };
  }

  return {
    read: (principal, requestId, query) =>
      guarded(() =>
        act({
          principal,
          requestId,
          action: "read_audit",
          permission: "read_audit",
          resourceId: "audit_event",
          forbidden: FORBIDDEN,
          // The allowlisted filters by name, and only how many others there
          // were: what a caller typed (a key, say) is never written down.
          detail: () => {
            const keys = [...query.keys()];
            const known = keys.filter((key) => FILTERS.includes(key)).sort();
            const unknown = keys.length - known.length;
            return Promise.resolve(
              `filters ${known.join(",")}${unknown > 0 ? `; ${String(unknown)} unknown` : ""}`,
            );
          },
          work: async () => {
            const { values, limit } = parse(query);
            const { rows } = await pool.query<Record<string, unknown>>(
              `select audit_event.id::text, to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at,
               principal_kind, principal_id, case when reason='unverified_principal' then 'Unverified claim'
                 else coalesce(u.email, principal_id) end as principal_label, via, client_id, session_id, request_id,
               action, resource_kind, resource_id, decision, reason, dataset, metrics,
               actor_person_id, actor_session_id, impersonation_id, preview_actor_id, prefetch_id, "before", "after",
               rows, bytes, duration_ms, status, error
             from audit_event left join "user" u on principal_kind = 'person' and u.id = principal_id
             where ($1::text is null or principal_id = $1)
               and ($2::text is null or decision = $2) and ($3::text is null or dataset = $3)
               and ($4::text is null or status = $4) and ($5::text is null or via = $5)
               and ($6::timestamptz is null or at >= $6) and ($7::timestamptz is null or at < $7)
               and ($8::timestamptz is null or (at, audit_event.id) < ($8, $9::bigint))
             order by audit_event.at desc, audit_event.id desc limit $10`,
              values,
            );
            const events = rows.slice(0, limit);
            const snapshots: {
              event: Record<string, unknown>;
              field: "before" | "after";
            }[] = [];
            for (const event of events)
              if (
                event.action === "access_curation_replace" ||
                event.action === "access_curation_clear"
              ) {
                for (const field of ["before", "after"] as const) {
                  if (event[field] !== null) snapshots.push({ event, field });
                }
              }
            if (snapshots.length > 0) {
              // Resolve current permissions once for every historic snapshot on this page.
              const redacted = deps.redactCuration
                ? await deps.redactCuration(
                    principal,
                    snapshots.map(({ event, field }) => event[field]),
                  )
                : [];
              snapshots.forEach(({ event, field }, index) => {
                event[field] = redacted[index] ?? null;
              });
            }
            const last = events.at(-1);
            return {
              events,
              next_cursor:
                rows.length > limit && last !== undefined
                  ? Buffer.from(
                      `${String(last.at)}|${String(last.id)}`,
                    ).toString("base64url")
                  : null,
            };
          },
          reasonOf: (done) => `${String(done.events.length)} events`,
        }),
      ),
  };
}
