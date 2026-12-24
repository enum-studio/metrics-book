import { createHmac, hkdfSync } from "node:crypto";
import { z } from "zod";

/** What a row is called for a person: the column that names its rows, as they see it. */
const shownName = z.object({
  /** The column, as model.dimension. */
  dimension: z.string(),
  /** Null where the row has no name, and where it is hidden from them. */
  text: z.string().nullable(),
  /** The name is masked for them. */
  hidden: z.boolean(),
  /**
   * What the semantic model calls the key's own column, to say what the key is, such as
   * "SKU". The column's label and never a value. Beside a name, where the column has one.
   */
  key_label: z.string().optional(),
  /**
   * No row has this key in our data yet, so nothing is known of its name: `text` is
   * null and `hidden` false. Absent for a row that is there. It is never said where
   * the row could be there and not be theirs to see.
   */
  not_in_data: z.literal(true).optional(),
});
export type ShownName = z.infer<typeof shownName>;

/**
 * The row of an action, as the api read it for this person: what it is called, and the
 * columns the action gives its handler (`from_row`). It is what they are shown before
 * they press, and the columns are what then leaves.
 */
export const shownRow = z.object({
  /** When the api read the row. */
  read_at: z.string(),
  /**
   * Send it back as `row_digest` to say that it is this row, by this name, and that
   * these values may leave.
   */
  digest: z.string(),
  /** Absent where nothing names these rows. It is shown and never sent. */
  name: shownName.optional(),
  /** Empty for an action without `from_row`. */
  columns: z.array(
    z.object({
      /** As the action's file names it: model.dimension. */
      name: z.string(),
      /** The dimension's name for people, where the catalog has one. */
      label: z.string().optional(),
      /**
       * The number format the semantic layer declares for it, to write the value as
       * the tables do. What leaves is `value`, whatever a format would round away.
       */
      format: z.string().optional(),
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
 * Names this row by its name, and these values of it, for this action. It changes with
 * any of them and with the handler, so it confirms what was shown and nothing else. It lands in shells and
 * transcripts, where a short value could be guessed from a plain hash, so it is keyed
 * with the server's secret.
 */
export const rowDigest = (
  secret: Buffer,
  action: string,
  binding: string,
  entityKey: string,
  columns: readonly ShownColumn[],
  name?: ShownName,
): string =>
  createHmac("sha256", secret)
    .update(
      JSON.stringify([
        "row",
        action,
        binding,
        entityKey,
        columns.map(({ name, value }) => [name, value]),
        ...(name === undefined
          ? []
          : [
              [
                name.dimension,
                name.text,
                name.hidden,
                // A row that has none of it keeps the digest it had.
                ...(name.not_in_data === true ? ["not_in_data"] : []),
              ],
            ]),
      ]),
    )
    .digest("hex");

const MAX_SAID = 200;
/** The row in a sentence: its name first, then its key, or the key alone. */
export function rowWords(key: string, name: ShownName | undefined): string {
  if (name?.not_in_data === true) return `${key} (not in our data yet)`;
  if (name?.text == null) return key;
  const letters = Array.from(name.text);
  const said =
    letters.length > MAX_SAID
      ? `${letters.slice(0, MAX_SAID).join("")}…`
      : name.text;
  return `"${said}" (${key})`;
}
