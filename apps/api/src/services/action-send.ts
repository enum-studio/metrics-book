import { createHash } from "node:crypto";
import { z } from "zod";
import type { DeployedConnection } from "../access/connection-origins.js";
import type { CatalogAction, PageCatalog } from "../access/page-catalog.js";
import { sendChain } from "./action-continue.js";
import { sendSteps, UNDER_WAY } from "./action-steps.js";
import { againWords, partWords, serviceName } from "./action-words.js";
import { ServiceError } from "./service-error.js";

type Connections = PageCatalog["connections"];
export function connectionOperation(
  connections: Connections,
  target: { connection: string; operation: string },
) {
  return connections
    .find((entry) => entry.name === target.connection)
    ?.allow.find((entry) => entry.operation === target.operation);
}
export function connectionOperationDigest(
  connections: Connections,
  target: { connection: string; operation: string },
): string | undefined {
  const connection = connections.find(
    (entry) => entry.name === target.connection,
  );
  const operation = connectionOperation(connections, target);
  if (connection === undefined || operation === undefined) return undefined;
  if (operation.digest !== undefined) return operation.digest;
  // The one-credential form. Anything else carries its digest from the build.
  if (
    connection.auth !== undefined ||
    connection.headers !== undefined ||
    connection.secret_names.length !== 1
  )
    return undefined;
  return createHash("sha256")
    .update(
      JSON.stringify([
        connection.origin,
        operation.method,
        operation.path,
        connection.secret_names[0],
      ]),
    )
    .digest("hex");
}

/**
 * `digest`, which the files make, with the origins in use for the connections an action
 * may call. Unchanged where this deployment names none of them. The sender's twin is
 * `bound_digest` (apps/cli/src/metrics_book/project/connection_origins.py).
 */
export function originBinding(
  digest: string,
  connections: readonly { name: string; deployed_origin?: string }[],
  called: readonly string[],
): string {
  const moved = [...new Set(called)].sort().flatMap((name) => {
    const origin = connections.find(
      (each) => each.name === name,
    )?.deployed_origin;
    return origin === undefined ? [] : [[name, origin]];
  });
  if (moved.length === 0) return digest;
  return createHash("sha256")
    .update(JSON.stringify([digest, moved]))
    .digest("hex");
}

/**
 * What a queued send of an action on a connection or an app is bound to, as the
 * sender checks it: its operation, or its handler on the first of its connections,
 * and for a connection the origins in use. Undefined for an action on a record, and
 * for one the build left incomplete.
 */
export function actionBinding(
  connections: readonly DeployedConnection[],
  action: Pick<CatalogAction, "target" | "handler_digest">,
): { connection: string; operation: string; digest: string } | undefined {
  const { target } = action;
  if ("records" in target) return undefined;
  // Its digest is the build's: the api reads no path and signs nothing. An app's
  // origins have no part in it.
  if ("app" in target)
    return {
      connection: target.app,
      operation: target.operation,
      digest: target.digest,
    };
  if ("operation" in target) {
    const digest = connectionOperationDigest([...connections], target);
    return digest === undefined
      ? undefined
      : {
          ...target,
          digest: originBinding(digest, connections, [target.connection]),
        };
  }
  const connection =
    "connection" in target ? target.connection : target.connections[0];
  if (connection === undefined || action.handler_digest === undefined)
    return undefined;
  return {
    connection,
    operation: target.handler,
    digest: originBinding(
      action.handler_digest,
      connections,
      "connection" in target ? [target.connection] : target.connections,
    ),
  };
}

/**
 * Whether a run can delete at a service: it says so, or one of the operations it
 * may call is a DELETE. Such a run is confirmed, as `mb build` marks it.
 */
export function actionDeletes(
  connections: Connections,
  action: Pick<CatalogAction, "target" | "does" | "uses">,
): boolean {
  if (action.does === "delete") return true;
  const { target } = action;
  // An app's operation does not say, and is always asked about first.
  if ("records" in target || "app" in target) return false;
  const uses =
    action.uses ??
    ("operation" in target ? [`${target.connection}.${target.operation}`] : []);
  return uses.some((name) => {
    const [connection = "", operation = ""] = name.split(".");
    return (
      connectionOperation(connections, { connection, operation })?.method ===
      "DELETE"
    );
  });
}

/**
 * The confirmation of one delete: it changes with the action, what it calls, the
 * row and every value, so it confirms those and nothing else.
 */
