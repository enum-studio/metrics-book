import { createHmac, hkdfSync } from "node:crypto";
import type { QueryColumn } from "../semantic/types.js";

/**
 * Column masking: what a caller who may not unmask a policy tag gets instead
 * of the value (docs/specs/2026-11-28-column-policy-tags-and-masking.md,
 * decision 2). Every value is masked here, in the api, before a batch is kept,
 * streamed, paged or stored. The browser never masks.
 */

/** Every mask a tag may set. Anything else is read as `deny`. */
export const MASKS = [
  "sha256",
  "sha256_number",
  "round",
  "null",
  "constant",
  "deny",
  "last4",
  "year",
] as const;
export type Mask = (typeof MASKS)[number];

/** What aggregates may run over a masked column. Anything else is `deny`. */
export const AGGREGATES = ["allowed", "count_only", "deny"] as const;
export type Aggregates = (typeof AGGREGATES)[number];

/** One tag's policy, read fail closed from its `policy_tag` catalog node. */
export type TagPolicy = {
  tag: string;
  description: string | null;
  mask: Mask;
  aggregates: Aggregates;
  /** The step `round` floors to: an integer above 0. */
  roundStep?: bigint;
};

const isMask = (value: unknown): value is Mask =>
  typeof value === "string" && (MASKS as readonly string[]).includes(value);
const isAggregates = (value: unknown): value is Aggregates =>
  typeof value === "string" &&
  (AGGREGATES as readonly string[]).includes(value);

/**
 * Reads a tag's policy from its node attrs. An unknown mask or aggregates
 * value, a `round` without a whole step above 0, or a missing node all read
 * as `deny`, so a policy the api does not understand blocks the field rather
 * than showing it.
 */
export function tagPolicy(
  tag: string,
  description: string | null,
  attrs: unknown,
): TagPolicy {
  const record =
    attrs !== null && typeof attrs === "object"
      ? (attrs as Record<string, unknown>)
      : {};
  const step = record.round_step;
  const roundStep =
    typeof step === "number" && Number.isSafeInteger(step) && step > 0
      ? BigInt(step)
      : typeof step === "string" && /^[1-9]\d{0,30}$/.test(step)
        ? BigInt(step)
        : undefined;
  let mask: Mask = isMask(record.mask) ? record.mask : "deny";
  if (mask === "round" && roundStep === undefined) mask = "deny";
  const aggregates: Aggregates =
    mask === "deny"
      ? "deny"
      : isAggregates(record.aggregates)
        ? record.aggregates
        : "deny";
  return {
    tag,
    description,
    mask,
    aggregates,
    ...(mask === "round" && { roundStep }),
  };
}

/** The aggregate functions each aggregates setting lets run over a masked column. */
export const ALLOWED_AGGREGATES: Record<Aggregates, ReadonlySet<string>> = {
  allowed: new Set(["count", "sum", "avg", "min", "max"]),
  count_only: new Set(["count"]),
  deny: new Set(),
};

/**
 * The suggestion of a refusal no single tag explains: plain columns, and the
 * aggregates every masked tag allows, when there are any.
 */
export function plainColumnsSuggestion(policies: Iterable<TagPolicy>): string {
  let common: string[] | undefined;
  for (const policy of policies) {
    const allowed = ALLOWED_AGGREGATES[policy.aggregates];
    common = (common ?? [...allowed]).filter((fn) => allowed.has(fn));
  }
  return common?.length
    ? `Select masked fields as plain columns, or aggregate them with ${common.join(", ")}.`
    : "Select masked fields as plain columns.";
}

/** Masks that grouping cannot see through: equal masked values mean equal real values. */
export const GROUPABLE_MASKS: ReadonlySet<Mask> = new Set([
  "sha256",
  "sha256_number",
]);

// When one column carries several masked tags, the strictest mask applies.
const STRICTNESS: Record<Mask, number> = {
  deny: 8,
  null: 7,
  constant: 6,
  sha256: 5,
  sha256_number: 4,
  year: 3,
  last4: 2,
  round: 1,
};

/** The policy whose mask applies to a column carrying all of `policies`. */
export function strictest(policies: readonly TagPolicy[]): TagPolicy {
  const [first, ...rest] = policies;
  if (first === undefined) throw new Error("No policy to apply");
  return rest.reduce(
    (best, next) =>
      STRICTNESS[next.mask] > STRICTNESS[best.mask] ? next : best,
    first,
  );
}

