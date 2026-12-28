import type { Pool } from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { accessVersion } from "../access/reader-shape.js";
import type { AuditLog } from "../audit/audit-log.js";
import { appOfClient } from "../auth/client-ids.js";
import { inputEcho } from "./input-echo.js";
import { guarded } from "./admin-action.js";
import { notFound, ServiceError, unavailable } from "./query.js";
import { SECRET_SECTION, secretsRefusal } from "./secrets.js";

export const themeChoice = z.enum(["system", "light", "dark"]);
export const profile = z.object({
  kind: z.enum(["person", "anonymous"]),
  id: z.string(),
  email: z.string(),
  name: z.string(),
  theme: themeChoice,
  may_admin: z.boolean(),
  /**
   * Whether the Secrets section opens for this caller. Always sent; optional
   * because an api from before it sends none, which reads as no.
   */
  may_open_secrets: z.boolean().optional(),
  /**
   * The version of the reader's access: a digest of its roles and the
   * attributes row rules and masking read. A browser drops the screens and
   * answers it kept when it changes.
   */
  access_version: z.string(),
  page_read_concurrency: z.number().int().min(1).max(4).optional(),
  /** Sent only where the project turns Ask AI in search on. */
  ask_in_search: z.literal(true).optional(),
  /** What the project calls Ask AI's assistant. Sent only where it has a name. */
  ask_in_search_name: z.string().optional(),
});
type Person = Omit<
  z.infer<typeof profile>,
  | "may_admin"
  | "may_open_secrets"
  | "kind"
  | "access_version"
  | "ask_in_search"
  | "ask_in_search_name"
>;

export function requireSession(
  principal: Principal,
  message = "Use your own signed-in browser session to read or change your preferences.",
): void {
  if (principal.kind !== "person" || principal.via !== "browser")
    throw new ServiceError(403, "forbidden", message);
}

/**
 * Whether a person reads through a declared app's token (access/apps.yml,
 * an app:<name> client) for /api/v1 that holds `profile`. Such a token may
 * read the person's own profile (GET /api/v1/me) and nothing else of theirs:
 * their own lists and every personal write stay with their own sign-in, a
 * browser session or the CLI, and the theme with a session alone. A
 * connector's, the CLI's or a service account's token is no app's, and an
 * app's token without `profile` is refused like them.
 */
export function viaAppWithProfile(principal: Principal): boolean {
  const connection = principal.connection;
  return (
    principal.kind === "person" &&
    principal.via === "api" &&
    connection?.kind === "oauth" &&
    principal.client_id === connection.id &&
    appOfClient(connection.id) !== null &&
    principal.scopes?.includes("profile") === true
  );
}

const APP_PROFILE_REFUSED =
  "Use your own signed-in browser session, or a declared app's token that holds the profile scope, to read your profile.";

export const THEME_SUGGESTION =
  'Send Content-Type: application/json with {"theme":"system"}, {"theme":"light"} or {"theme":"dark"}.';
const ADMIN_ACTIONS = [
  "manage_credentials",
  "revoke_connection",
  "read_audit",
  "test_alerts",
] as const;

export function createPreferences({
  pool,
  authorizer,
  audit,
  defaultTheme = "system",
  askInSearch = null,
}: {
  pool: Pool;
  authorizer: Authorizer;
  audit: AuditLog;
  defaultTheme?: "system" | "light" | "dark";
  /** Null where the project has Ask AI off. */
  askInSearch?: { name?: string } | null;
}) {
  /**
   * A browser session, or for reading the profile (`read`) also a declared
   * app's token that holds `profile`. Anything else is refused and recorded.
   */
  const session = (principal: Principal, requestId: string, read = false) =>
    guarded(async () => {
      if (read && viaAppWithProfile(principal)) return;
      try {
        requireSession(principal, read ? APP_PROFILE_REFUSED : undefined);
      } catch (error) {
        await audit.record({
          principal,
          requestId,
          action: "preferences",
          resource: { kind: "person", id: principal.id },
          decision: "deny",
          status: "forbidden",
          reason: "session_required",
        });
        throw error;
      }
    });
  const preferences = (
    principal: Principal,
    requestId: string,
    change?: { theme: unknown },
  ) =>
    guarded(async () => {
      await session(principal, requestId, change === undefined);
      const record = (
        decision: "allow" | "deny",
        status: string,
        reason?: string,
      ) =>
        audit.record({
          principal,
          requestId,
          action: change === undefined ? "get_me" : "set_preferences",
          resource: { kind: "person", id: principal.id },
          decision,
          status,
          ...(reason !== undefined && { reason }),
        });
      let may_admin: boolean;
      let may_open_secrets: boolean;
      try {
        const [admin, ops, open = false] = await authorizer.authorize(
          principal,
          { admin: ADMIN_ACTIONS, ops: ["read"], secret: ["open"] },
          [
            { kind: "admin", id: "preferences", attr: {} },
            { kind: "ops", id: "stack", attr: {} },
            // Asked here, so the app never tries the route, which records a refusal.
            // It is the page's entry, so only a browser session gets it, as for hints.
            ...(secretsRefusal(principal, "hints") === null
              ? [SECRET_SECTION]
              : []),
          ],
        );
        may_admin = admin === true || ops === true;
        may_open_secrets = open;
      } catch (cause) {
        await record("deny", "unavailable", "authorizer_unavailable");
        throw unavailable(cause);
      }
      await record(
        "allow",
        "decided",
        principal.via === "browser" ? "own_session" : "app_profile",
      );
      let person: (Person & { theme_chosen: boolean }) | undefined;
      try {
        ({
          rows: [person],
        } =
          change === undefined
            ? await pool.query<Person & { theme_chosen: boolean }>(
                'select id, email, name, theme, theme_chosen from "user" where id = $1',
                [principal.id],
              )
            : await pool.query<Person & { theme_chosen: boolean }>(
                'update "user" set theme = $1, theme_chosen = true, updated_at = clock_timestamp() where id = $2 returning id, email, name, theme, theme_chosen',
                [change.theme, principal.id],
              ));
        if (person === undefined) throw notFound("not_found");
      } catch (cause) {
        const refused =
          typeof cause === "object" &&
          cause !== null &&
          "code" in cause &&
          ["23514", "23502", "22021"].includes(String(cause.code));
        const error = refused
          ? new ServiceError(
              400,
              "invalid_body",
              "Choose system, light or dark for your theme.",
              undefined,
              {
                field: "theme",
                value: inputEcho(change?.theme),
                rule: "user_theme_check; theme must not be null and must be valid text",
                suggestion: THEME_SUGGESTION,
              },
            )
          : cause instanceof ServiceError
            ? cause
            : unavailable(cause);
        await record("allow", error.code);
        throw error;
      }
      await record("allow", "ok");
      const { theme_chosen, ...profile } = person;
      return {
        kind: "person" as const,
        ...profile,
        theme: theme_chosen ? profile.theme : defaultTheme,
        may_admin,
        ...(askInSearch && { ask_in_search: true as const }),
        ...(askInSearch?.name !== undefined && {
          ask_in_search_name: askInSearch.name,
        }),
        may_open_secrets,
        access_version: accessVersion(principal),
      };
    });
  return Object.assign(preferences, { requireSession: session });
}
