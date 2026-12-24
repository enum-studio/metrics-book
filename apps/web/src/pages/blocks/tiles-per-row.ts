import type { CSSProperties } from "react";

/**
 * What a row of tiles says of itself where its layout or its section names how
 * many stand in one row (docs/specs/2026-12-18-page-layouts.md, L2); read by
 * tiles-per-row.css. At the core's 4 it says nothing, so the dashboard's and
 * the kit's own rules draw it.
 *
 * A row too narrow for `per_row` tiles of 10rem holds half as many (`narrow`).
 * The first tile leads with a whole row where the last row would hold one tile
 * alone, and a north-star tile is two tiles wide only where the rows still
 * come out even.
 */
export function perRowProps(perRow: number, tiles: number) {
  if (perRow === 4) return {};
  const half = Math.ceil(perRow / 2);
  const where = (holds: (row: number) => boolean) =>
    [holds(perRow) && "wide", holds(half) && "narrow"]
      .filter(Boolean)
      .join(" ") || undefined;
  return {
    "data-per-row": perRow,
    "data-lead": where((row) => tiles % row === 1),
    "data-hero-double": where(
      (row) => (tiles + 1) % row === 0 && tiles % row !== 1,
    ),
    style: { "--per-row": perRow, "--half-row": half } as CSSProperties,
  };
}
