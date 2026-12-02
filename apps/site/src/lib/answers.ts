// The answer grids in the trust section: 220 dots, 22 across, one per answer
// in dbt Labs' study. The study publishes totals, not which answer was which,
// so the dots show the share only. The answers that were not right are spread
// evenly among the right ones, the same way on every build.

export const COLUMNS = 22;
export const ROWS = 10;
export const ANSWERS = COLUMNS * ROWS;
const PITCH = 15;
const RADIUS = 5.6;

export type Mark = "right" | "wrong" | "blank";
export interface Dot {
  x: number;
  y: number;
  r: number;
  mark: Mark;
}

/** Picks `count` cells far from each other, from a fixed seed. */
function spread(count: number, seed: number): Set<number> {
  let state = seed;
  const random = () =>
    (state = (state * 1664525 + 1013904223) >>> 0) / 4294967296;
  const picked: number[] = [];
  while (picked.length < count) {
    let best = -1;
    let bestGap = -1;
    for (let tries = 0; tries < 14; tries++) {
      const at = Math.floor(random() * ANSWERS);
      if (picked.includes(at)) continue;
      const x = at % COLUMNS;
      const y = Math.floor(at / COLUMNS);
      let gap = Infinity;
      for (const other of picked)
        gap = Math.min(
          gap,
          Math.hypot(x - (other % COLUMNS), y - Math.floor(other / COLUMNS)),
        );
      if (gap > bestGap) {
        bestGap = gap;
        best = at;
      }
    }
    if (best >= 0) picked.push(best);
  }
  return new Set(picked);
}

/** The dots for a grid with `wrong` wrong answers and `blank` refusals. */
export function dots(wrong: number, blank: number): Dot[] {
  if (wrong && blank)
    throw new Error("A grid shows wrong answers or refusals, not both.");
  const off = spread(wrong + blank, wrong ? 7 : 19);
  return Array.from({ length: ANSWERS }, (_, i) => ({
    x: (i % COLUMNS) * PITCH + 6,
    y: Math.floor(i / COLUMNS) * PITCH + 6,
    r: RADIUS,
    mark: !off.has(i) ? "right" : wrong ? "wrong" : "blank",
  }));
}

export const VIEWBOX = `0 0 ${String((COLUMNS - 1) * PITCH + 12)} ${String((ROWS - 1) * PITCH + 12)}`;
