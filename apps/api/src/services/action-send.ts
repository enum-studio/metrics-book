import { createHash } from "node:crypto";
import { z } from "zod";
import type { PageCatalog } from "../access/page-catalog.js";

export function connectionOperation(
  connections: PageCatalog["connections"],
  target: { connection: string; operation: string },
) {
  return connections
    .find((entry) => entry.name === target.connection)
    ?.allow.find((entry) => entry.operation === target.operation);
}
export function connectionOperationDigest(
  connections: PageCatalog["connections"],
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
export const sendAnswer = z.object({
  send_id: z.string(),
  status: z.enum(["pending", "sending", "done", "failed"]),
  reason: z
    .enum([
      "grant_expired",
      "access_changed",
      "connection_changed",
      "destination_refused",
      "destination_unavailable",
      "request_refused",
      "response_too_large",
      "sender_failed",
    ])
    .nullable(),
  requested_at: z.string(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
});
export function sendStatus(row: {
  id: string;
  status: string;
  reason: string | null;
  requested_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}) {
  return sendAnswer.parse({
    send_id: row.id,
    status: row.status,
    reason: row.reason,
    requested_at: row.requested_at.toISOString(),
    started_at: row.started_at?.toISOString() ?? null,
    finished_at: row.finished_at?.toISOString() ?? null,
  });
}