/**
 * `sha256_number` stands in with 1 to 999,999,999,999,999: fifteen digits,
 * exact in a double, so equal values keep equal stand-ins wherever a number
 * is read, and two values share one only rarely.
 */
export const SHA256_NUMBER_MAX = 999_999_999_999_999n;

/** The HMAC key of `sha256` and `sha256_number`: HKDF-SHA256 over AUTH_SECRET. */
export function maskingKey(authSecret: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(authSecret, "utf8"),
      Buffer.alloc(0),
      "metrics-book masking",
      32,
    ),
  );
}

type Cell = string | boolean | null;
// Characters as a reader sees them, so `last4` never splits an accent or emoji.
const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });
type SemanticType = QueryColumn["semantic_type"];

const DECIMAL = /^([+-]?)(\d+)(?:\.(\d*))?$/;

/**
 * The string the HMAC reads. It is pinned per type, so equal values hash
 * equally in every query, download and model:
 * - A number is read as a decimal and written without a sign for zero,
 *   leading zeros or trailing fractional zeros: `1`, `1.0` and `01.00` are all
 *   `1`, and `-0.0` is `0`. A number that is not a plain decimal (`NaN`,
 *   `Infinity`) is hashed as anfra wrote it.
 * - Text is hashed as it is, with no type prefix, so the number `1` and the
 *   text `"1"` share a hash: an id stored as text in one mart and as a number
 *   in another still joins. The text `"1.0"` is not the number `1`.
 * - A date is its day, `YYYY-MM-DD`, however anfra wrote the midnight.
 * - A timestamp is its UTC instant, `YYYY-MM-DDTHH:MM:SS[.fraction]Z`, with
 *   no trailing fractional zeros, so `Z` and `+00:00`, or `10:00+02:00` and
 *   `08:00Z`, hash alike. A timestamp without an offset is read as UTC.
 * - A boolean is `true` or `false`.
 */
export function canonicalValue(
  cell: string | boolean,
  type: SemanticType,
): string {
  if (typeof cell === "boolean") return String(cell);
  if (type === "number") {
    const parts = DECIMAL.exec(cell);
    if (!parts) return cell;
    const whole = (parts[2] ?? "").replace(/^0+(?=\d)/, "");
    const fraction = (parts[3] ?? "").replace(/0+$/, "");
    const digits = fraction ? `${whole}.${fraction}` : whole;
    return parts[1] === "-" && /[1-9]/.test(digits) ? `-${digits}` : digits;
  }
  if (type === "date" && /^\d{4}-\d{2}-\d{2}/.test(cell))
    return cell.slice(0, 10);
  if (type === "datetime") return utcInstant(cell) ?? cell;
  return cell;
}

const INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;
const pad = (value: number, width = 2) => String(value).padStart(width, "0");

/**
 * A timestamp as its UTC instant, `YYYY-MM-DDTHH:MM:SS[.fraction]Z`, with no
 * trailing fractional zeros; null for text that is not one. A timestamp
 * without an offset is read as UTC. The fraction is kept as written, so
 * microseconds survive.
 */
export function utcInstant(cell: string): string | null {
  const parts = INSTANT.exec(cell.trim());
  if (!parts) return null;
  const [, year, month, day, hour, minute, second, fraction, zone] = parts;
  let offset = 0;
  if (zone && zone.toUpperCase() !== "Z") {
    const digits = zone.replace(":", "");
    const minutes =
      Number(digits.slice(1, 3)) * 60 + Number(digits.slice(3, 5) || "0");
    offset = (digits.startsWith("-") ? -1 : 1) * minutes;
  }
  const at = new Date(0);
  at.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  at.setUTCHours(
    Number(hour ?? 0),
    Number(minute ?? 0) - offset,
    Number(second ?? 0),
    0,
  );
  if (Number.isNaN(at.getTime())) return null;
  const whole = at.getUTCFullYear();
  if (whole < 0 || whole > 9999) return null;
  const kept = (fraction ?? "").replace(/0+$/, "");
  return `${pad(whole, 4)}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}T${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}:${pad(at.getUTCSeconds())}${kept ? `.${kept}` : ""}Z`;
}

