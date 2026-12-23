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

/** Which of these names are paused now. A database that cannot say answers 503. */
export async function pausedNames(
  pool: Pick<Pool, "query">,
  names: readonly string[],
): Promise<ReadonlySet<string>> {
  if (names.length === 0) return new Set();
  const { rows } = await pool
    .query<{ name: string }>("select name from paused where name=any($1)", [
      names,
    ])
    .catch((cause: unknown) => {
      throw unavailable(cause);
    });
  return new Set(rows.map(({ name }) => name));
}

const RULE = "An app or a connection that a person paused does nothing.";

/**
 * Refuses what a paused app asks for or is asked. Call it only once the caller is known
 * to have a right in the app: to anyone else it does not exist.
 */
export async function refusePausedApp(
  pool: Pick<Pool, "query">,
  { name, label }: Pick<ProjectApp, "name" | "label">,
): Promise<void> {
  if (!(await pausedNames(pool, [name])).has(name)) return;
  throw new ServiceError(409, "apps.paused", `${label} is paused.`, undefined, {
    field: "name",
    value: name,
    rule: RULE,
    suggestion:
      "Try again once a person who manages access has resumed it in Access.",
  });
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
  const name = names.find((each) => held.has(each));
  return name === undefined
    ? null
    : new ServiceError(
        409,
        "actions.paused",
        `${serviceName(connections, name)} is paused, so nothing is sent to it.`,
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

export const pausableResult = z
  .object({
    name: z.string(),
    label: z.string(),
    /** Who paused it, by name, and when. Null while it is not paused. */
    paused: z.object({ by: z.string(), at: z.string() }).nullable(),
  })
  .meta({ id: "Pausable" });
export const pausesResult = z
  .object({
    apps: z.array(pausableResult),
    connections: z.array(pausableResult),
  })
  .meta({ id: "AccessPauses" });

/** What the project's files declare and a person can pause. */
export type Pausables = {
  apps: readonly Pick<ProjectApp, "name" | "label">[];
  connections: PageCatalog["connections"];
};

/**
 * Pausing and resuming from Access and `mb`, by the rules of every access change
 * (createPersonAccess): a live original person sign-in, access:write for the CLI,
 * Cerbos's admin/manage_access, and one audit row in the same transaction.
 */
export function createPauses(
  run: ReturnType<typeof createPersonAccess>,
  { apps, connections }: Pausables,
) {
  const listed = {
    app: apps.map(({ name, label }) => ({ name, label })),
    connection: connections.map(({ name }) => ({
      name,
      label: serviceName(connections, name),
    })),
  };
  type Listed = { name: string; label: string };
  type Client = Parameters<Parameters<typeof run>[4]>[0];
  const shown = async (client: Client, asked: readonly Listed[]) => {
    const { rows } = await client.query<{ name: string; by: string; at: Date }>(
      `select p.name,coalesce(u.name,p.paused_by) as by,p.paused_at as at
        from paused p left join "user" u on u.id=p.paused_by where p.name=any($1)`,
      [asked.map(({ name }) => name)],
    );
    const held = new Map(
      rows.map(({ name, by, at }) => [name, { by, at: at.toISOString() }]),
    );
    return asked.map((each) => ({
      ...each,
      paused: held.get(each.name) ?? null,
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
    /** Pauses or resumes one name. One that is already so answers the same and changes nothing. */
    setPaused: (
      principal: Principal,
      requestId: string,
      kind: string,
      name: string,
      hold: boolean,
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
          return found;
        },
        async (client, _person, sessionId, channel, found) => {
          await client.query("select access_pause($1,$2,$3,$4,$5,$6,$7,$8)", [
            principal.id,
            sessionId,
            channel,
            principal.client_id,
            requestId,
            kind,
            found.name,
            hold,
          ]);
          const [item] = await shown(client, [found]);
          if (item === undefined) throw unavailable();
          return item;
        },
      ),
  };
}
