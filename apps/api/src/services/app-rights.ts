import { isDeepStrictEqual } from "node:util";
import { sentence } from "@metrics-book/charts";
import type { Pool } from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import { grantShape } from "../access/database-access.js";
import type { ProjectApp } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { type KnownRole, ROLE_LIMIT } from "./access-roles.js";
import { inBatches } from "./action-rights.js";
import { decideApps } from "./apps.js";
import { CHUNK } from "./visibility.js";

/** About how many checks of Cerbos one read makes, however many people there are. */
const CHECKS_MOST = 2000;
/** The most rules and open invitations whose values the guard's reading asks about. */
const RULES_MOST = 200;
/** The most other administrators asked about where a change's maker may gain by it. */
const ADMINS_MOST = 20;

type Grant = Pick<Principal, "roles" | "attributes">;
/** One role that gives a sensitive permission: a row of the table `sensitive_role`. */
export type SensitiveRole = {
  app: string;
  permission: string;
  role: string;
  sure: boolean;
  app_label: string;
  permission_label: string;
  owner: string;
};

/** By person: what they have, and what they would have after a sign-in elsewhere. */
const standings = z.record(
  z.string(),
  z.object({ now: grantShape, next: grantShape.nullable() }),
);
/** What access_change_standing answers. */
export const changeStandings = z.object({
  before: standings,
  after: standings,
  /** Who of them would count, had they not been suspended in the last 24 hours. */
  suspended: z.array(z.string()),
});
/** What one person holds of the sensitive permissions with exactly this grant. */
type Answer = Grant & { id: string; held: string[] };

