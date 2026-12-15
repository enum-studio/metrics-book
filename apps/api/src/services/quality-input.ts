import { z } from "zod";
import { validPagePath } from "../access/page-catalog.js";

/*
 * The quality score's names, bands and inputs, with no database or service
 * behind them (docs/specs/2026-11-30-quality-score.md).
 */

export const QUALITY_KINDS = [
  "metric",
  "model",
  "dataset",
  "source",
  "page",
] as const;
export type QualityKind = (typeof QUALITY_KINDS)[number];
export const QUALITY_WHO = ["git", "app", "measured"] as const;

export type Band = "good" | "fair" | "poor";
/** Good at 80 or more, fair from 50 to 79, poor below 50. */
export function band(score: number): Band;
export function band(score: number | null): Band | null;
export function band(score: number | null): Band | null {
  if (score === null) return null;
  return score >= 80 ? "good" : score >= 50 ? "fair" : "poor";
}

export const qualityResourceKey = z.string().min(1).max(300);
/**
 * A key as quality_score_resource_key_check allows it for its kind: a page's
 * is its path, every other resource's is one path segment.
 */
export const validQualityKey = ({
  kind,
  key,
}: {
  kind: QualityKind;
  key: string;
}) =>
  key.isWellFormed() &&
  (kind === "page" ? validPagePath(key) : !/[\s\p{Cc}/]/u.test(key));

/** Where a gap list continues: after this gain, kind and key. */
export type GapCursor = { gain: string; kind: QualityKind; key: string };
export const encodeCursor = (cursor: GapCursor) =>
  Buffer.from(JSON.stringify([cursor.gain, cursor.kind, cursor.key])).toString(
    "base64url",
  );
const cursorShape = z
  .tuple([
    z.string().regex(/^\d{1,4}(\.\d{1,40})?$/u),
    z.enum(QUALITY_KINDS),
    qualityResourceKey,
  ])
  .transform(([gain, kind, key]) => ({ gain, kind, key }))
  .refine(validQualityKey);
export function decodeCursor(text: string): GapCursor | null {
  try {
    const parsed = cursorShape.safeParse(
      JSON.parse(Buffer.from(text, "base64url").toString("utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
