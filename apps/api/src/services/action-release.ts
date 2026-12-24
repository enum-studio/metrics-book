import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import type { Submitted } from "../access/action-decide.js";
import { databaseRolesForUser } from "../access/database-access.js";
import type { CatalogAction, PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { ProjectAccess } from "../access/project-access.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { Logger } from "../log.js";
import {
  type ActionDecision,
  errorName,
  unfinished,
} from "./action-decision.js";
import { actionBinding } from "./action-send.js";
import { totalsOfSend } from "./action-totals.js";
import type { AssistantRequests } from "./assistant-requests.js";
import { actionConnections, pausedNames } from "./pauses.js";

const SCAN_MS = 2000;
/** An answer older than this is thrown away, and the sender asks again. */
const DECISION_MS = 20_000;

/** A send the sender waits for, as action_send_release_wanted gives it. */
type Wanted = {
  id: string;
  /** Which request for a release this is; the sender asks again after a while. */
  wanted: string;
  action: string;
  connection: string;
  operation: string;
  operation_digest: string;
  action_entity: string | null;
  entity_key: string | null;
  fields: Record<string, unknown>;
  /** What each number the policy decided on counted at the press, by field. */
  units: Record<string, string> | null;
  requested_by: string;
  requested_by_kind: "person" | "service_account";
  via: Principal["via"];
  client_id: string | null;
  session_id: string | null;
  request_id: string;
  /** Its handler has run before and waited, so what it kept is from that code. */
  waited: boolean;
  /** The door of the assistant the person approved it for; null for a press of theirs. */
  asked_via: "assistant" | "cli" | "api" | null;
  /** The client that asked, and the action's name as it was asked. Null without a request. */
  asked_by: string | null;
};
/** `unused`: decided, and the answer changed nothing, since it came too late. */
export type ReleaseOutcome = "released" | "refused" | "unused" | "undecided";

export type ActionReleaseDeps = {
  actions: readonly CatalogAction[];
  connections: PageCatalog["connections"];
  pool: pg.Pool;
  listener: () => Promise<pg.PoolClient>;
  decision: ActionDecision;
  access: Pick<ProjectAccess, "serviceAccounts">;
  audit: AuditLog;
  logger: Logger;
  /**
   * Which of the four answers says no to an assistant now (assistant-requests.ts). A send
   * a person approved for one leaves only with a yes, so without this none does.
   */
  refuser?: AssistantRequests["refuser"];
  now?: () => number;
};

/**
 * Asks again before a send leaves, and each time a handler that waits is woken
 * (docs/decisions/connections.md, "Asked again before it is sent"). The sender
 * names the sends it waits for, and the database lets none of them go without the
 * release given here. So an api that is down, or that cannot decide, sends
 * nothing: the grant runs out after ten minutes, and a send that has waited ends
 * when its whole time is over.
 */
export function createActionReleases(deps: ActionReleaseDeps) {
  const { pool, decision, logger, now = () => performance.now() } = deps;
  const byName = new Map(deps.actions.map((action) => [action.name, action]));

  /** Who asked, with the roles and assigned values they have now. */
  async function requester(send: Wanted): Promise<Principal> {
    const principal: Principal = {
      kind: send.requested_by_kind,
      id: send.requested_by,
      roles: [],
      attributes: {},
      via: send.via,
      client_id: send.client_id,
      ...(send.session_id !== null && { sid: send.session_id }),
      // Pressed in their own browser, so asked again as the person alone.
      ...(send.via === "browser" && { nobody_calls: true as const }),
      ...(send.asked_via !== null && { asked_via: send.asked_via }),
    };
    if (principal.kind === "person") {
      // Nobody who is gone or suspended has a role here.
      const today = await databaseRolesForUser(pool, principal.id);
      return today === null ? principal : { ...principal, ...today };
    }
    const declared = deps.access.serviceAccounts.get(principal.id);
    return declared === undefined
      ? principal
      : {
          ...principal,
          roles: [...declared.roles],
          attributes: structuredClone(declared.attributes),
        };
  }

  type Verdict = {
    reason?: string;
    /** The action, or what it calls, is another one than the send is bound to. */
    changed?: true;
    /** What it calls, where one of these is paused: it then ends as that. */
    paused?: readonly string[];
    dataset?: string;
    submitted?: Submitted;
  };
  /** The questions of the press, asked now. A reason is a no; it throws where nobody could say. */
  async function ask(send: Wanted, principal: Principal): Promise<Verdict> {
    if (principal.roles.length === 0) return { reason: "requester_gone" };
    const action = byName.get(send.action);
    const binding = action && actionBinding(deps.connections, action);
    if (
      action === undefined ||
      binding?.connection !== send.connection ||
      binding.operation !== send.operation ||
      binding.digest !== send.operation_digest ||
      (action.entity ?? null) !== send.action_entity ||
      (action.starts_from === "nothing") !== (send.entity_key === null)
    )
      return { reason: "action_changed", changed: true };
    // Approved for an assistant: the file, the ceiling and the person's choice have to say
    // yes still, beside the person's own rights below. Without its request nobody can ask.
    if (send.asked_via !== null) {
      const no =
        send.asked_by === null || deps.refuser === undefined
          ? "choice"
          : await deps.refuser(
              principal,
              { client_id: send.asked_by, door: send.asked_via },
              action,
            );
      if (no !== null) return { reason: `assistant_${no}` };
    }
    const calls = actionConnections(action);
    if ((await pausedNames(pool, calls)).size > 0)
      return { reason: "paused", paused: calls };
    const { made } = await decision.admit(
      {
        principal,
        requestId: send.request_id,
        action,
        type: undefined,
        again: true,
        left: send.waited,
      },
      {},
      {
        typed: () =>
          Promise.resolve({
            fields: send.fields,
            ...(send.entity_key !== null && { entity_key: send.entity_key }),
          }),
      },
    );
    const [dataset] = made.datasets;
    const about = dataset === undefined ? {} : { dataset };
    if (made.refused !== undefined)
      // Its fields passed when it was pressed, so it is the action that changed.
      return made.by === "field"
        ? { reason: "action_changed", changed: true, ...about }
        : { reason: made.reason, ...about };
    // Asked after who they are and what is theirs, as at the press.
    if ((await decision.keyHeld(principal, action, send.fields)) !== null)
      return { reason: "key_held", ...about };
    // The person confirmed the values that are kept with the send, so they are not read
    // again. Whether they may still leave is.
    if ((await decision.columnsHeld(principal, action)) !== null)
      return { reason: "row_held", ...about };
    const may = await decision.submit(made, () =>
      totalsOfSend(pool, action, send),
    );
    // The policy may allow 1,000 of either currency, but the person pressed for
    // one. The row may say another now, and so may an action deployed since.
    const changed =
      may.refused === undefined &&
      !isDeepStrictEqual(may.units ?? {}, send.units ?? {});
    return {
      ...about,
      ...(may.submitted && { submitted: may.submitted }),
      ...(may.refused !== undefined && { reason: may.reason }),
      ...(changed && { reason: "unit_changed" }),
    };
  }

  async function decide(send: Wanted): Promise<ReleaseOutcome> {
    const started = now();
    try {
      const principal = await requester(send);
      const {
        reason,
        paused,
        changed = false,
        ...about
      } = await ask(send, principal);
      const [status, answer, given] =
        reason === undefined
          ? (["released", "action_send_release", send.wanted] as const)
          : paused !== undefined
            ? // The database looks again, so a resume in between ends nothing.
              (["paused", "action_send_pause", paused] as const)
            : changed && send.waited
              ? ([
                  "connection_changed",
                  "action_send_release_changed",
                  send.wanted,
                ] as const)
              : ([
                  "access_changed",
                  "action_send_release_refuse",
                  send.wanted,
                ] as const);
      if (now() - started > DECISION_MS) throw new Error("decided too late");
      const event = {
        principal,
        requestId: send.request_id,
        resource: { kind: "action", id: send.action },
        action: "release",
        decision: reason === undefined ? "allow" : "deny",
      } as const;
      // On record before it has any effect, as a press is.
      await deps.audit.record({
        ...event,
        status,
        ...(reason !== undefined && { reason }),
        ...about,
      });
      // With the request it answers: the sender may have asked anew since.
      const { rows } = await pool
        .query<{ held: boolean }>(`select public.${answer}($1,$2) as held`, [
          send.id,
          given,
        ])
        .catch(async (cause: unknown) => {
          // The row above says more than happened, so another says how it ended.
          await deps.audit.record({
            ...event,
            status: "unavailable",
            reason: unfinished(cause),
          });
          throw cause;
        });
      if (rows[0]?.held !== true) {
        // The grant ran out, or another answer or a newer request came first.
        await deps.audit.record({
          ...event,
          status: "unused",
          reason: "answered_too_late",
        });
        logger.info("Action release had no effect", { send_id: send.id });
        return "unused";
      }
      return reason === undefined ? "released" : "refused";
    } catch (error) {
      // No answer is no refusal: the send waits, and the sender asks again.
      logger.warn("Action release undecided", {
        send_id: send.id,
        error: errorName(error),
      });
      return "undecided";
    }
  }

  /** The requests answered or being answered, so each is decided once here. */
  const taken = new Map<string, string>();
  const deciding = new Set<Promise<unknown>>();
  /** Starts a decision for every send that waits; one that is slow holds up no other. */
  async function scan(): Promise<Promise<ReleaseOutcome>[]> {
    const { rows } = await pool.query<Wanted>(
      `select w.*,s.waits>0 as waited,s.asked_via,r.client_id as asked_by
         from public.action_send_release_wanted() w
         join public.action_send s on s.id=w.id
         left join public.assistant_request r on r.send_id=s.id`,
    );
    const waiting = new Set(rows.map((row) => row.id));
    for (const id of taken.keys()) if (!waiting.has(id)) taken.delete(id);
    return rows
      .filter((row) => taken.get(row.id) !== row.wanted)
      .map((row) => {
        taken.set(row.id, row.wanted);
        const made = decide(row);
        deciding.add(made);
        void made.finally(() => deciding.delete(made));
        return made;
      });
  }

  let stopped = true;
  let scanning: Promise<void> | undefined;
  let again = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let listener: pg.PoolClient | undefined;
  let connecting: Promise<void> | undefined;
  /** One scan at a time; a wake during one asks for one more, never a queue. */
  function wake() {
    if (stopped) return;
    if (scanning !== undefined) {
      again = true;
      return;
    }
    scanning = scan()
      .then(
        () => undefined,
        (error: unknown) => {
          logger.error("Action release scan failed", {
            error: errorName(error),
          });
        },
      )
      .finally(() => {
        scanning = undefined;
        if (again) {
          again = false;
          wake();
        }
      });
  }
  const lost = (error: Error) => {
    const failed = listener;
    listener = undefined;
    failed?.removeListener("notification", wake);
    failed?.release(true);
    logger.warn("Action release listener failed; the scan goes on", {
      error: errorName(error),
    });
  };
  async function listen() {
    const client = await deps.listener();
    client.on("notification", wake);
    client.once("error", lost);
    listener = client;
    try {
      await client.query("listen action_release");
    } catch (error) {
      // An error event may have given the client back already.
      if (listener === client)
        lost(error instanceof Error ? error : new Error("listen failed"));
    }
  }
  /** The scan is what counts, so a listener that is lost is only tried again. */
  function tick() {
    if (listener === undefined)
      connecting ??= listen()
        .catch((error: unknown) => {
          logger.warn("Action release listener failed; the scan goes on", {
            error: errorName(error),
          });
        })
        .finally(() => {
          connecting = undefined;
        });
    wake();
  }

  return {
    /** Decides everything that waits now, for tests. */
    drain: async () => Promise.all(await scan()),
    start() {
      if (!stopped) return;
      stopped = false;
      timer = setInterval(tick, SCAN_MS);
      tick();
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      timer = undefined;
      await connecting;
      await scanning;
      await Promise.allSettled(deciding);
      const client = listener;
      listener = undefined;
      if (client === undefined) return;
      client.removeListener("notification", wake);
      client.removeListener("error", lost);
      let broken = true;
      try {
        await client.query("unlisten action_release");
        broken = false;
      } finally {
        client.release(broken);
      }
    },
  };
}