export function confirmation(
  action: string,
  digest: string,
  entityKey: string | null,
  fields: Readonly<Record<string, unknown>>,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "confirm",
        action,
        digest,
        entityKey,
        Object.keys(fields)
          .sort()
          .map((name) => [name, fields[name]]),
      ]),
    )
    .digest("hex");
}

const REASONS = [
  "grant_expired",
  "access_changed",
  "connection_changed",
  "destination_refused",
  "destination_unavailable",
  "request_refused",
  "response_too_large",
  "sender_failed",
  "answer_refused",
  "token_refused",
  "token_changes",
  "handler_failed",
  "paused",
  "wait_over",
] as const;
type Reason = (typeof REASONS)[number];

/**
 * What to do about each way a send can end without being done, where nothing the
 * record says makes it untrue (`sendAdvice`).
 */
const ADVICE: Record<Reason, string> = {
  grant_expired: "Nothing was sent: it waited too long for the sender.",
  access_changed:
    "Nothing was sent: the access, the sign-in or the row changed first. Press again if it is still wanted.",
  connection_changed: "Nothing was sent: the connection changed first.",
  destination_refused: "The service refused it.",
  destination_unavailable:
    "The service was not reached, or its answer was lost. Nothing was changed.",
  request_refused: "The request did not pass the checks before sending.",
  response_too_large: "The service's answer was too large to read.",
  // It may have gone through, and no call says where.
  sender_failed: againWords([]),
  answer_refused: "The service's answer was not the declared result.",
  token_refused: "The service refused the connection's sign-in.",
  token_changes:
    "The service gives a new refresh token at each use, which a connection cannot keep yet.",
  handler_failed: "The action's code failed. Nothing was changed.",
  paused: "Nothing was sent: an app or a connection it uses was paused first.",
  wait_over: "It was not ready in the time the action gives it.",
};

/** A handler's send that waited: what the database keeps of that, for its words. */
type Waited = {
  /** How often its handler has asked to be run again. */
  waits: number;
  wakes_at: Date | null;
  /** A run that waited, or asked to, may have changed something. */
  wrote: boolean;
  /** The app or connection whose pause ended it. */
  paused_name: string | null;
  /** The send it goes on from, whose calls stand with its own. */
  continues: string | null;
};

/**
 * Why a send that waited, or goes on from another, came to no end of its own. What it did stands beside it, so
 * this never says that nothing was sent.
 */
function whyStopped(
  reason: Reason | null,
  { waits = 0, paused_name: paused = null, continues = null }: Partial<Waited>,
  { connections = [], unnamed = false }: Did,
): string | undefined {
  if (waits === 0 && continues === null)
    return reason === "wait_over" ? ADVICE.wait_over : undefined;
  const why = () => {
    switch (reason) {
      case "wait_over":
        return ADVICE.wait_over;
      case "grant_expired":
        return "It waited too long for the sender.";
      case "connection_changed":
        return "The action changed while it waited.";
      // True also where only the row changed, and for whoever else reads the send.
      case "access_changed":
        return "It is no longer allowed: the access, the sign-in or the row changed.";
      case "paused":
        return paused === null || unnamed
          ? "An app or a connection it uses was paused."
          : `${serviceName(connections, paused)} was paused.`;
      default:
        return undefined;
    }
  };
  const said = why();
  // What it was to go on from was given to it, and is gone with it.
  return said === undefined || continues === null
    ? said
    : `${said} It cannot be continued any more.`;
}

export const sendRun = z.object({
  /** `waiting`: its last word was to be run again later, and no later run told of itself. */
  status: z.enum(["done", "failed", "unknown", "waiting"]),
  cause: z.string().nullable(),
  /** The handler's own sentence for the person. */
  message: z.string().nullable(),
  /** Where the handler's code stopped, for whoever wrote it. */
  error: z.string().nullable(),
  calls: z.array(
    z.object({
      operation: z.string(),
      status: z.number().int().nullable(),
      ms: z.number().int(),
      /** Not a read, by the connection's declaration. A run kept before this has none. */
      write: z.boolean().optional(),
      /** False where the call never left. A run kept before this has none. */
      started: z.boolean().optional(),
      /** Refused with a status the handler named when it made the call. */
      expected: z.boolean().optional(),
      /** The answer is a 2xx that holds a refusal. */
      refused: z.boolean().optional(),
      /** The answer is a 2xx that could not be read for a refusal. */
      unclear: z.boolean().optional(),
      /** The connection's `label`, where it has one; added as the status is told. */
      service: z.string().optional(),
    }),
  ),
});

