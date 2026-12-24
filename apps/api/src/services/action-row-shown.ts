import { createHash } from "node:crypto";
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

/**
 * Names these values of this row for this action. It changes with any of them and with
 * the handler, so it confirms what was shown and nothing else. It is given only to who
 * reads the values too, and is in no log: a short value could be guessed from it.
 */
export const rowDigest = (
  action: string,
  binding: string,
  entityKey: string,
  columns: readonly ShownColumn[],
): string =>
  createHash("sha256")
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