/** Which roles give what in the project's apps, as Cerbos decides it. */
export function createAppRights({
  apps: declared,
  roles,
  most = CHECKS_MOST,
  authorizer,
  pool,
}: {
  apps: readonly ProjectApp[];
  roles: () => Promise<readonly KnownRole[]>;
  most?: number | undefined;
  authorizer: Authorizer;
  pool: Pick<Pool, "query">;
}) {
  /** The permissions the token route would give this person now, each as app.permission. */
  const heldBy = async (
    person: Pick<Principal, "id" | "roles" | "attributes">,
    apps = declared,
  ) =>
    new Set(
      (
        await decideApps(
          authorizer,
          {
            ...person,
            kind: "person",
            via: "browser",
            client_id: null,
            nobody_calls: true,
          },
          apps,
        )
      ).flatMap(({ app, held }) => held.map((name) => `${app.name}.${name}`)),
    );
  /**
   * The roles that give each permission, as Cerbos decides it. Each holder of a
   * role is asked about as themselves with that role alone, and again with all
   * their roles, since a policy may refuse one of the others. So a role is listed
   * where somebody has the permission through it now, and counted where everyone
   * who holds it does. A permission that needs two roles together, and a listed role
   * with holders past the bound, show without a count. A role nobody holds is asked about for a person without
   * attributes. What this can miss is in docs/decisions/apps.md.
   */
  const read = async (apps: readonly ProjectApp[]) => {
    const known = await roles();
    const headings = new Map(
      known.map(({ role, heading }) => [role, heading ?? sentence(role)]),
    );
    const asked = [
      ...new Set([
        ...apps.flatMap(({ permissions }) =>
          Object.values(permissions).flatMap(({ roles }) => roles),
        ),
        ...known.slice(0, ROLE_LIMIT).map(({ role }) => role),
      ]),
    ];
    // One question is a check of the app and one of each permission, two for one
    // with a policy of its own, 50 at a time, and a holder is asked about at most
    // twice.
    const checks = Math.ceil(
      apps.reduce(
        (sum, { permissions }) =>
          Object.values(permissions).reduce(
            (more, { policy }) => more + (policy === undefined ? 1 : 2),
            sum + 1,
          ),
        0,
      ) / CHUNK,
    );
    // access_person is what a person's next request gets, as in action-rights.ts.
    // The first holder of every role comes before the second of any, so many
    // holders of one role leave no other out.
    const { rows } = await pool.query<{
      role: string;
      people: number;
      id: string;
      access: unknown;
    }>(
      `with person as materialized (
         select u.id, access_person(u.id) as access from "user" u
          where not coalesce(u.banned, false)),
       held as (
         select distinct p.id, r.role
           from person p, jsonb_array_elements_text(p.access->'roles') as r(role)
          where r.role = any($1::text[])),
       placed as (
         select id, role, count(*) over (partition by role)::int as people,
                row_number() over (partition by role order by id) as place
           from held)
       select l.role, l.people, l.id, p.access from placed l join person p using (id)
        order by l.place, l.role limit $2`,
      [asked, Math.max(asked.length, Math.floor(most / (2 * checks)))],
    );
    const whole = new Map<string, ReturnType<typeof heldBy>>();
    const answers = await inBatches(rows, async ({ role, id, access }) => {
      const person = { id, ...grantShape.parse(access) };
      const alone = await heldBy({ ...person, roles: [role] });
      let all = alone;
      if (person.roles.length > 1) {
        const together = whole.get(id) ?? heldBy(person);
        whole.set(id, together);
        all = await together;
      }
      return { id, role, roles: person.roles.length, alone, all };
    });
    const people = new Map(rows.map((row) => [row.role, row.people]));
    /** By role, how many of those asked about have each permission through it. */
    const found = new Map<string, Map<string, number>>();
    const seen = new Map<string, number>();
    const byPerson = new Map<string, typeof answers>();
    for (const answer of answers) {
      const { id, role, alone, all } = answer;
      const counts = found.get(role) ?? new Map<string, number>();
      for (const each of alone)
        if (all.has(each)) counts.set(each, (counts.get(each) ?? 0) + 1);
      found.set(role, counts);
      seen.set(role, (seen.get(role) ?? 0) + 1);
      byPerson.set(id, [...(byPerson.get(id) ?? []), answer]);
    }
    const named = new Map<string, readonly string[]>(
      apps.flatMap(({ name, permissions }) =>
        Object.entries(permissions).map(
          ([permission, { roles }]) =>
            [`${name}.${permission}`, roles] as const,
        ),
      ),
    );
    /** By role, what somebody has only with their roles together. */
    const jointly = new Map<string, Set<string>>();
    for (const mine of byPerson.values()) {
      const [first] = mine;
      if (first === undefined) continue;
      // With a role of theirs not asked about, that one may give it alone, so
      // only the roles the file names are then said to have it.
      const complete = mine.length === first.roles;
      for (const key of first.all) {
        if (mine.some(({ alone }) => alone.has(key))) continue;
        const listed = mine.filter(({ role }) =>
          named.get(key)?.includes(role),
        );
        for (const { role } of listed.length > 0
          ? listed
          : complete
            ? mine
            : [])
          jointly.set(role, (jointly.get(role) ?? new Set()).add(key));
      }
    }
    await inBatches(
      asked.filter((role) => !people.has(role)),
      async (role) => {
        const has = await heldBy({
          id: "access-pauses",
          roles: [role],
          attributes: {},
        });
        found.set(role, new Map([...has].map((each) => [each, 0])));
      },
    );
    return new Map(
      apps.map(({ name, owner, permissions }) => [
        name,
        {
          owner,
          permissions: Object.entries(permissions).map(
            ([permission, { label, writes, sensitive }]) => ({
              name: permission,
              label,
              writes: writes === true,
              sensitive: sensitive === true,
              roles: asked.flatMap((role) => {
                const key = `${name}.${permission}`;
                const have = found.get(role)?.get(key);
                const holders = people.get(role) ?? 0;
                // Nobody asked about has it through this role, yet somebody may:
                // with another role of theirs, or past the bound.
                const unsure =
                  jointly.get(role)?.has(key) === true ||
                  (named.get(key)?.includes(role) === true &&
                    (seen.get(role) ?? 0) < holders);
                if (have === undefined && !unsure) return [];
                return [
                  {
                    role,
                    label: headings.get(role) ?? sentence(role),
                    people: have === holders ? have : null,
                  },
                ];
              }),
            }),
          ),
        },
      ]),
    );
  };
  const guarded = declared.filter(({ permissions }) =>
    Object.values(permissions).some(({ sensitive }) => sensitive === true),
  );
  /** Each sensitive permission, as app.permission. */
  const byKey = new Map<
    string,
    {
      app: ProjectApp;
      name: string;
      permission: ProjectApp["permissions"][string];
    }
  >(
    guarded.flatMap((app) =>
      Object.entries(app.permissions)
        .filter(([, permission]) => permission.sensitive === true)
        .map(
          ([name, permission]) =>
            [`${app.name}.${name}`, { app, name, permission }] as const,
        ),
    ),
  );
  /**
   * Which roles give a sensitive permission, for the database, which refuses and
   * records on it (access_sensitive_set). Every role of the reading above is in it,
   * and every role that gives one with the values of a live rule, an open invitation
   * or this change, though nobody holds it yet, and every role its file names, whoever a
   * policy lets in now. `sure` says that everyone who holds
   * the role has the permission through it and that it needs no assigned value;
   * otherwise the database takes any other change of the person's grant for a gain.
   */
  const sensitive = async (change?: Grant): Promise<SensitiveRole[]> => {
    if (guarded.length === 0) return [];
    const [reading, { rows }] = await Promise.all([
      read(guarded),
      pool.query<Grant>(
        `select distinct roles, attributes from access_assignment
          where state<>'revoked' and attributes<>'{}'::jsonb
          order by roles, attributes limit $1`,
        [RULES_MOST],
      ),
    ]);
    const grants = [...rows, ...(change === undefined ? [] : [change])];
    /** By permission, its roles, and whether each gives it to all its holders. */
    const found = new Map<string, Map<string, boolean>>(
      [...byKey].map(([key, { app, name }]) => [
        key,
        new Map(
          reading
            .get(app.name)
            ?.permissions.find((each) => each.name === name)
            ?.roles.map(({ role, people }) => [role, people !== null]),
        ),
      ]),
    );
    const also = (key: string, role: string) => {
      const roles = found.get(key);
      if (roles !== undefined && !roles.has(role)) roles.set(role, false);
    };
    await inBatches(grants, async ({ roles, attributes }) => {
      const asked = (alone: readonly string[]) =>
        heldBy({ id: "app-rights", roles: [...alone], attributes }, guarded);
      const each = await Promise.all(
        roles.map(async (role) => ({ role, has: await asked([role]) })),
      );
      for (const { role, has } of each) for (const key of has) also(key, role);
      if (roles.length < 2) return;
      for (const key of await asked(roles)) {
        if (each.some(({ has }) => has.has(key))) continue;
        const named = roles.filter((role) =>
          byKey.get(key)?.permission.roles.includes(role),
        );
        for (const role of named.length > 0 ? named : roles) also(key, role);
      }
    });
    // A rule of the project or the permission's own policy may narrow what a role gives,
    // by a value that nobody may hold yet, or hold only from another rule. So each role
    // the file names is guarded, and where it was not found above, the database takes any
    // change of whoever holds it for a gain.
    for (const [key, { permission }] of byKey)
      for (const role of permission.roles) also(key, role);
    const bare = new Map<string, ReadonlySet<string>>();
    await inBatches(
      [
        ...new Set([
          ...[...found.values()].flatMap((roles) => [...roles.keys()]),
          ...(change?.roles ?? []),
        ]),
      ],
      async (role) => {
        const has = await heldBy(
          { id: "app-rights", roles: [role], attributes: {} },
          guarded,
        );
        bare.set(role, has);
        for (const key of has) also(key, role);
      },
    );
    return [...byKey].flatMap(([key, { app, name, permission }]) =>
      [...(found.get(key) ?? [])].map(([role, all]) => ({
        app: app.name,
        permission: name,
        role,
        sure: all && bare.get(role)?.has(key) === true,
        app_label: app.label,
        permission_label: permission.label,
        owner: app.owner,
      })),
    );
  };
  /**
   * What the maker of a change holds of the sensitive permissions before and after it,
   * each grant asked as themselves with all their roles and values, so that the database
   * refuses what they gain and nothing else (access_sensitive_gained). Where they may gain
   * one, the other administrators are asked about too, since a change that only takes away
   * passes where each of them would be refused as well.
   */
  const answers = async (
    maker: string,
    { before, after, suspended }: z.infer<typeof changeStandings>,
  ): Promise<Answer[]> => {
    const of = async (id: string): Promise<Answer[]> => {
      const was = before[id];
      const becomes = after[id];
      if (
        was === undefined ||
        becomes === undefined ||
        isDeepStrictEqual(was, becomes)
      )
        return [];
      const grants = [was.now, was.next, becomes.now, becomes.next]
        .filter((grant) => grant !== null)
        .filter(
          (grant, index, all) =>
            all.findIndex((each) => isDeepStrictEqual(each, grant)) === index,
        );
      return Promise.all(
        grants.map(async ({ roles, attributes }) => ({
          id,
          roles,
          attributes,
          held:
            roles.length === 0
              ? []
              : [...(await heldBy({ id, roles, attributes }, guarded))].filter(
                  (key) => byKey.has(key),
                ),
        })),
      );
    };
    const own = await of(maker);
    const any = new Set(own.flatMap(({ held }) => held));
    if (own.every(({ held }) => held.length === any.size)) return own;
    const others = Object.keys(before)
      .filter((id) => id !== maker)
      // Who can refuse the change comes first.
      .sort(
        (one, other) =>
          Number(suspended.includes(one)) - Number(suspended.includes(other)),
      )
      .slice(0, ADMINS_MOST);
    return [...own, ...(await inBatches(others, of)).flat()];
  };
  return { read, sensitive, heldBy, answers, guards: guarded.length > 0 };
}
export type AppRights = ReturnType<typeof createAppRights>;
