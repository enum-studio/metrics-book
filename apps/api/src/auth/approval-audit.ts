import { randomUUID } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthMiddleware,
  getSessionFromCtx,
} from "better-auth/api";
import type { Pool } from "pg";
import { databaseRolesForUser } from "../access/database-access.js";
import type { AuditLog } from "../audit/audit-log.js";
import { field } from "./oauth.js";

/** Names the request's id for the row; app.ts sets it on the answers it passes on. */
export const REQUEST_ID_HEADER = "x-request-id";

const CONSENT = "/oauth2/consent";
const DEVICE_ANSWERS = ["/device/approve", "/device/deny"];

type Asked = { clientId: string; scopes: string };

/**
 * Records a person's answer to a client that asks to connect: Allow or Deny on
 * the consent page (a connector or a declared app) and on the device page (the
 * command line). One `approve_connection` row names the person, the client, the
 * scopes and the browser session the answer came from. No code, token or signed
 * query goes in it.
 *
 * The row is written before the answer takes effect, as a revocation's is. If
 * it cannot be written, the answer is refused with 503 and nothing changes: no
 * consent, no code, no session on the device code. The row says what the person
 * answered; the provider can still refuse the request after it.
 *
 * Its place among the plugins matters (oauth.ts). It stands after the provider,
 * whose own hook refuses a query it did not sign before this one reads it, and
 * before the guard that puts the approving session on a device code.
 *
 * An answer to a request that was never put to this person (an unsigned or
 * expired query, another person's device code, one already answered) records
 * nothing here, and the provider refuses it.
 */
export function approvalAudit(deps: {
  pool: Pool;
  audit: AuditLog;
}): BetterAuthPlugin {
  return {
    id: "approval-audit",
    hooks: {
      before: [
        {
          matcher: ({ path }) =>
            path === CONSENT ||
            (path !== undefined && DEVICE_ANSWERS.includes(path)),
          handler: createAuthMiddleware(async (context) => {
            const session = await getSessionFromCtx(context);
            if (session === null) return;
            const { user } = session;
            const consented = (): Asked | null => {
              // The provider's hook has checked its signature and its expiry.
              const signed = field(context.body, "oauth_query");
              if (typeof signed !== "string") return null;
              const query = new URLSearchParams(signed);
              const clientId = query.get("client_id");
              return clientId === null
                ? null
                : { clientId, scopes: query.get("scope") ?? "" };
            };
            const typed = async (): Promise<Asked | null> => {
              const userCode = field(context.body, "userCode");
              if (typeof userCode !== "string") return null;
              const code = await context.context.adapter.findOne<{
                clientId: string | null;
                scope: string | null;
                expiresAt: Date;
              }>({
                model: "deviceCode",
                where: [
                  { field: "userCode", value: userCode },
                  { field: "userId", value: user.id },
                  { field: "status", value: "pending" },
                ],
              });
              return code === null ||
                code.clientId === null ||
                code.expiresAt < new Date()
                ? null
                : { clientId: code.clientId, scopes: code.scope ?? "" };
            };
            const consent = context.path === CONSENT;
            const allowed = consent
              ? field(context.body, "accept") === true
              : context.path === "/device/approve";
            try {
              const asked = await (consent ? consented() : typed());
              if (asked === null) return;
              const grant = await databaseRolesForUser(deps.pool, user);
              await deps.audit.record({
                principal: {
                  kind: "person",
                  id: user.id,
                  roles: grant?.roles ?? [],
                  attributes: {},
                  via: "browser",
                  client_id: null,
                  sid: session.session.id,
                },
                requestId:
                  context.headers?.get(REQUEST_ID_HEADER) ?? randomUUID(),
                action: "approve_connection",
                resource: { kind: "oauth_client", id: asked.clientId },
                decision: allowed ? "allow" : "deny",
                status: "decided",
                reason: `scopes: ${asked.scopes}`,
              });
            } catch (cause) {
              context.context.logger.error(
                "An answer to a connection request was not recorded, so it was refused",
                cause,
              );
              throw new APIError("SERVICE_UNAVAILABLE", {
                code: "unavailable",
                message: "The answer was not saved. Try again.",
              });
            }
          }),
        },
      ],
    },
  };
}
