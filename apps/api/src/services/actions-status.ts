import type { Pool } from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type {
  CatalogAction,
  PageCatalog,
  ProjectApp,
} from "../access/page-catalog.js";
import type { MaskingAudit } from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { Logger } from "../log.js";
import { CHAIN_COLUMNS, type InChain, toldChain } from "./action-continue.js";
import {
  CHANGED,
  createSendAccess,
  type SendScope,
  stillWithin,
} from "./action-send-access.js";
import {
  type ResultShape,
  type SendAnswer,
  sendDid,
  sendRun,
  sendStatus,
  withKept,
} from "./action-send.js";
import { type KeptSteps, toldSteps } from "./action-steps.js";
import { labelOf } from "./action-words.js";
import { maskResult } from "./action-result-mask.js";
import { appsOnScreen } from "./apps.js";
import { invalidName } from "./audit-name.js";
import { refusePausedApp } from "./pauses.js";
import {
  notFound,
  ServiceError,
  unavailable,
  type DatasetCatalog,
  type QueryService,
} from "./query.js";
import { catalogTagPolicies, type TagPolicies } from "./query-masking.js";

type Row = Parameters<typeof sendStatus>[0] &
  InChain &
  KeptSteps & {
    requested_by: string;
    requested_by_kind: string;
  };

type AnswerState = SendAnswer["answer"];

/** The database keeps a result this long after the send ended. */
const KEPT_MS = 24 * 60 * 60 * 1000;
const isPast = (finished: Date | null) =>
  finished !== null && Date.now() - finished.getTime() >= KEPT_MS;

/** What the action's file declares, without the tags: `masked` says which hold here. */
const shapeOf = (action: CatalogAction): ResultShape =>
  (action.result ?? []).map((each) =>
    each.type === "table"
      ? {
          name: each.name,
          type: each.type,
          columns: each.columns.map(({ name, type }) => ({ name, type })),
        }
      : { name: each.name, type: each.type },
  );

