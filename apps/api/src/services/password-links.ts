import { z } from "zod";
import type { Principal } from "../access/principal.js";
import { newLinkToken } from "../auth/password.js";
import { SET_PASSWORD_PAGE } from "../auth/password-page.js";
import type { createPersonAccess } from "./access-management.js";
import { ServiceError } from "./query.js";

export const passwordLinkBody = z
  .strictObject({ email: z.string().min(3).max(254) })
  .meta({ id: "PasswordLinkRequest" });

export const passwordLinkResult = z
  .object({
    applied: z.literal(true),
    actor: z.string(),
    email: z.string(),
    /** The one-time set-password address. Shown once; never stored or logged. */
    link: z.string(),
    expires_at: z.string(),
    revoked_links: z.number().int().min(0),
    email_sent: z.literal(false),
    delivery: z.literal("manual"),
  })
  .meta({ id: "PasswordLink" });

const issued = z.object({
  id: z.uuid(),
  email: z.string(),
  expires_at: z.string(),
  revoked_links: z.number().int().min(0),
});

/**
 * An admin's one-time set-password link for a person who signs in with a
 * password (docs/decisions/password_sign_in.md). The same rules as every
 * access change: a live original person sign-in, access:write for the CLI,
 * Cerbos's admin/manage_access, the access lock and a transactional audit that
 * names the admin and the address, never the token. The database keeps only
 * the token's digest; the link is in this answer alone. A newer link revokes
 * the address's older one, so it also serves a forgotten password. The link
 * outlasts the hour of the grant it was made with, and ends when somebody
 * revokes that grant (password_link_live).
 */
export function passwordLinkIssuer(
  run: ReturnType<typeof createPersonAccess>,
  deps: { baseUrl: URL; password: boolean },
) {
  return (principal: Principal, requestId: string, body: unknown) =>
    run(
      principal,
      requestId,
      "password_link",
      () => {
        if (!deps.password)
          throw new ServiceError(
            409,
            "access.password_sign_in_off",
            "Password sign-in is off for this deployment.",
            undefined,
            {
              field: "sign_in.providers",
              rule: "stack.yml declares password",
              suggestion:
                "Add password to stack.yml's sign_in.providers, then review, build and deploy.",
            },
          );
        const parsed = passwordLinkBody.safeParse(body);
        if (!parsed.success)
          throw new ServiceError(
            400,
            "invalid_body",
            "Send the person's email address.",
            undefined,
            {
              field: "email",
              rule: "an email address of 3 to 254 characters",
              suggestion: 'Send {"email": "person@example.com"}.',
            },
          );
        return parsed.data;
      },
      async (client, _person, sessionId, channel, input) => {
        const { token, digest } = newLinkToken();
        const { rows } = await client.query<{ link: unknown }>(
          "select public.password_link_issue($1,$2,$3,$4,$5,$6,$7) as link",
          [
            principal.id,
            sessionId,
            channel,
            principal.client_id,
            requestId,
            input.email,
            digest,
          ],
        );
        const link = issued.parse(rows[0]?.link);
        const url = new URL(SET_PASSWORD_PAGE, deps.baseUrl.origin);
        url.searchParams.set("token", token);
        return {
          applied: true as const,
          actor: principal.id,
          email: link.email,
          link: url.href,
          expires_at: new Date(link.expires_at).toISOString(),
          revoked_links: link.revoked_links,
          email_sent: false as const,
          delivery: "manual" as const,
        };
      },
    );
}
