import { sentence } from "@metrics-book/charts";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type {
  CatalogAction,
  PageCatalog,
  ProjectApp,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { createPersonAccess } from "./access-management.js";
import { serviceName } from "./action-words.js";
import { actionConnections, ownName } from "./pauses.js";
import { notFound, ServiceError, unavailable } from "./service-error.js";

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
          .describe(
            "How many people hold it now, through any rule. Suspended people do not count.",
          ),
      }),
    )
    .describe(
      "The roles that hold it, in the file's order. Nobody else does, an administrator neither, and a policy of the project may refuse some of them.",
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
  apps: readonly Pick<ProjectApp, "name" | "label" | "owner" | "permissions">[];
  connections: PageCatalog["connections"];
  actions: readonly Pick<CatalogAction, "name" | "label" | "target">[];
};

/** How many can be paused, as many as the answer lists. */
export const pausableCount = ({ apps, connections }: Pausables) =>
  apps.length + connections.length;

/**
 * Pausing and resuming from Access and `mb`, by the rules of every access change
 * (createPersonAccess): a live original person sign-in, access:write for the CLI,
 * Cerbos's admin/manage_access, and one audit row in the same transaction.
 */
export function createPauses(
  run: ReturnType<typeof createPersonAccess>,
  { apps, connections, actions }: Pausables,
  authorizer: Authorizer,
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
  /**
   * What people can do in each app, and how many hold each role. The file's list
   * is the one Cerbos is sent (resourcesOf in apps.ts), so nobody is asked about:
   * pauses_security_test.ts holds the reading against the decision.
   */
  const permitted = async (client: Client) => {
    const roles = [
      ...new Set(
        apps.flatMap(({ permissions }) =>
          Object.values(permissions).flatMap(({ roles }) => roles),
        ),
      ),
    ];
    // access_person is what a person's next request gets, as in action-rights.ts.
    const { rows } = await client.query<{
      role: string;
      heading: string | null;
      people: number;
    }>(
      `with held as (
         select u.id, r.role from "user" u,
                jsonb_array_elements_text(access_person(u.id)->'roles') as r(role)
          where not coalesce(u.banned, false) and cardinality($1::text[]) > 0)
       select asked.role,
              (select t.heading from team_home t where t.role = asked.role) as heading,
              count(distinct held.id)::int as people
         from unnest($1::text[]) as asked(role) left join held on held.role = asked.role
        group by asked.role`,
      [roles],
    );
    const known = new Map(rows.map((row) => [row.role, row]));
    return new Map(
      apps.map(({ name, owner, permissions }) => [
        name,
        {
          owner,
          permissions: Object.entries(permissions).map(
            ([permission, { label, writes, sensitive, roles }]) => ({
              name: permission,
              label,
              writes: writes === true,
              sensitive: sensitive === true,
              roles: [...new Set(roles)].map((role) => ({
                role,
                label: known.get(role)?.heading ?? sentence(role),
                people: known.get(role)?.people ?? 0,
              })),
            }),
          ),
        },
      ]),
    );
  };
  return {
    pauses: (principal: Principal, requestId: string) =>
      run(
        principal,
        requestId,
        "pauses",
        async (person) => {
          const [allowed] = await authorizer.authorize(
            person,
            "manage_access",
            [{ kind: "admin", id: "access", attr: {} }],
          );
          return allowed === true;
        },
        async (client, _person, sessionId, channel, canChange) => {
          const rights = await permitted(client);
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
