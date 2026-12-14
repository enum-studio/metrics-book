import { createHash } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { Principal } from "../access/principal.js";
import { type AuditLog, AuditUnavailable } from "../audit/audit-log.js";
import { pageReadInput, type PageReadInput } from "./page-read.js";
import { readsInBrowser } from "./query.js";
import type { RateLimiter } from "./rate-limit.js";
import { unavailable } from "./service-error.js";

// The browser may read a page ahead of a click (docs/decisions/page_prefetch.md).
// Such a read is the same request, with the same sign-in, Cerbos decisions,
// masking and audit rows. Its mark only keeps it out of usage counts, puts it
// behind readers who wait, and holds it to half of the person's browser reads.

/** The header a browser names its prefetch in: a UUID it made for one hover. */
export const PREFETCH_HEADER = "x-page-prefetch";
/** How long after a prefetch its page may still be reported as opened. */
export const OPENED_WITHIN_SECONDS = 60;

const nonce = z.uuid();

/**
 * The id the audit rows of one prefetch carry. It is made from the browser's
 * UUID, the person, the page and what was read, so only the same person naming
 * the same page and filters arrives at it, and nothing else has to be kept.
 */
function prefetchId(
  name: string,
  principal: Principal,
  path: string,
  read: Pick<PageReadInput, "filters" | "parameter"> | undefined,
): string {
  const filters = Object.entries(read?.filters ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const hex = createHash("sha256")
    .update(
      JSON.stringify([
        name.toLowerCase(),
        principal.kind,
        principal.id,
        path,
        read === undefined ? "definition" : [filters, read.parameter ?? null],
      ]),
    )
    .digest("hex");
  // A UUID of the caller's own making (RFC 9562, version 8).
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

/**
 * The principal a request reads as: marked when a person's own browser
 * session names a prefetch, and as it was otherwise. A token, a service
 * account, a visitor and a view as another person are never marked, and
 * neither is a read of a plan or of some blocks: they count as they always do.
 */
export function prefetching(
  principal: Principal,
  header: string | undefined,
  path: string,
  read?: PageReadInput,
): Principal {
  const name = nonce.safeParse(header);
  if (
    !name.success ||
    !readsInBrowser(principal) ||
    principal.impersonation !== undefined ||
    read?.plan === true ||
    read?.blocks !== undefined
  )
    return principal;
  return {
    ...principal,
    prefetch: { id: prefetchId(name.data, principal, path, read) },
  };
}

export const openedInput = z.strictObject({
  /** The UUID the page's definition was read ahead with, when the page took it. */
  definition: nonce.optional(),
  /** The data read the page took: its UUID, and its filters and entity as sent. */
  read: pageReadInput
    .pick({ filters: true, parameter: true })
    .extend({ prefetch: nonce })
    .optional(),
});
export const openedAnswer = z.object({
  /** Whether the visit was counted; anything that names no prefetch is ignored. */
  opened: z.boolean(),
});

export type OpenedPages = ReturnType<typeof createOpenedPages>;

/**
 * Records that a person opened a page the browser had read ahead, so its rows
 * count as use. It is taken once, from the same person, page and filters,
 * shortly after the prefetch. Anything else changes nothing and says so.
 */
export function createOpenedPages(deps: {
  pool: pg.Pool;
  audit: AuditLog;
  limiter: RateLimiter;
}) {
  const { pool, audit, limiter } = deps;
  const open = async (principal: Principal, requestId: string, id: string) => {
    const { rows } = await pool
      .query<{ resource_id: string }>(
        `select resource_id from audit_event
          where prefetch_id = $1 and principal_kind = $2 and principal_id = $3
            and action = 'view' and resource_kind = 'page' and decision = 'allow'
            and at > now() - make_interval(secs => $4::int)
          limit 1`,
        [id, principal.kind, principal.id, OPENED_WITHIN_SECONDS],
      )
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });
    const [row] = rows;
    if (row === undefined) return false;
    try {
      await audit.record({
        principal: { ...principal, prefetch: { id } },
        requestId,
        action: "open_prefetch",
        resource: { kind: "page", id: row.resource_id },
        decision: "allow",
        status: "ok",
      });
      return true;
    } catch (error) {
      // audit_event_open_prefetch_uidx: it was opened already.
      if (error instanceof AuditUnavailable && isUnique(error.cause))
        return false;
      throw unavailable(error);
    }
  };
  return {
    async record(
      principal: Principal,
      path: string,
      requestId: string,
      input: z.output<typeof openedInput>,
    ): Promise<z.infer<typeof openedAnswer>> {
      const { definition, read } = input;
      const ids = [
        prefetching(principal, definition, path),
        prefetching(
          principal,
          read?.prefetch,
          path,
          read && { filters: read.filters, parameter: read.parameter },
        ),
      ].flatMap(({ prefetch }) =>
        prefetch === undefined ? [] : [prefetch.id],
      );
      if (ids.length === 0) return { opened: false };
      const taken = await limiter
        .take(principal, "recent_visit")
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
      if (!taken.allowed) return { opened: false };
      const opened = await Promise.all(
        ids.map((id) => open(principal, requestId, id)),
      );
      return { opened: opened.includes(true) };
    },
  };
}

const isUnique = (cause: unknown) =>
  typeof cause === "object" &&
  cause !== null &&
  Reflect.get(cause, "code") === "23505";
