import type { Pool } from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type { CatalogAction, PageCatalog } from "../access/page-catalog.js";
import { nameFor, type Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { Logger } from "../log.js";
import { inTheClear, namedIn, readRowNames } from "./action-row-scope.js";
import type { ShownName } from "./action-row-shown.js";
import { errorName } from "./action-decision.js";
import { CHAIN_COLUMNS, type InChain, toldChain } from "./action-continue.js";
import {
  CHANGED,
  createSendAccess,
  type SendScope,
  sentAction,
  stillWithin,
} from "./action-send-access.js";
import { sendAnswer, sendDid, sendRun, sendStatus } from "./action-send.js";
import { type KeptSteps, toldSteps } from "./action-steps.js";
import { requireOAuthGrant } from "./admin-action.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import type { RateLimiter } from "./rate-limit.js";
import { ServiceError, unavailable } from "./service-error.js";

/** What stands for a row that was checked and refused, in every door. */
export const HIDDEN_ROW = "A row you can no longer see";
/** The action is gone or another one now, so the row was never checked. */
export const CHANGED_ROW =
  "The action has changed since, so its row is not named";
/** It could not be decided or read, so nobody can say whether they may see the row. */
export const UNREAD_ROW = "The row could not be checked just now";

/** Whether the person may still run the action could not be decided. */
const UNDECIDED = "undecided";

/** Why a line's row is not named, and the sentence each reason reads as. */
const NOT_NAMED = {
  changed: CHANGED_ROW,
  hidden: HIDDEN_ROW,
  unread: UNREAD_ROW,
} as const;
const whyNotNamed = z.enum(["changed", "hidden", "unread"]);
/** What is known of one line's row: its name, or why it has none. */
type RowName = { seen: boolean } & (
  | {
      label: string;
      key: string;
      called?: ShownName | undefined;
      not_in_data?: true;
    }
  | { unnamed: z.infer<typeof whyNotNamed> }
);

const CURSOR =
  /^([12]\d{3}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)\|([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/u;
/** Where a page ended: when its last send was asked for, and its id. */
function place(cursor: string) {
  const found = CURSOR.exec(Buffer.from(cursor, "base64url").toString());
  const day = found?.[1]?.slice(0, 10);
  const time = Date.parse(found?.[1] ?? "");
  // A day the calendar lacks survives Date.parse as the next month's.
  return Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== day
    ? null
    : found;
}

export const sentQuery = z.strictObject({
  everyone: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z
    .string()
    .max(256)
    .refine(
      (value) => place(value) !== null,
      "the next_cursor of the page before, unchanged",
    )
    .optional(),
});

const sentLine = sendAnswer
  .omit({
    result: true,
    masked: true,
    result_shape: true,
    answer: true,
    does: true,
    run: true,
  })
  .extend({
    action: z.string(),
    /** The action's name for a person; its plain name where it is gone. */
    label: z.string(),
    /**
     * The row it was about, by its key where the person may see it now, else a
     * sentence that says why it is not named. Null for an action that starts from none.
     */
    on: z
      .object({
        label: z.string(),
        visible: z.boolean(),
        /** Why the row is not named; absent where it is. */
        unnamed: whyNotNamed.optional(),
        /** What the row is called; absent where nothing names it or it could not be read. */
        name: z.string().optional(),
        /** The row's key alone, beside its name. */
        key: z.string().optional(),
        /** The row has a name that is masked for them. */
        name_hidden: z.literal(true).optional(),
        /**
         * The row was not in our data when this was sent, so no name was known. It
         * stays so: a name that has arrived since is not given.
         */
        not_in_data: z.literal(true).optional(),
      })
      .nullable(),
    /**
     * Only in everyone's list. The name is null for somebody who is gone. A guest is a
     * visitor of an open demo, who has none.
     */
    who: z
      .object({
        kind: z.enum(["person", "service_account", "guest"]),
        name: z.string().nullable(),
      })
      .optional(),
    /**
     * What to say once all of it was done: the action's own `done` line, and
     * whether the service itself answers for it, which a handler's does not.
     * Absent where the action has changed since.
     */
    when_done: z
      .object({ title: z.string().optional(), confirmed: z.boolean() })
      .optional(),
    /** The handler's own sentence, for 24 hours and only to whoever asked. */
    message: z.string().optional(),
    /** Whether get_action_send answers the caller for this send. */
    opens: z.boolean(),
  });
export const sentAnswer = z.object({
  /** Newest first. */
  sends: z.array(sentLine),
  next_cursor: z.string().nullable(),
});
export type SentAnswer = z.infer<typeof sentAnswer>;

type Row = Parameters<typeof sendStatus>[0] &
  InChain &
  KeptSteps &
  SendScope & {
    requested_by: string;
    requested_by_kind: "person" | "service_account" | "anonymous";
    requested_by_name: string | null;
    at: string;
    run: unknown;
    /** The person was shown that the row is not in our data yet. */
    row_not_in_data: boolean;
  };

const inWords = (name: string) =>
  name.charAt(0).toUpperCase() + name.slice(1).replaceAll("_", " ");
/** `orders.order_id` is "Order", as a person says it before the key. */
const entityWord = (entity: string) =>
  inWords(
    entity.slice(entity.lastIndexOf(".") + 1).replace(/_(?:id|key)$/u, ""),
  );

/** One answer for each different question, however many lines ask it. */
function once<T>() {
  const asked = new Map<string, Promise<T>>();
  return (question: unknown, ask: () => Promise<T>) => {
    const key = JSON.stringify(question);
    const answer = asked.get(key) ?? ask();
    asked.set(key, answer);
    return answer;
  };
}

/**
 * What was sent: a person's own sends, or everyone's for an administrator. A line
 * holds no value that was typed. The key of a row is in it only where the person may
 * see the row and its key now, decided as for the send's status.
 */
export function createSentList({
  actions,
  connections = [],
  pool,
  logger,
  authorizer,
  catalog,
  audit,
  limiter,
  queries,
}: {
  actions: readonly CatalogAction[];
  connections?: PageCatalog["connections"];
  pool: Pool;
  logger: Logger;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  audit: AuditLog;
  limiter: Pick<RateLimiter, "take">;
  queries?: Pick<QueryService, "queryDataset">;
}) {
  const access = createSendAccess({
    actions,
    connections,
    pool,
    authorizer,
    catalog,
    queries,
  });

  /**
   * The action of a send the person may still run, or why not. One that cannot be
   * decided takes no other line with it, and the fault is logged. A line about a row says so.
   */
  const runnable = (principal: Principal, requestId: string, row: Row) =>
    access.runnable(principal, row).catch((cause: unknown) => {
      logger.error("An action of a sent list could not be decided", {
        request_id: requestId,
        action: row.action,
        error: errorName(cause),
      });
      return UNDECIDED;
    });

  /** What the rows of one entity are called, in one read. A list without it still stands. */
  async function namesOf(
    principal: Principal,
    requestId: string,
    { key_dimension, required_datasets }: Row,
    label: CatalogAction["entity_label"],
    keys: readonly string[],
  ): Promise<ReadonlyMap<string, ShownName> | undefined> {
    const naming = namedIn(required_datasets ?? [], label);
    if (
      naming === undefined ||
      key_dimension === null ||
      queries === undefined ||
      keys.length === 0
    )
      return undefined;
    try {
      return await readRowNames(
        pool,
        queries,
        principal,
        requestId,
        { dataset: naming.dataset, keyDimension: key_dimension },
        keys,
        naming.label,
      );
    } catch (cause) {
      logger.error("Names of a sent list could not be read", {
        request_id: requestId,
        error: cause instanceof Error ? cause.name : typeof cause,
      });
      return undefined;
    }
  }

  /** The rows of these sends the person may see now, by send, and what to call each. */
  async function rowsOf(
    principal: Principal,
    requestId: string,
    sends: readonly {
      row: Row;
      action: Awaited<ReturnType<typeof runnable>>;
    }[],
  ) {
    const names = new Map<string, RowName>();
    const groups = new Map<string, Row[]>();
    // By entity, which every action on it has the same one for.
    const labels = new Map<string, CatalogAction["entity_label"]>();
    for (const { row, action } of sends) {
      if (row.entity_key === null) continue;
      if (typeof action === "string") {
        names.set(row.id, {
          unnamed:
            action === CHANGED
              ? "changed"
              : action === UNDECIDED
                ? "unread"
                : "hidden",
          seen: false,
        });
        continue;
      }
      if ("app" in action.target && action.entity === undefined) {
        // No warehouse row stands behind it: who may run it may read its key.
        names.set(row.id, {
          label: `${action.target.label} ${row.entity_key}`,
          key: row.entity_key,
          seen: true,
        });
        continue;
      }
      if (action.entity !== undefined)
        labels.set(action.entity, action.entity_label);
      const group = JSON.stringify([
        row.action_entity,
        row.key_dimension,
        row.required_datasets,
      ]);
      groups.set(group, [...(groups.get(group) ?? []), row]);
    }
    await Promise.all(
      [...groups.values()].map(async (rows) => {
        const [first] = rows;
        const entity = first?.action_entity;
        if (first === undefined || entity == null) return;
        try {
          const [seen, clear] = await Promise.all([
            access.rows(
              principal,
              first,
              rows.flatMap((row) => row.entity_key ?? []),
            ),
            inTheClear(pool, authorizer, principal, [
              ...new Set([entity, first.key_dimension ?? entity]),
            ]),
          ]);
          const called =
            seen === CHANGED || !clear
              ? undefined
              : await namesOf(
                  principal,
                  requestId,
                  first,
                  labels.get(entity),
                  rows.flatMap(({ entity_key: key, row_not_in_data: none }) =>
                    key !== null && !none && seen.has(key) ? [key] : [],
                  ),
                );
          for (const row of rows)
            if (seen === CHANGED)
              names.set(row.id, { unnamed: "changed", seen: false });
            else if (row.entity_key !== null && seen.has(row.entity_key))
              names.set(row.id, {
                ...(clear
                  ? {
                      label: `${entityWord(entity)} ${row.entity_key}`,
                      key: row.entity_key,
                      ...(row.row_not_in_data
                        ? { not_in_data: true as const }
                        : { called: called?.get(row.entity_key) }),
                    }
                  : { unnamed: "hidden" }),
                seen: true,
              });
        } catch (cause) {
          // The list still says what was sent; the row is not named.
          logger.error("Rows of a sent list could not be checked", {
            request_id: requestId,
            error: cause instanceof Error ? cause.name : typeof cause,
          });
          for (const row of rows)
            names.set(row.id, { unnamed: "unread", seen: false });
        }
      }),
    );
    return names;
  }

  /** A row nothing is known of is one the person cannot see. */
  function onLine(name: RowName = { unnamed: "hidden", seen: false }) {
    return "label" in name
      ? {
          label: name.label,
          visible: true,
          ...(name.called?.text != null && {
            key: name.key,
            name: name.called.text,
          }),
          ...(name.called?.hidden === true && { name_hidden: true as const }),
          ...(name.not_in_data && { not_in_data: true as const }),
        }
      : {
          label: NOT_NAMED[name.unnamed],
          visible: false,
          unnamed: name.unnamed,
        };
  }

  async function page(
    principal: Principal,
    requestId: string,
    { everyone, limit, cursor }: z.output<typeof sentQuery>,
  ): Promise<{ answer: SentAnswer; undecided: number }> {
    const after = cursor === undefined ? null : place(cursor);
    const { rows: found } = await pool.query<Row>(
      `select l.*,k.* from public.action_send_list($1,$2,$3,$4,$5,$6) l
         cross join lateral (select s.row_not_in_data,s.step_names,s.step_counts,s.step_now,s.step_before,
             s.waits,s.wakes_at,s.wrote,s.paused_name,${CHAIN_COLUMNS}
           from public.action_send s where s.id=l.id) k
         order by l.requested_at desc,l.id desc`,
      [
        principal.id,
        principal.kind,
        everyone,
        after?.[1] ?? null,
        after?.[2] ?? null,
        limit + 1,
      ],
    );
    const rows = found.slice(0, limit);
    const decided = once<Awaited<ReturnType<typeof runnable>>>();
    const sends = await Promise.all(
      rows.map(async (row) => ({
        row,
        action: await decided(
          [
            row.action,
            row.connection,
            row.operation,
            row.operation_digest,
            row.action_entity,
            row.required_datasets,
          ],
          () => runnable(principal, requestId, row),
        ),
      })),
    );
    const names = await rowsOf(principal, requestId, sends);
    const last = rows.at(-1);
    /** The lines nobody could say more of just now: the action, or the row it is about. */
    const undecided = sends.filter(({ row, action }) => {
      const name = names.get(row.id);
      return (
        action === UNDECIDED ||
        (name !== undefined && "unnamed" in name && name.unnamed === "unread")
      );
    }).length;
    const answer: SentAnswer = {
      sends: sends.map(({ row, action }) => {
        const name = names.get(row.id);
        const opens =
          typeof action !== "string" &&
          (row.entity_key === null || name?.seen === true);
        const run = sendRun.safeParse(row.run);
        const message =
          row.own && opens && stillWithin(principal, action, row.fields)
            ? run.data?.message
            : undefined;
        // What it did holds also where the person may no longer run it.
        const judged = sentAction(access.declared, connections, row);
        const status = sendStatus(row, {
          ...sendDid(judged, row.run, connections),
          unnamed: typeof action === "string",
        });
        return sentLine.parse({
          ...status,
          // Also of their own send of an action that is another one now. The words are
          // those of the file when they pressed, so nothing newer is told.
          ...((opens || (row.own && action === CHANGED)) &&
            toldSteps(row, status)),
          ...(row.own &&
            toldChain(
              principal,
              row,
              status.effect,
              opens ? action : undefined,
            )),
          action: row.action,
          label: access.declared.get(row.action)?.label ?? inWords(row.action),
          on: row.entity_key === null ? null : onLine(name),
          ...(everyone && {
            who:
              row.requested_by_kind === "anonymous"
                ? { kind: "guest", name: "Guest" }
                : {
                    kind: row.requested_by_kind,
                    name:
                      row.requested_by_kind === "service_account"
                        ? row.requested_by
                        : nameFor(principal, row.requested_by_name),
                  },
          }),
          ...(judged && {
            when_done: {
              ...(judged.done !== undefined && { title: judged.done }),
              confirmed: "operation" in judged.target,
            },
          }),
          ...(message && { message }),
          opens,
        });
      }),
      next_cursor:
        found.length > limit && last !== undefined
          ? Buffer.from(`${last.at}|${last.id}`).toString("base64url")
          : null,
    };
    return { answer, undecided };
  }

  return async (
    principal: Principal,
    requestId: string,
    query: z.output<typeof sentQuery>,
  ): Promise<SentAnswer> => {
    const record = async (
      decision: "allow" | "deny",
      status: string,
      rows?: number,
      undecided = 0,
    ) => {
      try {
        await audit.record({
          principal,
          requestId,
          resource: {
            kind: "action",
            id: query.everyone ? "sent:everyone" : "sent:mine",
          },
          action: "status",
          decision,
          status,
          ...(rows !== undefined && { rows }),
          ...(undecided > 0 && {
            reason: `${String(undecided)} could not be decided`,
          }),
        });
      } catch (cause) {
        throw unavailable(cause);
      }
    };
    // A token of the caller's query allowance, as the other lists take one,
    // before anything is decided or read; a window's first refusal is audited.
    const taken = await limiter
      .take(principal, true)
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });
    if (!taken.allowed) {
      if (taken.first === true) await record("deny", "rate_limited");
      throw new ServiceError(
        429,
        "rate_limited",
        `Rate limited. Retry after ${String(taken.retryAfter)} s.`,
        taken.retryAfter,
      );
    }
    let read: Awaited<ReturnType<typeof page>> | undefined;
    try {
      if (!query.everyone || (await mayReadEveryones(authorizer, principal)))
        read = await page(principal, requestId, query);
    } catch (cause) {
      logger.error("Sent list failed", {
        request_id: requestId,
        error: cause instanceof Error ? cause.name : typeof cause,
      });
      await record("deny", "unavailable");
      throw unavailable(cause);
    }
    if (read === undefined) {
      await record("deny", "forbidden");
      throw forbidden();
    }
    const { answer, undecided } = read;
    await record("allow", "ok", answer.sends.length, undecided);
    return answer;
  };
}

/**
 * Everyone's sends are for whoever may read the audit log, which names them
 * too, and holds the role that reads another person's send: an administrator's
 * own browser session or `mb`, never a service account or another client. The
 * list and the navigation's entry for it both ask this.
 */
export async function mayReadEveryones(
  authorizer: Authorizer,
  principal: Principal,
): Promise<boolean> {
  if (principal.kind !== "person" || !principal.roles.includes("admin"))
    return false;
  try {
    requireOAuthGrant(principal, forbidden, {
      write: false,
      scope: "access:write",
    });
  } catch {
    return false;
  }
  const [allowed] = await authorizer.authorize(principal, "read_audit", [
    { kind: "admin", id: "action_send", attr: {} },
  ]);
  return allowed === true;
}

const forbidden = () =>
  new ServiceError(
    403,
    "forbidden",
    "Only an administrator sees what everyone sent.",
    undefined,
    {
      field: "everyone",
      value: "true",
      rule: "admin/read_audit, the admin role and a person's own sign-in",
      suggestion: "Leave everyone out to list your own sends.",
    },
  );