const hmac = (
  key: Buffer | undefined,
  cell: string | boolean,
  type: SemanticType,
) => {
  // A keyed mask without the key derived from AUTH_SECRET refuses; it never falls back.
  if (key === undefined || key.length < 32)
    throw new Error("A keyed mask needs the masking key");
  return createHmac("sha256", key)
    .update(canonicalValue(cell, type), "utf8")
    .digest();
};

/** Floors a plain decimal string to a whole step, keeping its scale; null for anything else. */
export function floorToStep(value: string, step: bigint): string | null {
  const parts = DECIMAL.exec(value);
  if (!parts || step <= 0n) return null;
  const fraction = parts[3] ?? "";
  const scale = 10n ** BigInt(fraction.length);
  const magnitude = BigInt(`${parts[2] ?? "0"}${fraction}`);
  const scaled = parts[1] === "-" ? -magnitude : magnitude;
  const unit = step * scale;
  // BigInt division truncates toward zero; floor rounds toward minus infinity.
  let quotient = scaled / unit;
  if (scaled % unit !== 0n && scaled < 0n) quotient -= 1n;
  const floored = quotient * unit;
  const negative = floored < 0n;
  const digits = (negative ? -floored : floored)
    .toString()
    .padStart(fraction.length + 1, "0");
  const whole = digits.slice(0, digits.length - fraction.length);
  const written =
    parts[3] === undefined
      ? whole
      : `${whole}.${digits.slice(digits.length - fraction.length)}`;
  return negative ? `-${written}` : written;
}

/**
 * The masked value of one cell. Null stays null under every mask. A value a
 * mask cannot read (a `round` over text, a `year` of a number) becomes null,
 * never the value itself. `deny` is never masked: such a field is refused
 * before rows are requested. A keyed mask without its key throws.
 *
 * `yearKey` says the plan checker proved the column is already the year of
 * a `year`-masked value (`extract(year from c)`), so a whole number in the
 * range of years is kept: the mask equals the key.
 */
export function maskCell(
  cell: Cell,
  policy: TagPolicy,
  type: SemanticType,
  key: Buffer | undefined,
  yearKey = false,
): Cell {
  if (cell === null) return null;
  switch (policy.mask) {
    case "sha256":
      return `h_${hmac(key, cell, type).subarray(0, 8).toString("hex")}`;
    case "sha256_number":
      return String(
        (hmac(key, cell, type).readBigUInt64BE(0) % SHA256_NUMBER_MAX) + 1n,
      );
    case "round":
      return typeof cell === "string" &&
        type === "number" &&
        policy.roundStep !== undefined
        ? floorToStep(cell, policy.roundStep)
        : null;
    case "null":
      return null;
    case "constant":
      return "(masked)";
    case "last4": {
      const characters = Array.from(
        graphemes.segment(String(cell)),
        (part) => part.segment,
      );
      // A value of four characters or fewer would be shown whole.
      return characters.length > 4 ? `…${characters.slice(-4).join("")}` : "…";
    }
    case "year": {
      if (typeof cell !== "string") return null;
      if (type === "number")
        return yearKey && /^\d{1,4}(?:\.0*)?$/.test(cell)
          ? String(Number.parseInt(cell, 10))
          : null;
      if (type !== "date" && type !== "datetime" && !yearKey) return null;
      // A timestamp's year is its UTC year, as anfra's year grain takes it.
      const day = type === "date" ? cell : utcInstant(cell);
      const year =
        day === null ? undefined : /^(\d{4})-\d{2}-\d{2}/.exec(day)?.[1];
      return year === undefined ? null : String(Number(year));
    }
    case "deny":
      throw new Error("A denied field is refused, never masked");
  }
}

/** The type a masked column declares: numeric, integer or text. */
export function maskedQueryColumn(
  column: QueryColumn,
  mask: Mask,
): QueryColumn {
  const rest = { ...column };
  // Neither grain fits a masked value, and the mask hides which date it was.
  delete rest.date_grain;
  delete rest.transform;
  if (mask === "round") return rest;
  if (mask === "sha256_number" || mask === "year")
    return {
      ...rest,
      semantic_type: "number",
      arrow_type: { type: "int", bit_width: 64, label: "int64" },
    };
  return {
    ...rest,
    semantic_type: "text",
    arrow_type: { type: "utf8", label: "string" },
  };
}
