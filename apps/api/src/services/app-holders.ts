import type { Pool } from "pg";
import type { Authorizer } from "../access/authorize.js";
import { grantShape } from "../access/database-access.js";
import type { ProjectApp } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { decideApps } from "./apps.js";
import { unavailable } from "./service-error.js";

/** Someone who may open an app, with the names of its permissions they hold. */
export type AppHolder = {
  principal: Principal;
  /** As their sign-in gave it, which can be their address (nameFor). */
  name: string | null;
  held: readonly string[];
};
/** `complete` is false when more people have access here than were asked about. */
export type AppHolders = { holders: AppHolder[]; complete: boolean };

/** The most people Cerbos is asked about for one app. */
export const HOLDERS_MAX = 1000;
const AT_ONCE = 8;
const KEPT_MS = 60_000;

/**
 * Who may open an app and what they may do in it. A project's policy may name
 * one person, so Cerbos is asked about each and never about a role. The answer
 * is kept for a minute: a person who loses a right is gone from the next one.
 * Only people who signed in here once are in it, and nobody who is suspended.
 */
export function createAppHolders({
  pool,
  authorizer,
  most = HOLDERS_MAX,
  now = Date.now,
}: {
  pool: Pick<Pool, "query">;
  authorizer: Authorizer;
  most?: number;
  now?: () => number;
}) {
  const kept = new Map<string, { until: number; found: Promise<AppHolders> }>();

  async function find(app: ProjectApp): Promise<AppHolders> {
    const { rows } = await pool
      .query<{ id: string; name: string | null; grant: unknown }>(
        `select u.id, u.name, access_person(u.id) as grant from "user" u
          where u.banned is distinct from true order by u.id`,
      )
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });
    const people = rows.flatMap(({ id, name, grant }) => {
      const parsed = grantShape.safeParse(grant);
      return parsed.success && parsed.data.roles.length > 0
        ? [{ id, name, ...parsed.data }]
        : [];
    });
    // Those with a role the app's file names come first, so the limit leaves
    // out the people least likely to hold anything in it.
    const named = new Set(
      Object.values(app.permissions).flatMap(({ roles }) => roles),
    );
    const likely = ({ roles }: { roles: string[] }) =>
      roles.some((role) => named.has(role));
    const asked = [
      ...people.filter(likely),
      ...people.filter((person) => !likely(person)),
    ].slice(0, most);
    const holders: AppHolder[] = [];
    for (let start = 0; start < asked.length; start += AT_ONCE)
      holders.push(
        ...(
          await Promise.all(
            asked
              .slice(start, start + AT_ONCE)
              .map(async ({ id, name, roles, attributes }) => {
                const principal: Principal = {
                  kind: "person",
                  id,
                  roles,
                  attributes,
                  via: "api",
                  client_id: null,
                  nobody_calls: true,
                };
                const [opened] = await decideApps(authorizer, principal, [app]);
                return opened === undefined
                  ? []
                  : [{ principal, name, held: opened.held }];
              }),
          )
        ).flat(),
      );
    return { holders, complete: people.length <= most };
  }

  return (app: ProjectApp): Promise<AppHolders> => {
    const held = kept.get(app.name);
    if (held !== undefined && held.until > now()) return held.found;
    const found = find(app);
    const entry = { until: now() + KEPT_MS, found };
    kept.set(app.name, entry);
    // A failure is never kept.
    found.catch(() => {
      if (kept.get(app.name) === entry) kept.delete(app.name);
    });
    return found;
  };
}
export type HoldersOf = ReturnType<typeof createAppHolders>;
