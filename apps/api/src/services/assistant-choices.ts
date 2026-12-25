import type { Pool, PoolClient } from "pg";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { APPS_USE_SCOPE } from "../auth/requested-scope.js";
import { createOwnActions, guarded } from "./admin-action.js";
import { ownBrowserSession } from "./apps.js";
import {
  type AssistantLevel,
  type AssistantOffers,
  type Switch,
  switchNames,
} from "./assistant-tools.js";
import { endClient } from "./connections.js";
import { ServiceError, unavailable } from "./service-error.js";

/*
 * What a person lets each connected assistant do, app by app
 * (docs/specs/2026-12-23-what-an-assistant-may-do.md, M2). It belongs to the consent, so
 * whatever deletes that deletes it, in the same transaction, and a client that is
 * connected again starts from Off. Only the person's own browser session writes it: the
 * page where they answer a connection request, and My connected apps.
 */

/** By app, service or `@records`. One that is not there is Off. */
export type Choices = ReadonlyMap<string, AssistantLevel>;
/** Every service that one handler calls has to be switched on, and to Look and ask for a change. */
export const chosen = (
  choices: Choices,
  {
    switches,
    level,
  }: { switches: readonly string[]; level: AssistantLevel | null },
): boolean =>
  switches.every((name) => {
    const given = choices.get(name);
    return level === "ask" ? given === "ask" : given !== undefined;
  });
type Grant = { personId: string; clientId: string };
/** An app a person may switch on for an assistant, and how it is set. */
export type OfferedApp = Switch & { level: AssistantLevel | "off" };

/** A stored `ask` where nothing asks any more is Look, which is all it still does. */
export const asOffered = (
  switches: readonly Switch[],
  now: Choices,
): OfferedApp[] =>
  switches.map((each) => {
    const level = now.get(each.name) ?? "off";
    return { ...each, level: level === "ask" && !each.asks ? "look" : level };
  });

const asLevel = (level: string): AssistantLevel | null =>
  level === "look" || level === "ask" ? level : null;
const asChoices = (rows: readonly { app: string; level: string }[]): Choices =>
  new Map(
    rows.flatMap(({ app, level }) => {
      const known = asLevel(level);
      return known === null ? [] : [[app, known] as const];
    }),
  );

/** What stands and an answer leaves standing: of each app the lower of the two. */
export const narrowed = (now: Choices, answer: Choices): Choices =>
  new Map(
    [...now].flatMap(([app, level]) => {
      const next = answer.get(app);
      return next === undefined
        ? []
        : [[app, level === "look" ? level : next] as const];
    }),
  );

/** What the person chose for this client, from the database at every call. */
export async function choicesOf(
  db: Pick<Pool, "query">,
  { personId, clientId }: Grant,
): Promise<Choices> {
  const { rows } = await db
    .query<{ app: string; level: string }>(
      `select a.app,a.level from assistant_choice a join oauth_consent c on c.id=a.consent_id
        where c.user_id=$1 and c.client_id=$2`,
      [personId, clientId],
    )
    .catch((cause: unknown) => {
      throw unavailable(cause);
    });
  return asChoices(rows);
}

const gone = () =>
  new ServiceError(
    404,
    "connection_not_found",
    "No connection has that id. List your connections with GET /api/v1/me/connections.",
  );

const refusedLevel = (value: string, rule: string, suggestion: string) =>
  new ServiceError(
    400,
    "assistants.choice_refused",
    "An assistant cannot be given that.",
    undefined,
    { field: "level", value, rule, suggestion },
  );

/** Refuses an app this person has nothing to switch on in, and a level it does not have. */
export function checkChoice(
  switches: readonly Switch[],
  app: string,
  level: AssistantLevel,
): void {
  const found = switches.find(({ name }) => name === app);
  if (found === undefined)
    throw refusedLevel(
      level,
      "an app or a service with a tool you may use",
      "Read the apps of the connection with GET /api/v1/me/connections.",
    );
  if (level === "ask" && !found.asks)
    throw refusedLevel(
      level,
      `${found.label} has nothing an assistant could ask for`,
      "Send look or off.",
    );
}

/**
 * What the api does at start (main.ts), before the first request: a choice for an app or a
 * service that the project no longer has is deleted. One that is declared by that name
 * later is another one, and starts from Off. Answers how many it deleted, by name.
 */
