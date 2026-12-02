// The outside sources the cost page cites, numbered in the order it first
// cites them. Each is one of metricsbook.io's own sources
// (apps/site/src/lib/sources.ts), so a source reads the same in both places:
// who published it, the date, the sample and the caveat, and the link.
import { SOURCES, type SourceKey } from "../../../site/src/lib/sources";

export const COST_SOURCES = [
  "motherduck",
  "google",
  "snowflake",
] as const satisfies readonly SourceKey[];

export type CostSourceKey = (typeof COST_SOURCES)[number];

/** The note number a source has on the cost page. */
export function costNoteNumber(key: CostSourceKey): number {
  return COST_SOURCES.indexOf(key) + 1;
}

/** The cost page's sources, numbered. */
export function costSources() {
  return COST_SOURCES.map((key) => {
    const source = SOURCES.find((s) => s.key === key);
    if (!source) throw new Error(`No source ${key}.`);
    const number = costNoteNumber(key);
    return { ...source, number, id: `source-${String(number)}` };
  });
}
