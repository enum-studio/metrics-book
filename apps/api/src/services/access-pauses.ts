import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type { DeployedConnection } from "../access/connection-origins.js";
import type { CatalogAction, ProjectApp } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { createPersonAccess } from "./access-management.js";
import type { KnownRole } from "./access-roles.js";
import { serviceName } from "./action-words.js";
import type { AppRights } from "./app-rights.js";
import { actionConnections, ownName } from "./pauses.js";
import { notFound, ServiceError, unavailable } from "./service-error.js";

/** The body of a pause. The database says what a good reason is (paused_reason_check). */
export const pauseBody = z
  .strictObject({
    reason: z
      .string()
      .optional()
      .describe(
        "Why, for those who can read Access or the audit log: one line of plain text, at most 200 characters. Empty means none.",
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
        "The sends still pending that a pause ends as not sent. An app's count holds those of the actions on it. A connection's holds its own and those of every handler action that may call it.",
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
    /** The host this deployment sends to: CONNECTION_ORIGINS, else the file's. */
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
  connections: DeployedConnection[];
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
  { apps, connections, actions }: Pausables,
  authorizer: Authorizer,
  rights: Pick<AppRights, "read">,
) {
  const through = (name: string) =>
    actions.filter((action) => actionConnections(action).includes(name));
  const listed = {
    app: apps.map(({ name, label }) => ({ name, label })),
    connection: connections.map(({ name, origin, deployed_origin }) => ({
      name,
      label: serviceName(connections, name),
      host: new URL(deployed_origin ?? origin).host,
      actions: through(name)
        .map(({ label }) => label)
        .sort((a, b) => a.localeCompare(b)),
    })),
  };
  // What a pause ends for a name: the sends that stand under it, an app's own name among
  // them, and a handler's, which stand under its first connection and may call the others.
  const handlers = JSON.stringify(
    [...apps, ...connections].map(({ name }) => ({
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
  // Reads that overlap share one answer, so a burst asks Cerbos once.
  let reading: ReturnType<AppRights["read"]> | undefined;
  const rightsNow = () =>
    apps.length === 0
      ? Promise.resolve(new Map<string, never>())
      : (reading ??= rights.read(apps).finally(() => {
          reading = undefined;
        }));
  return {
    pauses: (principal: Principal, requestId: string) =>
      run(
        principal,
        requestId,
        "pauses",
        async (person) => {
          const [[allowed], held] = await Promise.all([
            authorizer.authorize(person, "manage_access", [
              { kind: "admin", id: "access", attr: {} },
            ]),
            rightsNow(),
          ]);
          return { canChange: allowed === true, held };
        },
        async (client, _person, sessionId, channel, { canChange, held }) => {
          const answer = {
            can_change: canChange,
            apps: (await shown(client, listed.app)).map((app) => ({
              ...app,
              ...held.get(app.name),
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