export async function forgetGoneApps(
  pool: Pick<Pool, "query">,
  pages: Parameters<typeof switchNames>[0],
): Promise<Record<string, number>> {
  const { rows } = await pool.query<{ app: string }>(
    "delete from assistant_choice where app<>all($1) returning app",
    [switchNames(pages)],
  );
  const gone: Record<string, number> = {};
  for (const { app } of rows) gone[app] = (gone[app] ?? 0) + 1;
  return gone;
}

/** The name of the field that holds the choice for an app on the consent page. */
export const APP_FIELD = "app:";

/**
 * What the person pressed on the consent page, from the posted form, each app and level
 * checked again: a page can be old, and a form can be anybody's. One field that does not
 * hold refuses the whole answer.
 */
export function readAnswer(
  switches: readonly Switch[],
  form: Record<string, unknown>,
): Choices {
  const chosen = new Map<string, AssistantLevel>();
  for (const [field, level] of Object.entries(form)) {
    if (!field.startsWith(APP_FIELD)) continue;
    const app = field.slice(APP_FIELD.length);
    const known = typeof level === "string" ? asLevel(level) : null;
    if (known === null && level !== "off")
      throw refusedLevel(
        String(level).slice(0, 40),
        "off, look or ask, once for each app",
        "Start again from the assistant.",
      );
    checkChoice(switches, app, known ?? "look");
    if (known !== null) chosen.set(app, known);
  }
  return chosen;
}

/** The consents behind a grant, newest first, held until the transaction ends. */
async function held(db: PoolClient, { personId, clientId }: Grant) {
  const { rows } = await db.query<{ id: string; scopes: string[] }>(
    `select id,scopes from oauth_consent where user_id=$1 and client_id=$2
      order by created_at desc,id for update`,
    [personId, clientId],
  );
  return rows;
}

const record = (choices: Choices) =>
  Object.fromEntries([...choices].sort(([a], [b]) => a.localeCompare(b)));