export type ActionStatus = ReturnType<typeof createActionStatus>;
export function createActionStatus({
  actions,
  connections = [],
  apps = [],
  pool,
  logger,
  authorizer,
  catalog,
  audit,
  queries,
  tagPolicies = catalogTagPolicies(pool),
  maskingKey,
}: {
  actions: readonly CatalogAction[];
  connections?: PageCatalog["connections"];
  /** The project's apps: who may open one, and which actions its page may follow. */
  apps?: readonly ProjectApp[];
  pool: Pick<Pool, "query">;
  logger: Logger;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  audit: AuditLog;
  queries?: Pick<QueryService, "queryDataset">;
  tagPolicies?: TagPolicies;
  maskingKey?: Buffer;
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
   * The app whose page asks. To someone who may not open it, it is as one that is
   * not there, and a paused one is told nothing. Asked at every read, before
   * anything of the send is: an open page keeps asking after either changed.
   */
  async function opened(principal: Principal, name: string) {
    const found = (await appsOnScreen(authorizer, principal, apps)).find(
      ({ app }) => app.name === name,
    );
    if (found === undefined) throw notFound("app_not_found");
    await refusePausedApp(pool, found.app);
    return found.app;
  }

  /** The action of a send the person may still run on that row, if it is one. */
  async function visible(principal: Principal, scope: SendScope) {
    const action = await access.runnable(principal, scope);
    // A create, or an action about nothing, started from no row.
    if (typeof action === "string") return null;
    if (scope.entity_key === null || !action.entity) return action;
    const seen = await access.rows(principal, scope, [scope.entity_key]);
    return seen !== CHANGED && seen.has(scope.entity_key) ? action : null;
  }

  /**
   * What the send gave back and how a handler's run went, for whoever asked and
   * only while they were still given what they typed.
   */
  async function kept(
    principal: Principal,
    id: string,
    action: CatalogAction,
    scope: SendScope,
    decided: (masking: MaskingAudit) => void,
    /** The app whose page is told: another origin, where every tagged column arrives masked. */
    app?: string,
  ) {
    if (!scope.own) return {};
    if (!stillWithin(principal, action, scope.fields)) return {};
    const {
      rows: [row],
    } = await pool.query<{
      result: Record<string, unknown> | null;
      run: unknown;
    }>("select result,run from public.action_send_result_read($1,$2,$3)", [
      id,
      principal.id,
      principal.kind,
    ]);
    if (row === undefined) return {};
    const shown =
      row.result === null || action.result === undefined
        ? undefined
        : await maskResult(
            { authorizer, policies: tagPolicies, key: maskingKey },
            app === undefined
              ? principal
              : { ...principal, app_read: { app, read: "sent", unmask: [] } },
            action.result,
            row.result,
          );
    if (shown?.audit) decided(shown.audit);
    // The page of an app gets what was given back, and no word of the run.
    if (app !== undefined)
      return shown
        ? {
            result: shown.result,
            result_shape: shapeOf(action),
            ...(shown.masked.length > 0 && { masked: shown.masked }),
          }
        : {};
    const run = sendRun.safeParse(row.run);
    // Named where the file has a label; else the reader writes the name out.
    const named = run.data?.calls.map((call) => {
      const [name = ""] = call.operation.split(".");
      const service = labelOf(connections, name);
      return service === undefined ? call : { ...call, service };
    });
    return {
      ...(shown && { result: shown.result, result_shape: shapeOf(action) }),
      ...(shown && shown.masked.length > 0 && { masked: shown.masked }),
      ...(run.success && { run: { ...run.data, calls: named ?? [] } }),
    };
  }

  /**
   * The record of the run, only to decide the send's effect, and whether it kept
   * something it gave back. It is read as whoever asked for the send, so an
   * administrator is told the same effect, and neither the record nor a word of the
   * result goes into the answer from here.
   */
  async function recorded(
    requestId: string,
    row: Row,
  ): Promise<{ run?: unknown; gave: boolean } | undefined> {
    try {
      const { rows } = await pool.query<{ run: unknown; gave: boolean }>(
        "select run,result is not null as gave from public.action_send_result_read($1,$2,$3)",
        [row.id, row.requested_by, row.requested_by_kind],
      );
      return { run: rows[0]?.run ?? undefined, gave: rows[0]?.gave === true };
    } catch (cause) {
      logger.error("Action run record check failed", {
        request_id: requestId,
        error: cause instanceof Error ? cause.name : typeof cause,
      });
      return undefined;
    }
  }

  /**
   * `app` asks for that app's page, which has to be open to the caller and not
   * paused: only a send the caller made, of an action the app's file lists, and any
   * other answers as a missing one.
   */
  return async (
    principal: Principal,
    requestId: string,
    id: string,
    app?: string,
    /**
     * For a caller that decides on what was given back: where that could not be read or
     * checked, it is an error, and never an answer without it.
     */
    whole = false,
  ) => {
    let answer: AnswerState;
    let does: SendAnswer["does"];
    let row: Row | undefined;
    /** Its action, where the caller sent it and may still run it on that row. */
    let mine: CatalogAction | undefined;
    let did: Parameters<typeof sendStatus>[1] | undefined;
    let answered: Awaited<ReturnType<typeof kept>> = {};
    let masking: MaskingAudit | undefined;
    // A check that could not be made is no answer, and the caller may ask again.
    let failed: unknown;
    let incomplete: unknown;
    // The app is refused before anything of the send is read.
    let refused: ServiceError | undefined;
    try {
      // A guest of an open demo is told what the app's page is, and nothing besides.
      if (principal.guest !== undefined && app === undefined)
        throw notFound("action_not_found");
      const asking =
        app === undefined
          ? undefined
          : await opened(principal, app).catch((cause: unknown) => {
              if (cause instanceof ServiceError && cause.status < 500)
                refused = cause;
              throw cause;
            });
      if (z.uuid().safeParse(id).success) {
        const {
          rows: [scope],
        } = await pool.query<SendScope>(
          "select * from public.action_send_scope($1,$2,$3,$4)",
          [id, principal.id, principal.kind, principal.roles.includes("admin")],
        );
        const asked =
          scope !== undefined &&
          (asking === undefined ||
            (scope.own && asking.actions?.includes(scope.action) === true));
        const action = asked && (await visible(principal, scope));
        if (asked && action) {
          const { rows } = await pool.query<Row>(
            `select s.id,s.status,s.reason,s.effect,s.requested_at,s.started_at,s.finished_at,s.requested_by,s.requested_by_kind,s.step_names,s.step_counts,s.step_now,s.step_before,s.waits,s.wakes_at,s.wrote,s.paused_name,${CHAIN_COLUMNS} from public.action_send s where s.id=$1`,
            [id],
          );
          row = rows[0];
          if (scope.own) mine = action;
          does = action.does;
          const record = row && (await recorded(requestId, row));
          // The page of an app is another origin: its reasons name no service.
          if (row !== undefined)
            did = {
              ...sendDid(action, record?.run, connections),
              unnamed: asking !== undefined,
            };
          // A result that cannot be decided is left out; the outcome is not.
          if (row !== undefined)
            answered = await kept(
              principal,
              id,
              action,
              scope,
              (decided) => {
                masking = decided;
              },
              asking?.name,
            ).catch((cause: unknown) => {
              logger.error("Action result check failed", {
                request_id: requestId,
                error: cause instanceof Error ? cause.name : typeof cause,
              });
              incomplete = cause;
              return {};
            });
          if (row !== undefined && record === undefined)
            incomplete ??= new Error("the record of the run was not read");
          if (row !== undefined && action.result !== undefined)
            answer =
              answered.result !== undefined
                ? "shown"
                : record === undefined
                  ? undefined
                  : record.gave
                    ? scope.own
                      ? "withheld"
                      : "theirs"
                    : isPast(row.finished_at)
                      ? "expired"
                      : undefined;
        }
      }
    } catch (cause) {
      logger.error("Action status check failed", {
        request_id: requestId,
        error: cause instanceof Error ? cause.name : typeof cause,
      });
      // What refuses this caller stays hidden as a send that is not there.
      if (
        !(cause instanceof ServiceError) ||
        cause.status >= 500 ||
        cause.status === 429
      )
        failed = cause;
    }
    if (whole && incomplete !== undefined) failed = incomplete;
    const told = row !== undefined && !(whole && incomplete !== undefined);
    try {
      await audit.record({
        principal,
        requestId,
        resource: { kind: "action", id: invalidName(id) },
        action: "status",
        decision: told ? "allow" : "deny",
        status: told
          ? "ok"
          : failed === undefined
            ? (refused?.code ?? "action_not_found")
            : "unavailable",
        ...(app !== undefined && {
          reason: JSON.stringify({
            // A name the project does not declare could be anything (audit-name.ts).
            app: apps.some(({ name }) => name === app) ? app : invalidName(app),
          }),
        }),
        ...(masking && { masking }),
      });
    } catch (cause) {
      throw unavailable(cause);
    }
    if (refused !== undefined) throw refused;
    if (!told && failed !== undefined) throw unavailable(failed);
    if (row === undefined || did === undefined)
      throw notFound("action_not_found");
    // To the page of an app a send that waits is still on its way.
    const { waits, ...status } = sendStatus(
      app !== undefined && row.status === "waiting"
        ? { ...row, status: "sending" }
        : row,
      did,
    );
    return {
      ...withKept(status, answered),
      // The page of an app learns how it ended, and nothing of the way there.
      ...(app === undefined && {
        ...(waits !== undefined && { waits }),
        ...toldSteps(row, status),
        ...(mine && toldChain(principal, row, status.effect, mine)),
      }),
      // Said only of a send that did all of it: any other gave no result.
      ...(answer !== undefined &&
        status.status === "done" &&
        status.effect === "all" && {
          answer,
          ...(does !== undefined && { does }),
        }),
    };
  };
}
