import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { databaseRolesForUser } from "../access/database-access.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { Logger } from "../log.js";
import { REQUEST_ID_HEADER } from "./client-address.js";
import { describeError } from "./database-errors.js";

/**
 * The routes on which a person ends browser sessions, and the audit action of
 * each. Sign out everywhere is not here: it also ends the grants, and records
 * itself (services/connections.ts). Nor is leaving a view as another person,
 * which the impersonation record tells.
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
 * Records that a person ended a browser session: one row for each session that
 * was still live, naming it and the session the request came with. No token
 * goes in it. It runs after the session is gone.
 *
 * A row that cannot be written is logged and the session stays ended. Every
 * other audited request is refused then, but here a refusal would keep
 * somebody signed in on a computer they are leaving.
 */
export async function recordEndedSession(
  deps: { pool: Pool; audit: AuditLog; logger: Logger },
  ended: { id: string; userId: string; expiresAt: Date },
  request: Request | null,
): Promise<void> {
  const action = ENDED_BY.get(request?.path ?? "");
  // One past its end was over already. Reading it deletes it too.
  if (action === undefined || ended.expiresAt <= new Date()) return;
  try {
    const grant = await databaseRolesForUser(deps.pool, ended.userId);
    await deps.audit.record({
      principal: {
        kind: "person",
        id: ended.userId,
        roles: grant?.roles ?? [],
        attributes: {},
        via: "browser",
        client_id: null,
        // Signing out ends the session it comes with.
        sid:
          action === "sign_out"
            ? ended.id
            : request?.context.session?.session.id,
      },
      requestId: request?.headers?.get(REQUEST_ID_HEADER) ?? randomUUID(),
      action,
      resource: { kind: "session", id: ended.id },
      decision: "allow",
      status: "ok",
    });
  } catch (error) {
    deps.logger.error(
      "A session ended without its audit row",
      describeError(error),
    );
  }
}