const maskedColumns = z.array(
  z.object({
    result: z.string(),
    column: z.string(),
    tag: z.string(),
    mask: z.string(),
  }),
);

/** The calls as the sender wrote them down. One without its flags is not read. */
const recordedCalls = z.object({
  calls: z.array(
    z.object({
      /** As connection.operation. */
      operation: z.string().optional(),
      status: z.number().int().nullable(),
      write: z.boolean(),
      /** False only where the sender knows that the call never left. */
      started: z.boolean(),
      expected: z.boolean().default(false),
      /** A 2xx by itself says nothing where one of these two is set. */
      refused: z.boolean().default(false),
      unclear: z.boolean().default(false),
    }),
  ),
});
type Call = z.infer<typeof recordedCalls>["calls"][number];

const resultType = z.enum(["text", "number", "bool", "date", "url"]);
/** What the action's file says a result is, in its order, so a reader can write it out. */
const resultShape = z.array(
  z.discriminatedUnion("type", [
    z.object({ name: z.string(), type: resultType }),
    z.object({
      name: z.string(),
      type: z.literal("table"),
      columns: z.array(z.object({ name: z.string(), type: z.string() })),
    }),
  ]),
);
export type ResultShape = z.infer<typeof resultShape>;

const EFFECTS = ["none", "part", "all", "unknown"] as const;
type Effect = (typeof EFFECTS)[number];
/** What decides a send's effect, beside its status and reason. */
type Did = {
  /** One operation, where false is a handler. */
  single: boolean;
  /** The action only reads, and the sender lets it make no other call. */
  reads: boolean;
  /** The run's record as stored. Undefined where none is left. */
  run: unknown;
  /** For the services' names in the advice. */
  connections?: Connections | undefined;
  /** The one connection of an action that is one operation. */
  connection?: string | undefined;
  /** The advice names no service: for someone who may no longer run the action. */
  unnamed?: boolean;
};

/**
 * What an action's own words say of how its send is judged. A send whose action is
 * gone or changed since is judged as a handler's that writes, which claims the least.
 */
export const sendDid = (
  action: Pick<CatalogAction, "target" | "does"> | undefined,
  run: unknown,
  connections?: Connections,
): Did => {
  const target = action?.target;
  const single = target !== undefined && "operation" in target;
  return {
    single,
    connection: single
      ? "app" in target
        ? target.app
        : target.connection
      : undefined,
    reads: action?.does === "read",
    run,
    connections,
  };
};

/** Without a record these prove nothing: an earlier version gave each after a write too. */
const MAY_HAVE_WRITTEN: readonly (Reason | null)[] = [
  "destination_refused",
  "destination_unavailable",
  "request_refused",
  "response_too_large",
];

const answered = (call: Call) =>
  call.status !== null && call.status >= 200 && call.status < 300;
const took = (call: Call) => answered(call) && !call.refused && !call.unclear;
/** A status that says nothing was done. A 408 is none: it may be done and answered late. */
const refusal = (call: Call) =>
  call.status !== null &&
  call.status >= 400 &&
  call.status < 500 &&
  call.status !== 408;
const wasRefused = (call: Call) =>
  refusal(call) || (answered(call) && call.refused);

/**
 * What a send did at the service. Where a write may have gone through it is never
 * `none`: a wrong "nothing was done" makes a person do it a second time. So `none`
 * asks for the proof that gives back what the send held of a total, and a send that is
 * done or whose status is unknown gives nothing back.
 */
export function sendEffect(
  status: SendAnswer["status"],
  reason: Reason | null,
  { single, reads, run }: Did,
): Effect | null {
  if (UNDER_WAY.includes(status)) return null;
  if (status === "done" && single) return "all";
  const record = recordedCalls.safeParse(run);
  if (!record.success) {
    if (status === "done") return null;
    return status === "failed" && (reads || !MAY_HAVE_WRITTEN.includes(reason))
      ? "none"
      : "unknown";
  }
  const { calls } = record.data;
  const writes = calls.filter((call) => call.write && call.started);
  // A refusal the handler named is no part left undone, once it ended well.
  if (
    status === "done" &&
    writes.every((call) => took(call) || (call.expected && refusal(call)))
  )
    return "all";
  if (writes.some(took)) return "part";
  // A handler wrote its request, so a refusal inside a 2xx may stand beside a change
  // that was made. The one operation of an action has the body the core built.
  const nothing = (call: Call) =>
    !call.started ||
    refusal(call) ||
    (answered(call) && (!call.write || (single && call.refused)));
  return status === "failed" && (reads || calls.every(nothing))
    ? "none"
    : "unknown";
}

