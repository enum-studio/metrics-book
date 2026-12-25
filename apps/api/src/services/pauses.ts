import type { Pool } from "pg";
import type {
  CatalogAction,
  PageCatalog,
  ProjectApp,
} from "../access/page-catalog.js";
import { nameFor, type Principal } from "../access/principal.js";
import { serviceName } from "./action-words.js";
import { ServiceError, unavailable } from "./service-error.js";

/*
 * What a person paused at once, and who asks whether it is
 * (docs/specs/2026-12-23-apps-and-their-contracts.md, D2). Apps and connections share
 * one namespace, so the table holds the name alone. The database is asked at every use:
 * an answer kept here would let one more call out after somebody said stop. Who pauses
 * and resumes is in access-pauses.ts, which needs the api's sign-in and this does not.
 */

/** A person's own name, or null: a sign-in without one stores the address as one. */
export const ownName = (name: string | null): string | null => {
  const own = name?.trim() ?? "";
  return own === "" || own.includes("@") ? null : own;
};

const UNNAMED = "An administrator";

/** What the navigation says of a paused app: who, by display name alone, and since when. */
export type Held = { by: string; at: string };

/**
 * " by <who>" for a person, by the rule every name follows (nameFor), and nothing for a
 * service account: what it is told goes to another system.
 */
const byWhom = (principal: Principal, { by }: Held) => {
  const told = principal.kind === "person" ? nameFor(principal, by) : null;
  if (told === null) return "";
  return ` by ${told === UNNAMED ? "an administrator" : told}`;
};

/**
 * Which of these names are paused now, and by whom. It reads no address and no
 * reason: those are for who reads Access or the audit log. A database that cannot say answers 503.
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
 * to have a right in the app: to anyone else it does not exist. It never says who
 * paused it, whoever asks: the web app hands this message on to the app's own page.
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

/**
 * The names a pause stops the action by: the app it is sent to, or every connection a run
 * may call; none for one that writes a record.
 */
export function actionConnections({
  target,
}: Pick<CatalogAction, "target">): readonly string[] {
  if ("records" in target) return [];
  // An app's send holds the app's name where another holds its connection's.
  if ("app" in target) return [target.app];
  return "connections" in target ? target.connections : [target.connection];
}

/**
 * The refusal of an action whose app, or one of whose connections, is paused, or null. A
 * person is told who paused it, a service account is not.
 */
export async function pausedAction(
  principal: Principal,
  pool: Pick<Pool, "query">,
  connections: PageCatalog["connections"],
  action: Pick<CatalogAction, "target">,
): Promise<ServiceError | null> {
  const { target } = action;
  const names = actionConnections(action);
  const held = await pausedNames(pool, names);
  for (const name of names) {
    const stop = held.get(name);
    if (stop !== undefined)
      return new ServiceError(
        409,
        "actions.paused",
        `${"app" in target ? target.label : serviceName(connections, name)} is paused${byWhom(principal, stop)}, so nothing is sent to it.`,
        undefined,
        {
          field: "app" in target ? "app" : "connection",
          value: name,
          rule: RULE,
          suggestion:
            "Try again once a person who manages access has resumed it in Access.",
        },
      );
  }
  return null;
}
