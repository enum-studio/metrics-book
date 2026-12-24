import { sentence } from "@metrics-book/charts";
import type { Pool } from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import { grantShape } from "../access/database-access.js";
import type {
  CatalogAction,
  PageCatalog,
  ProjectApp,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { createPersonAccess } from "./access-management.js";
import { type KnownRole, ROLE_LIMIT } from "./access-roles.js";
import { inBatches } from "./action-rights.js";
import { serviceName } from "./action-words.js";
import { decideApps } from "./apps.js";
import { actionConnections, ownName } from "./pauses.js";
import { notFound, ServiceError, unavailable } from "./service-error.js";
import { CHUNK } from "./visibility.js";

/** About how many checks of Cerbos one read makes, however many people there are. */
const CHECKS_MOST = 2000;

/** The body of a pause. The database says what a good reason is (paused_reason_check). */
export const pauseBody = z
  .strictObject({
    reason: z
      .string()
      .optional()
      .describe(
        "Why, for those who manage access: one line of plain text, at most 200 characters. Empty means none.",
      ),
  })
  .meta({ id: "PauseRequest" });

export const pausableResult = z
  .object({
    name: z.string(),
    label: z.string(),
    /** Null while it is not paused. */
    paused: z
      .object({
        by: z.object({ name: z.string().nullable(), email: z.string() }),
        at: z.string(),
        reason: z.string().nullable(),
      })
      .nullable(),
    waiting: z
      .number()
      .int()
      .min(0)
      .describe(
        "The sends still pending that a pause ends as not sent. A connection's count holds its own and those of every handler action that may call it. 0 for an app.",
      ),
  })
  .meta({ id: "Pausable" });
/** One thing people can do in an app, and who may. */
const appPermission = z.object({
  name: z.string(),
  label: z.string(),
  writes: z.boolean().describe("It changes something."),
  sensitive: z
    .boolean()
    .describe("It shows what most colleagues should not see."),
  roles: z
    .array(
      z.object({
        role: z.string(),
        label: z
          .string()
          .describe("The name a team's home gives it, else its own in words."),
        people: z
          .number()
          .int()
          .min(0)
          .nullable()
          .describe(
            "How many people hold the role now, all of whom have the permission. Suspended people do not count. 0 when nobody holds it yet. Null when some of its holders have the permission and others do not, or there were too many to ask about each.",
          ),
      }),
    )
    .describe(
      "The roles that give it now, as the policies decide: those the app's file lists first, then any other that a policy of the project allows. A role the policies refuse is not listed.",
    ),
});
export const pausableAppResult = pausableResult
  .extend({
    /** Who answers for the app, as its file says. */
    owner: z.string(),
    permissions: z
      .array(appPermission)
      .describe("What people can do in the app, in the file's order."),
  })
  .meta({ id: "PausableApp" });
export const pausableConnectionResult = pausableResult
  .extend({
    /** The host of the origin in its file, as deployed. */
    host: z.string(),
    /** The labels of the actions that go through it, sorted. */
    actions: z.array(z.string()),
  })
  .meta({ id: "PausableConnection" });
export const pauseResult = z.union([pausableConnectionResult, pausableResult]);
export const pausesResult = z
  .object({
    can_change: z
      .boolean()
      .describe(
        "Whether the policies let the reader pause and resume. `mb` needs an access:write login for it too. Each change decides again.",
      ),
    apps: z.array(pausableAppResult),
    connections: z.array(pausableConnectionResult),
  })
  .meta({ id: "AccessPauses" });

/** What the project's files declare: what a person can pause, and what goes through it. */
export type Pausables = {
  apps: readonly ProjectApp[];
  connections: PageCatalog["connections"];
  actions: readonly Pick<CatalogAction, "name" | "label" | "target">[];
  /** Every role the workspace knows (createAccessRoles). */
  roles: () => Promise<readonly KnownRole[]>;
  /** About how many checks of Cerbos one read makes, CHECKS_MOST without it. */
  most?: number;
};

/** How many can be paused, as many as the answer lists. */
export const pausableCount = ({
  apps,
  connections,
}: Pick<Pausables, "apps" | "connections">) => apps.length + connections.length;

/**
 * Pausing and resuming from Access and `mb`, by the rules of every access change
 * (createPersonAccess): a live original person sign-in, access:write for the CLI,
 * Cerbos's admin/manage_access, and one audit row in the same transaction.
 */
export function createPauses(
  run: ReturnType<typeof createPersonAccess>,
  { apps, connections, actions, roles, most = CHECKS_MOST }: Pausables,
  authorizer: Authorizer,
  pool: Pick<Pool, "query">,
) {
  const through = (name: string) =>
    actions.filter((action) => actionConnections(action).includes(name));
  const listed = {
    app: apps.map(({ name, label }) => ({ name, label })),
    connection: connections.map(({ name, origin }) => ({
      name,
      label: serviceName(connections, name),
      host: new URL(origin).host,
      actions: through(name)
        .map(({ label }) => label)
        .sort((a, b) => a.localeCompare(b)),
    })),
  };
  // A handler's sends stand under its first connection, and may call the others.
  const handlers = JSON.stringify(
    connections.map(({ name }) => ({
      name,
      actions: through(name)
        .filter(({ target }) => "handler" in target)
        .map((action) => action.name),
    })),
  );
  type Client = Parameters<Parameters<typeof run>[4]>[0];
  const shown = async <Item extends { name: string }>(
    client: Client,
    asked: readonly Item[],
  ) => {
    const names = asked.map(({ name }) => name);
    const { rows } = await client.query<{
      name: string;
      by: string | null;
      email: string;
      at: Date;
      reason: string | null;
    }>(
      `select p.name,u.name as by,coalesce(u.email,p.paused_by) as email,p.paused_at as at,p.reason
        from paused p left join "user" u on u.id=p.paused_by where p.name=any($1)`,
      [names],
    );
    const counted = await client.query<{ name: string; waiting: number }>(
      `select c.name,action_send_waiting(c.name,c.actions) as waiting
        from jsonb_to_recordset($1::jsonb) as c(name text,actions text[]) where c.name=any($2)`,
      [handlers, names],
    );
    const held = new Map(
      rows.map(({ name, by, email, at, reason }) => [
        name,
        {
          by: { name: ownName(by), email },
          at: at.toISOString(),
          reason,
        },
      ]),
    );
    const waiting = new Map(counted.rows.map((row) => [row.name, row.waiting]));
    return asked.map((each) => ({
      ...each,
      paused: held.get(each.name) ?? null,
      waiting: waiting.get(each.name) ?? 0,
    }));
  };
  /** The permissions the token route would give this person now, each as app.permission. */
  const heldBy = async (
    person: Pick<Principal, "id" | "roles" | "attributes">,
  ) =>
    new Set(
      (
        await decideApps(
          authorizer,
          { ...person, kind: "person", via: "browser", client_id: null },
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
  const readRights = async () => {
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
  // Reads that overlap share one answer, so a burst asks Cerbos once.
  let reading: ReturnType<typeof readRights> | undefined;
  const rightsNow = () =>
    apps.length === 0
      ? Promise.resolve(new Map<string, never>())
      : (reading ??= readRights().finally(() => {
          reading = undefined;
        }));
  return {
    pauses: (principal: Principal, requestId: string) =>
      run(
        principal,
        requestId,
        "pauses",
        async (person) => {
          const [[allowed], rights] = await Promise.all([
            authorizer.authorize(person, "manage_access", [
              { kind: "admin", id: "access", attr: {} },
            ]),
            rightsNow(),
          ]);
          return { canChange: allowed === true, rights };
        },
        async (client, _person, sessionId, channel, { canChange, rights }) => {
          const answer = {
            can_change: canChange,
            apps: (await shown(client, listed.app)).map((app) => ({
              ...app,
              ...rights.get(app.name),
            })),
            connections: await shown(client, listed.connection),
          };
          await client.query("select access_read($1,$2,$3,$4,$5,$6)", [
            principal.id,
            sessionId,
            channel,
            principal.client_id,
            requestId,
            "pauses",
          ]);
          return answer;
        },
      ),
    /**
     * Pauses or resumes one name. One that is already so answers the same and changes
     * nothing, so a second pause keeps the first one's reason.
     */
    setPaused: (
      principal: Principal,
      requestId: string,
      kind: string,
      name: string,
      hold: boolean,
      body: unknown = {},
    ) =>
      run(
        principal,
        requestId,
        "pause",
        () => {
          if (kind !== "app" && kind !== "connection")
            throw notFound("access.pause_not_found");
          const found = listed[kind].find((each) => each.name === name);
          if (found === undefined) throw notFound("access.pause_not_found");
          const asked = pauseBody.safeParse(body);
          if (!asked.success)
            throw new ServiceError(
              400,
              "invalid_body",
              "A pause takes a reason and nothing else.",
              undefined,
              {
                field: "reason",
                rule: "no body, or a JSON object with an optional text reason",
                suggestion: 'Send {"reason": "..."}, or leave the body out.',
              },
            );
          return { found, reason: asked.data.reason ?? null };
        },
        async (client, _person, sessionId, channel, { found, reason }) => {
          await client.query(
            "select access_pause($1,$2,$3,$4,$5,$6,$7,$8,$9)",
            [
              principal.id,
              sessionId,
              channel,
              principal.client_id,
              requestId,
              kind,
              found.name,
              hold,
              reason,
            ],
          );
          const [item] = await shown(client, [found]);
          if (item === undefined) throw unavailable();
          return item;
        },
      ),
  };
}