/**
 * Whether the record says that a command on a developer's machine made the call, for
 * an app that runs there. Only that command writes `local`: the sender refuses every
 * address that is not public, and a deployed stack has no such app.
 */
const localRun = z.object({
  calls: z.array(z.object({ local: z.literal(true) })).min(1),
});

/** The writes of a run's record, by the connection that each went to. */
function writesByConnection(run: unknown) {
  const record = recordedCalls.safeParse(run);
  const found = new Map<string, Call[]>();
  for (const call of record.success ? record.data.calls : []) {
    // A refusal that the handler named is one it reckoned with.
    if (!call.write || (call.expected && refusal(call))) continue;
    if (call.operation === undefined) continue;
    const [connection = ""] = call.operation.split(".");
    found.set(connection, [...(found.get(connection) ?? []), call]);
  }
  return found;
}

/** Which services to look at, after a part was done or where nobody can tell. */
function checkAdvice(
  effect: "part" | "unknown",
  run: unknown,
  connections: Connections,
  only: string | undefined,
): string {
  const writes = [...writesByConnection(run)];
  const named = (where: (calls: Call[]) => boolean) =>
    writes
      .filter(([, calls]) => where(calls))
      .map(([name]) => serviceName(connections, name));
  if (effect === "unknown") {
    const open = named((calls) =>
      calls.some((call) => call.started && !refusal(call)),
    );
    // One operation that left no record still went to one service.
    return againWords(
      open.length === 0 && only !== undefined
        ? [serviceName(connections, only)]
        : open,
    );
  }
  const has = (calls: Call[]) => calls.every(took);
  const lacks = (calls: Call[]) =>
    calls.every((call) => !call.started || refusal(call));
  return partWords(
    named(has),
    named(lacks),
    named((calls) => !has(calls) && !lacks(calls)),
  );
}

/** What to do about a send that was not done, in a sentence its effect bears out. */
function sendAdvice(
  reason: Reason | null,
  effect: Effect | null,
  run: unknown,
  connections: Connections,
  only: string | undefined,
  unnamed: boolean,
  stopped: string | undefined,
): string | null {
  if (stopped !== undefined)
    return [
      stopped,
      ...(effect === "part" || effect === "unknown"
        ? [sendAdvice(null, effect, run, connections, only, unnamed, undefined)]
        : reason === "access_changed"
          ? ["Press again if it is still wanted."]
          : []),
    ].join(" ");
  if (effect === "part" || effect === "unknown")
    return unnamed
      ? checkAdvice(effect, undefined, [], undefined)
      : checkAdvice(effect, run, connections, only);
  if (reason === null) return null;
  const record = recordedCalls.safeParse(run);
  const calls = record.success ? record.data.calls : undefined;
  const early = "It stopped before anything was changed.";
  switch (reason) {
    case "destination_refused":
      if (calls === undefined) return "It was refused. Nothing was changed.";
      // An address the sender refused, or a handler that stopped by itself.
      return calls.some(wasRefused) ? ADVICE.destination_refused : early;
    case "destination_unavailable":
      // The time ran out between two calls, or before the first.
      return calls !== undefined && calls.at(-1)?.status !== null
        ? early
        : ADVICE.destination_unavailable;
    default:
      return ADVICE[reason];
  }
}

