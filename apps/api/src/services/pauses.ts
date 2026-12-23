import type { Pool } from "pg";
import { z } from "zod";
import type {
  CatalogAction,
  PageCatalog,
  ProjectApp,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { createPersonAccess } from "./access-management.js";
import { serviceName } from "./action-words.js";
import { notFound, ServiceError, unavailable } from "./service-error.js";

/*
 * What a person paused at once, and who asks whether it is
 * (docs/specs/2026-12-23-apps-and-their-contracts.md, D2). Apps and connections share
 * one namespace, so the table holds the name alone. The database is asked at every use:
 * an answer kept here would let one more call out after somebody said stop.
 */

/** A person's own name, or null: a sign-in without one stores the address as one. */
const ownName = (name: string | null): string | null => {
  const own = name?.trim() ?? "";
  return own === "" || own.includes("@") ? null : own;
};

const UNNAMED = "An administrator";

/** What whoever meets a pause is told: who, by display name alone, and since when. */
export type Held = { by: string; at: string };

const inWords = ({ by }: Held) => (by === UNNAMED ? "an administrator" : by);

/**
 * Which of these names are paused now, and by whom. It reads no address and no
 * reason: those are for who manages access. A database that cannot say answers 503.
 */
export async function pausedNames(
  pool: Pick<Pool, "query">,
  names: readonly string[],
): Promise<ReadonlyMap<string, Held>> {
  if (names.length === 0) return new Map();
  const { rows } = await pool
    .query<{ name: string; by: string | null; at: Date }>(
      `select p.name,u.name as by,p.paused_at as at
        from paused p left join "user" u on u.id=p.paused_by where p.name=any($1)`,
      [names],
    )
    .catch((cause: unknown) => {
      throw unavailable(cause);
    });
  return new Map(
    rows.map(({ name, by, at }) => [
      name,
      { by: ownName(by) ?? UNNAMED, at: at.toISOString() },
    ]),
  );
}

const RULE = "An app or a connection that a person paused does nothing.";

/**
 * Refuses what a paused app asks for or is asked. Call it only once the caller is known
 * to have a right in the app: to anyone else it does not exist. The app's own server
 * is told that it is paused and not by whom: a person's name does not leave for it.
 */
export async function refusePausedApp(
  pool: Pick<Pool, "query">,
  { name, label }: Pick<ProjectApp, "name" | "label">,
  { toApp = false } = {},
): Promise<void> {
  const held = (await pausedNames(pool, [name])).get(name);
  if (held === undefined) return;
  throw new ServiceError(
    409,
    "apps.paused",
    toApp ? `${label} is paused.` : `${label} is paused by ${inWords(held)}.`,
    undefined,
    {
      field: "name",
      value: name,
      rule: RULE,
      suggestion:
        "Try again once a person who manages access has resumed it in Access.",
    },
  );
}

/** Every connection a run of the action may call; none for one that writes a record. */
export function actionConnections({
  target,
}: Pick<CatalogAction, "target">): readonly string[] {
  if ("records" in target) return [];
  return "connections" in target ? target.connections : [target.connection];
}

/** The refusal of an action that one of its connections is paused for, or null. */
export async function pausedAction(
  pool: Pick<Pool, "query">,
  connections: PageCatalog["connections"],
  action: Pick<CatalogAction, "target">,
): Promise<ServiceError | null> {
  const names = actionConnections(action);
  const held = await pausedNames(pool, names);
  for (const name of names) {
    const stop = held.get(name);
    if (stop !== undefined)
      return new ServiceError(
        409,
        "actions.paused",
        `${serviceName(connections, name)} is paused by ${inWords(stop)}, so nothing is sent to it.`,
        undefined,
        {
          field: "connection",
          value: name,
          rule: RULE,
          suggestion:
            "Try again once a person who manages access has resumed it in Access.",
        },
      );
  }
  return null;
}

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
    apps: z.array(pausableResult),
    connections: z.array(pausableConnectionResult),
  })
  .meta({ id: "AccessPauses" });

/** What the project's files declare: what a person can pause, and what goes through it. */
export type Pausables = {
  apps: readonly Pick<ProjectApp, "name" | "label">[];
  connections: PageCatalog["connections"];
  actions: readonly Pick<CatalogAction, "name" | "label" | "target">[];
};

/**
 * Pausing and resuming from Access and `mb`, by the rules of every access change
 * (createPersonAccess): a live original person sign-in, access:write for the CLI,
 * Cerbos's admin/manage_access, and one audit row in the same transaction.
 */
export function createPauses(
  run: ReturnType<typeof createPersonAccess>,
  { apps, connections, actions }: Pausables,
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
  return {
    pauses: (principal: Principal, requestId: string) =>
      run(
        principal,
        requestId,
        "pauses",
        () => null,
        async (client, _person, sessionId, channel) => {
          const answer = {
            apps: await shown(client, listed.app),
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
