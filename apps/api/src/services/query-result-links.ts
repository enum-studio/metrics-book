import { unavailable } from "./query.js";
import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import type { Connection, Principal } from "../access/principal.js";
import type { Auth } from "../auth/auth.js";
import { credentialPrincipal } from "../auth/authenticate.js";

// A failed hosted-client download can retry without granting day-long access.
const LINK_TTL_MS = 15 * 60 * 1000;

/**
 * Whether a principal's CSV link is the result's own relative path, which its
 * session or export credential opens, rather than a minted bearer link.
 */
export function servesResultPath(principal: Principal): boolean {
  return (
    principal.page_export !== undefined ||
    principal.impersonation !== undefined ||
    principal.kind === "anonymous" ||
    principal.via === "browser"
  );
}
export const resultPath = (resultId: string) =>
  `/api/v1/query-results/${resultId}.csv`;

export function createQueryResultLinks({
  pool,
  auth,
  clock,
}: {
  pool: Pool;
  auth: Auth;
  clock?: () => Date;
}) {
  return {
    async mint(
      resultId: string,
      principal: Principal,
      connection: Connection | undefined,
    ): Promise<{ url: string; expiresAt: string }> {
      if (principal.page_export)
        return {
          url: resultPath(resultId),
          expiresAt: new Date().toISOString(),
        };
      if (principal.impersonation)
        return {
          url: resultPath(resultId),
          expiresAt: principal.impersonation.expires_at,
        };
      if (principal.kind === "anonymous" || principal.via === "browser") {
        const {
          rows: [result],
        } = await pool.query<{ expires_at: Date }>(
          "select expires_at from query_result where id=$1 and principal_kind=$2 and principal_id=$3 and expires_at > now()",
          [resultId, principal.kind, principal.id],
        );
        if (!result) throw unavailable();
        return {
          url: resultPath(resultId),
          expiresAt: result.expires_at.toISOString(),
        };
      }
      if (!connection) throw unavailable();
      const token = `mb_dl_${randomBytes(32).toString("base64url")}`;
      const {
        rows: [stored],
      } = await pool
        .query<{ expires_at: Date }>(
          "insert into query_result_link (digest,result_id,principal_kind,principal_id,expires_at,connection) values ($1,$2,$3,$4,coalesce($5::timestamptz,now()) + $7 * interval '1 millisecond',$6) returning expires_at",
          [
            createHash("sha256").update(token).digest(),
            resultId,
            principal.kind,
            principal.id,
            clock?.() ?? null,
            connection,
            LINK_TTL_MS,
          ],
        )
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
      if (!stored) throw new Error("Link insert returned no expiry");
      return {
        url: `/api/v1/downloads/${token}.csv`,
        expiresAt: stored.expires_at.toISOString(),
      };
    },
    async resolve(
      token: string,
      address: string | null = null,
    ): Promise<{ resultId: string; principal: Principal } | undefined> {
      const {
        rows: [link],
      } = await pool.query<{
        result_id: string;
        principal_kind: Principal["kind"];
        principal_id: string;
        connection: Connection;
        at: Date;
      }>(
        "select result_id,principal_kind,principal_id,connection,coalesce($2::timestamptz,now()) as at from query_result_link where digest=$1 and revoked_at is null and expires_at > coalesce($2::timestamptz,now())",
        [createHash("sha256").update(token).digest(), clock?.() ?? null],
      );
      if (!link) return;
      const principal = await credentialPrincipal(
        auth,
        {
          kind: link.principal_kind,
          id: link.principal_id,
          via: "download_link",
        },
        link.connection,
        address,
        link.at,
      );
      return principal === null
        ? undefined
        : { resultId: link.result_id, principal };
    },
  };
}
export type QueryResultLinks = ReturnType<typeof createQueryResultLinks>;