export function createAssistantChoices(deps: {
  pool: Pool;
  audit: AuditLog;
  access: AssistantOffers;
}) {
  const { pool, audit, access } = deps;
  const ownActions = createOwnActions(audit);

  /**
   * Replaces what is stored with what `next` makes of it, whole, in one transaction that
   * holds the consent: a disconnect at the same moment comes before or after it. The
   * change is written down before it is made and after, with what was there.
   */
  async function replace(
    principal: Principal,
    requestId: string,
    clientId: string,
    next: (now: Choices) => Choices,
  ): Promise<Choices> {
    const grant = { personId: principal.id, clientId };
    const told = (status: string, before: Choices, after: Choices) =>
      audit.record({
        principal,
        requestId,
        action: "choose_assistant_apps",
        resource: { kind: "oauth_client", id: clientId },
        decision: "allow",
        status,
        reason: "own_session",
        assistantChoices: {
          client: clientId,
          before: record(before),
          after: record(after),
        },
      });
    const known = await choicesOf(pool, grant);
    await told("decided", known, next(known));
    const db = await pool.connect().catch((cause: unknown) => {
      throw unavailable(cause);
    });
    let before: Choices = known;
    let after: Choices = known;
    try {
      await db.query("begin");
      const consents = await held(db, grant);
      const [newest] = consents;
      if (newest === undefined) throw gone();
      const removed = await db.query<{ app: string; level: string }>(
        "delete from assistant_choice where consent_id=any($1) returning app,level",
        [consents.map(({ id }) => id)],
      );
      before = asChoices(removed.rows);
      after = next(before);
      // Without the scope the connection may have no choices at all.
      if (after.size > 0 && !newest.scopes.includes(APPS_USE_SCOPE))
        throw gone();
      if (after.size > 0)
        await db.query(
          `insert into assistant_choice(consent_id,app,level)
            select $1,chosen.app,chosen.level from unnest($2::text[],$3::text[]) as chosen(app,level)`,
          [newest.id, [...after.keys()], [...after.values()]],
        );
      await db.query("commit");
    } catch (cause) {
      await db.query("rollback").catch(() => undefined);
      const refused =
        cause instanceof ServiceError ? cause : unavailable(cause);
      await told(refused.code, known, known);
      throw refused;
    } finally {
      db.release();
    }
    await told("ok", before, after);
    return after;
  }

  /** The person themselves, in their own browser and not somebody viewing as them. */
  async function ownSession(principal: Principal, requestId: string) {
    if (ownBrowserSession(principal)) return;
    await audit.record({
      principal,
      requestId,
      action: "choose_assistant_apps",
      resource: { kind: "person", id: principal.id },
      decision: "deny",
      status: "forbidden",
      reason: "session_required",
    });
    throw new ServiceError(
      403,
      "forbidden",
      "Only your own signed-in browser session changes what an assistant may do.",
      undefined,
      {
        field: "credential",
        rule: "the person's own browser session",
        suggestion: "Ask the person to open Settings, My connected apps.",
      },
    );
  }

  /** The assistant a person is about to connect or has connected, as both are asked about it. */
  const assistant = (principal: Principal, clientId: string): Principal => {
    const { sid, ...person } = principal;
    return {
      ...person,
      ...(sid !== undefined && { sid }),
      via: "mcp",
      client_id: clientId,
      connection: {
        kind: "oauth",
        id: clientId,
        sessionId: null,
        issuedAt: 0,
        expiresAt: 0,
      },
    };
  };

  return {
    /** What this person may switch on for this client, by the person, the files and the ceiling. */
    switches: (principal: Principal, clientId: string): Promise<Switch[]> =>
      access.switches(assistant(principal, clientId)),

    choices: (principal: Principal, clientId: string): Promise<Choices> =>
      choicesOf(pool, { personId: principal.id, clientId }),

    /** What the consent page offers: each app this person may switch on, as it stands now. */
    offered: async (
      principal: Principal,
      clientId: string,
    ): Promise<OfferedApp[]> => {
      const [switches, now] = await Promise.all([
        access.switches(assistant(principal, clientId)),
        choicesOf(pool, { personId: principal.id, clientId }),
      ]);
      return asOffered(switches, now);
    },

    /**
     * Takes away what the person's answer on the consent page takes away, and gives
     * nothing. It comes before the provider is asked, so that where it fails nothing was
     * approved and nothing wider stands.
     */
    narrow: (
      principal: Principal,
      requestId: string,
      clientId: string,
      chosen: Choices,
    ): Promise<void> =>
      guarded(async () => {
        await ownSession(principal, requestId);
        const now = await choicesOf(pool, { personId: principal.id, clientId });
        const left = narrowed(now, chosen);
        if ([...now].every(([app, level]) => left.get(app) === level)) return;
        await replace(principal, requestId, clientId, (held) =>
          narrowed(held, chosen),
        );
      }),

    /** Stores what the person answered on the consent page, in place of what was there. */
    answer: (
      principal: Principal,
      requestId: string,
      clientId: string,
      chosen: Choices,
    ): Promise<Choices> =>
      guarded(async () => {
        await ownSession(principal, requestId);
        const now = await choicesOf(pool, { personId: principal.id, clientId });
        if (now.size === 0 && chosen.size === 0) return chosen;
        return replace(principal, requestId, clientId, () => chosen);
      }),

    /** Ends the connection whole where its answer could not be stored. */
    end: (principal: Principal, requestId: string, clientId: string) =>
      endClient(pool, ownActions, principal, requestId, clientId),

    /** Changes one app of one connection the person has. */
    change: (
      principal: Principal,
      requestId: string,
      connection: string,
      app: string,
      level: AssistantLevel | "off",
    ): Promise<{ app: string; level: AssistantLevel | "off" }> =>
      guarded(async () => {
        await ownSession(principal, requestId);
        const id = /^consent_([A-Za-z0-9_-]{1,64})$/u.exec(connection)?.[1];
        const { rows } = await pool
          .query<{ client_id: string }>(
            "select client_id from oauth_consent where id=$1 and user_id=$2",
            [id ?? "", principal.id],
          )
          .catch((cause: unknown) => {
            throw unavailable(cause);
          });
        const clientId = rows[0]?.client_id;
        if (clientId === undefined) throw gone();
        // Off needs no right: it only takes away, also from an app that is gone.
        if (level !== "off")
          checkChoice(
            await access.switches(assistant(principal, clientId)),
            app,
            level,
          );
        await replace(principal, requestId, clientId, (now) => {
          const next = new Map(now);
          if (level === "off") next.delete(app);
          else next.set(app, level);
          return next;
        });
        return { app, level };
      }),
  };
}
export type AssistantChoices = ReturnType<typeof createAssistantChoices>;
