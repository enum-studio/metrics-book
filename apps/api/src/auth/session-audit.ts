import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { databaseRolesForUser } from "../access/database-access.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { Logger } from "../log.js";
import { REQUEST_ID_HEADER } from "./client-address.js";
import { describeError } from "./database-errors.js";
import { field } from "./oauth.js";

type Deps = { pool: Pool; audit: AuditLog; logger: Logger };

/**
 * The routes on which a person ends browser sessions, and the audit action of
 * each. Sign out everywhere is not here: it also ends the grants, and records
 * itself (services/connections.ts).
 */
const ENDED_BY: ReadonlyMap<string, "sign_out" | "end_session"> = new Map([
  ["/sign-out", "sign_out"],
  ["/revoke-session", "end_session"],
  ["/revoke-sessions", "end_session"],
  ["/revoke-other-sessions", "end_session"],
]);

/** What Better Auth tells a session's delete hook about the request it runs in. */
type Request = {
  path?: string | undefined;
  headers?: Headers | undefined;
  context: { session?: { session: { id: string } } | null };
};

/**
 * Records that a person ended a browser session: one row, naming the session
 * and the one the request came with. No token goes in it. It runs after the
 * session is gone.
 *
 * A row that cannot be written is logged, with every id the row would have
 * had, and the session stays ended. Every other audited request is refused
 * then, but here a refusal would keep somebody signed in on a computer they
 * are leaving.
 */
export async function recordSessionEnd(
  deps: Deps,
  end: {
    action: "sign_out" | "end_session";
    personId: string;
    sessionId: string;
    /** The session the request came with, when the library names one. */
    by: string | undefined;
    requestId: string;
  },
): Promise<void> {
  try {
    const grant = await databaseRolesForUser(deps.pool, end.personId);
    await deps.audit.record({
      principal: {
        kind: "person",
        id: end.personId,
        roles: grant?.roles ?? [],
        attributes: {},
        via: "browser",
        client_id: null,
        sid: end.by,
      },
      requestId: end.requestId,
      action: end.action,
      resource: { kind: "session", id: end.sessionId },
      decision: "allow",
      status: "ok",
    });
  } catch (error) {
    deps.logger.error("A session ended without its audit row", {
      request_id: end.requestId,
      action: end.action,
      person_id: end.personId,
      session_id: end.sessionId,
      by_session_id: end.by ?? null,
      ...describeError(error),
    });
  }
}

/** Better Auth's hook after it deleted a session: a row for each live one a person ended. */
export async function afterSessionDelete(
  deps: Deps,
  ended: { id: string; userId: string; expiresAt: Date },
  request: Request | null,
): Promise<void> {
  const action = ENDED_BY.get(request?.path ?? "");
  // One past its end was over already. Reading it deletes it too.
  if (action === undefined || ended.expiresAt <= new Date()) return;
  const requestId = request?.headers?.get(REQUEST_ID_HEADER) ?? randomUUID();
  // An admin's view as somebody, signed out of without the cookie that names
  // the admin: the view ended, and the person viewed did nothing.
  if (action === "sign_out" && field(ended, "impersonatedBy")) {
    try {
      await deps.pool.query(
        `select public.impersonation_end(id, 'sign_out', $2::uuid)
         from public.access_impersonation where target_session_id = $1`,
        [ended.id, requestId],
      );
    } catch (error) {
      deps.logger.error(
        "A view as another person ended without its audit row",
        {
          request_id: requestId,
          session_id: ended.id,
          person_id: ended.userId,
          admin_id: String(field(ended, "impersonatedBy")),
          ...describeError(error),
        },
      );
    }
    return;
  }
  await recordSessionEnd(deps, {
    action,
    personId: ended.userId,
    sessionId: ended.id,
    // Signing out ends the session it comes with.
    by: action === "sign_out" ? ended.id : request?.context.session?.session.id,
    requestId,
  });
}