export const sendAnswer = z.object({
  send_id: z.string(),
  /**
   * `unknown`: it may have gone through, so it is not to be done again blindly.
   * `waiting`: its handler looks again at `wakes_at`, and it goes on by itself.
   */
  status: z.enum([
    "pending",
    "sending",
    "waiting",
    "done",
    "failed",
    "unknown",
  ]),
  /** When its handler is run again. Beside `waiting` alone. */
  wakes_at: z.string().optional(),
  /** How often its handler has asked to be run again, once it has. */
  waits: z.number().int().min(1).optional(),
  /**
   * What it did at the service: `none` nothing, `part` some of it, `all` all of it,
   * `unknown` nobody can tell. Null before it ended, and for a handler's done run
   * from before the effect was kept.
   */
  effect: z.enum(EFFECTS).nullable(),
  reason: z.enum(REASONS).nullable(),
  advice: z.string().nullable(),
  requested_at: z.string(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  ...sendSteps,
  ...sendChain,
  /**
   * Delivered on a developer's own machine to an app that runs there, and not by the
   * sender. Its record is kept for 24 hours; after that nothing says so.
   */
  local: z.literal(true).optional(),
  /** What it gave back, by name, for 24 hours and only to whoever asked. */
  result: z.record(z.string(), z.json()).optional(),
  /** The result's columns a policy tag masks for this reader. */
  masked: maskedColumns.optional(),
  /** What `result` holds, by the action's file. Beside `result` alone. */
  result_shape: resultShape.optional(),
  /**
   * What became of what a done send gave back: `shown` in `result`, `expired`
   * after its 24 hours, `theirs` where only whoever asked may read it, and
   * `withheld` where the caller asked for it and may not be told now. Absent
   * where the action gives nothing back or the send did not do all of it.
   */
  answer: z.enum(["shown", "expired", "theirs", "withheld"]).optional(),
  /** What the action does, by its file. Beside `answer` alone. */
  does: z.enum(["create", "read", "update", "delete"]).optional(),
  /** How a handler's run went, for 24 hours and only to whoever asked. */
  run: sendRun
    .extend({
      /**
       * What the handler said it gave back, where its calls do not bear out that all
       * was done. It is never in `result` then, so nobody reads it as what happened.
       */
      result: z.record(z.string(), z.json()).optional(),
      /** The columns of that result a policy tag masks for this reader. */
      masked: maskedColumns.optional(),
    })
    .optional(),
});
export type SendAnswer = z.infer<typeof sendAnswer>;

/**
 * The status with what the send kept for whoever asked. Where a handler ended with
 * `done` and the send failed, or did only a part, or nobody can tell, the api's words
 * stand alone: what the handler said moves beside its calls.
 */
export function withKept(
  answer: SendAnswer,
  kept: Pick<SendAnswer, "masked" | "result_shape"> & {
    result?: Record<string, unknown>;
    run?: z.infer<typeof sendRun>;
  },
) {
  const borneOut = answer.status === "done" && answer.effect === "all";
  if (borneOut || kept.result === undefined) return { ...answer, ...kept };
  // Its shape stays behind: what the handler said is no result.
  const { result, masked, run } = kept;
  return {
    ...answer,
    ...(run && { run: { ...run, result, ...(masked && { masked }) } }),
  };
}

export function sendStatus(
  row: {
    id: string;
    status: string;
    reason: string | null;
    /** What was kept once it ended (action-effects.ts). Null until then. */
    effect?: string | null;
    requested_at: Date;
    started_at: Date | null;
    finished_at: Date | null;
  } & Partial<Waited>,
  did: Did,
): SendAnswer {
  const reason = z.enum(REASONS).nullable().parse(row.reason);
  const status = sendAnswer.shape.status.parse(
    row.status === "failed" &&
      (reason === "sender_failed" || row.wrote === true)
      ? "unknown"
      : row.status,
  );
  // A sender that was lost after a wake left the record of the runs before. Its own
  // calls are in none, so no service is said to have it or not.
  const lost =
    reason === "sender_failed" &&
    z.object({ status: z.literal("waiting") }).safeParse(did.run).success;
  const effect =
    z.enum(EFFECTS).nullish().parse(row.effect) ??
    sendEffect(status, reason, did);
  return sendAnswer.parse({
    send_id: row.id,
    status,
    effect,
    reason,
    advice: sendAdvice(
      reason,
      effect,
      lost ? undefined : did.run,
      did.connections ?? [],
      did.connection,
      did.unnamed === true,
      whyStopped(reason, row, did),
    ),
    ...(status === "waiting" &&
      row.wakes_at && { wakes_at: row.wakes_at.toISOString() }),
    ...(row.waits !== undefined && row.waits > 0 && { waits: row.waits }),
    requested_at: row.requested_at.toISOString(),
    started_at: row.started_at?.toISOString() ?? null,
    finished_at: row.finished_at?.toISOString() ?? null,
    ...(localRun.safeParse(did.run).success && { local: true }),
  });
}

/** The press holds its part of a total and nothing was sent for it yet. */
export const pressHeld = () =>
  new ServiceError(
    409,
    "actions.press_reused",
    "This press is still held with another amount or unit.",
    undefined,
    {
      field: "press_id",
      rule: "a press_id names one send, with one amount in one unit",
      suggestion:
        "Wait for the first press to be answered, at most five minutes, or use a new press_id.",
    },
  );

export const pressReused = () =>
  new ServiceError(
    409,
    "actions.press_reused",
    "This press already sent other values.",
    undefined,
    {
      field: "press_id",
      rule: "a press_id names one send",
      suggestion:
        "Read what the first press did before sending again, then use a new press_id.",
    },
  );
