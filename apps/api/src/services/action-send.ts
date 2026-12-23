import { createHash } from "node:crypto";
import { z } from "zod";
import type { CatalogAction, PageCatalog } from "../access/page-catalog.js";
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
 * What a queued send of an action on a connection is bound to, as the sender
 * checks it: its operation, or its handler on the first of its connections.
 * Undefined for an action on a record, and for one the build left incomplete.
 */
export function actionBinding(
  connections: Connections,
  action: Pick<CatalogAction, "target" | "handler_digest">,
): { connection: string; operation: string; digest: string } | undefined {
  const { target } = action;
  if ("records" in target) return undefined;
  if ("operation" in target) {
    const digest = connectionOperationDigest(connections, target);
    return digest === undefined ? undefined : { ...target, digest };
  }
  const connection =
    "connection" in target ? target.connection : target.connections[0];
  if (connection === undefined || action.handler_digest === undefined)
    return undefined;
  return {
    connection,
    operation: target.handler,
    digest: action.handler_digest,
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
  if ("records" in target) return false;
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
] as const;
type Reason = (typeof REASONS)[number];

/** What to do about each way a send can end without being done. */
const ADVICE: Record<Reason, string> = {
  grant_expired: "Nothing was sent: it waited too long for the sender.",
  access_changed:
    "Nothing was sent: it was no longer allowed when it was about to be sent.",
  connection_changed: "Nothing was sent: the connection changed first.",
  destination_refused: "The service refused it.",
  destination_unavailable: "The service could not be reached.",
  request_refused: "The request did not pass the checks before sending.",
  response_too_large: "The service's answer was too large to read.",
  sender_failed:
    "It may have gone through. Check the service before doing it again.",
  answer_refused: "The service's answer was not the declared result.",
  token_refused: "The service refused the connection's sign-in.",
  token_changes:
    "The service gives a new refresh token at each use, which a connection cannot keep yet.",
  handler_failed: "The action's code failed before it made a call that writes.",
};

export const sendRun = z.object({
  status: z.enum(["done", "failed", "unknown"]),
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
    }),
  ),
});

export const sendAnswer = z.object({
  send_id: z.string(),
  /** `unknown`: it may have gone through, so it is not to be done again blindly. */
  status: z.enum(["pending", "sending", "done", "failed", "unknown"]),
  reason: z.enum(REASONS).nullable(),
  advice: z.string().nullable(),
  requested_at: z.string(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  /** What it gave back, by name, for 24 hours and only to whoever asked. */
  result: z.record(z.string(), z.json()).optional(),
  /** The result's columns a policy tag masks for this reader. */
  masked: z
    .array(
      z.object({
        result: z.string(),
        column: z.string(),
        tag: z.string(),
        mask: z.string(),
      }),
    )
    .optional(),
  /** How a handler's run went, for 24 hours and only to whoever asked. */
  run: sendRun.optional(),
});
export type SendAnswer = z.infer<typeof sendAnswer>;

export function sendStatus(row: {
  id: string;
  status: string;
  reason: string | null;
  requested_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}): SendAnswer {
  const reason = z.enum(REASONS).nullable().parse(row.reason);
  return sendAnswer.parse({
    send_id: row.id,
    status:
      row.status === "failed" && reason === "sender_failed"
        ? "unknown"
        : row.status,
    reason,
    advice: reason === null ? null : ADVICE[reason],
    requested_at: row.requested_at.toISOString(),
    started_at: row.started_at?.toISOString() ?? null,
    finished_at: row.finished_at?.toISOString() ?? null,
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
