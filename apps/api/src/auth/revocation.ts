import type { Pool } from "pg";

/** Seconds of clock difference between the signer and this process that a check forgives. */
export const CLOCK_TOLERANCE_SECONDS = 5;

/**
 * Whether a person's connection has ended since a token was issued, for a
 * reason the token itself cannot show: an admin revoked it, or the consent
 * it rests on is gone. Read at every request and at every refresh, on a pool
 * with a deadline: a failure refuses the request.
 *
 * Revoked: the row (src/services/connections.ts) names the person and the
 * client, and the session too for a CLI sign-in, which is bound to one. A
 * token issued up to CLOCK_TOLERANCE_SECONDS after the revocation is refused
 * with it (and up to a second more, since an issue time is rounded down to
 * the second). That covers an exchange that had read its code or device code
 * before the revoke deleted it and issued its tokens just after, and a
 * database clock that differs from this process's by less than the tolerance.
 * A person who allows the same client again inside it gets tokens that
 * fail, and allows once more.
 *
 * No consent: a client that needs one (needsConsent) is good only while a
 * consent row exists that was made no later than the token (within the same
 * tolerance), so a person who allows the client again does not bring back a
 * token issued before that consent, and a token from an exchange that finished long after
 * the revoke, past the tolerance, is refused too. The tolerance is the
 * backstop for the CLI, which makes no consent.
 */
export async function connectionEnded(
  pool: Pick<Pool, "query">,
  grant: {
    userId: string;
    clientId: string;
    sessionId: string | null;
    consentRequired: boolean;
  },
  issuedAt: Date,
): Promise<boolean> {
  const { rows } = await pool.query<{ ended: boolean }>(
    `select exists (
         select 1 from oauth_revocation
         where user_id = $1 and client_id = $2
           and (session_id is null or session_id = $3)
           and revoked_at >= $4::timestamptz - make_interval(secs => $5)
       ) or ($6 and not exists (
         select 1 from oauth_consent where user_id = $1 and client_id = $2
           and created_at <= $7::timestamp + make_interval(secs => $5)
       )) as ended`,
    [
      grant.userId,
      grant.clientId,
      grant.sessionId,
      issuedAt,
      CLOCK_TOLERANCE_SECONDS,
      grant.consentRequired,
      // The consent's created_at is a UTC wall time (timestamp without a zone).
      issuedAt.toISOString(),
    ],
  );
  return rows[0]?.ended !== false;
}
