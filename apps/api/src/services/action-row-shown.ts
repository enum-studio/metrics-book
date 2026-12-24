import { createHmac, hkdfSync } from "node:crypto";
import { z } from "zod";

/**
 * The columns of the row that an action gives its handler (`from_row`), as the api read
 * them for this person: what they are shown before they press, and what then leaves.
 */
export const shownRow = z.object({
  /** When the api read the row. */
  read_at: z.string(),
  /** Send it back as `row_digest` to say that these values may leave. */
  digest: z.string(),
  columns: z.array(
    z.object({
      /** As the action's file names it: model.dimension. */
      name: z.string(),
      /** The dimension's name for people, where the catalog has one. */
      label: z.string().optional(),
      /**
       * A number is its exact decimal text, as in every governed read, a date its day.
       * Null where the row holds nothing. A masked value is never here.
       */
      value: z.union([z.string(), z.boolean()]).nullable(),
      /** What the semantic layer says the value is, where it does. */
      type: z.string().nullable(),
    }),
  ),
});
export type ShownRow = z.infer<typeof shownRow>;
export type ShownColumn = ShownRow["columns"][number];

/** The most of a row that one send may carry, below what the database holds it to. */
const MAX_ROW_BYTES = 30_000;

/** What the handler is given, by column. */
export const rowValues = ({ columns }: Pick<ShownRow, "columns">) =>
  JSON.stringify(
    Object.fromEntries(columns.map(({ name, value }) => [name, value])),
  );

export const rowTooLarge = (row: Pick<ShownRow, "columns">): boolean =>
  Buffer.byteLength(rowValues(row)) > MAX_ROW_BYTES;

/** The HMAC key of a row's digest: HKDF-SHA256 over AUTH_SECRET, a key of its own. */
export function rowDigestKey(authSecret: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(authSecret, "utf8"),
      Buffer.alloc(0),
      "metrics-book row digest",
      32,
    ),
  );
}

/**
 * Names these values of this row for this action. It changes with any of them and with
 * the handler, so it confirms what was shown and nothing else. It lands in shells and
 * transcripts, where a short value could be guessed from a plain hash, so it is keyed
 * with the server's secret.
 */
export const rowDigest = (
  secret: Buffer,
  action: string,
  binding: string,
  entityKey: string,
  columns: readonly ShownColumn[],
): string =>
  createHmac("sha256", secret)
    .update(
      JSON.stringify([
        "row",
        action,
        binding,
        entityKey,
        columns.map(({ name, value }) => [name, value]),
      ]),
    )
    .digest("hex");
