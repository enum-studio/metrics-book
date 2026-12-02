// The geometry of the cost section's chart: a month's bill, day by day. A
// server is a flat price from day one; a warehouse's bill grows with every
// day of questions. The page renders it on the server, and the browser
// redraws it from the same functions when the reader changes the case.

export interface Line {
  name: string;
  monthly_usd: number;
  /** A server: one price for the month, whatever it is asked. */
  flat: boolean;
}

export interface Scenario {
  id: string;
  label: string;
  lines: Line[];
}

export const DAYS = 30;

export const SIZE = {
  width: 900,
  height: 340,
  left: 60,
  right: 150,
  top: 16,
  bottom: 32,
};

/** The top of the axis: four round steps that reach `value`, so every tick is a round number. */
export function niceMax(value: number): number {
  const quarter = value / 4;
  const power = 10 ** Math.floor(Math.log10(quarter));
  const step =
    [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((s) => s * power >= quarter) ?? 10;
  return 4 * step * power;
}

/** The bill on `day`: a server's whole price, or the warehouse's share so far. */
export function billOn(line: Line, day: number): number {
  return line.flat ? line.monthly_usd : (line.monthly_usd * day) / DAYS;
}

/** Spreads label positions at least `gap` apart, in their order, inside [min, max]. */
export function spread(
  ys: number[],
  gap: number,
  min: number,
  max: number,
): number[] {
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
  const placed = order.map((o) => o.y);
  for (let k = 0; k < placed.length; k++) {
    placed[k] = Math.max(placed[k], k === 0 ? min : placed[k - 1] + gap);
  }
  const overflow = placed.length > 0 ? placed[placed.length - 1] - max : 0;
  if (overflow > 0) {
    for (let k = placed.length - 1; k >= 0; k--) {
      const ceiling = k === placed.length - 1 ? max : placed[k + 1] - gap;
      placed[k] = Math.max(min, Math.min(placed[k], ceiling));
    }
  }
  const out = new Array<number>(ys.length);
  order.forEach((o, k) => {
    out[o.i] = placed[k];
  });
  return out;
}

export interface Drawn {
  max: number;
  ticks: { y: number; usd: number }[];
  lines: {
    name: string;
    flat: boolean;
    d: string;
    end: [number, number];
    labelY: number;
    monthly_usd: number;
  }[];
}

const x = (day: number) =>
  SIZE.left + ((SIZE.width - SIZE.left - SIZE.right) * day) / DAYS;

/** Everything the chart draws for one case, scaled to the axis top `max`. */
export function draw(
  scenario: Scenario,
  max = niceMax(Math.max(...scenario.lines.map((l) => l.monthly_usd))),
): Drawn {
  const plot = SIZE.height - SIZE.top - SIZE.bottom;
  const y = (usd: number) => SIZE.top + plot - (plot * usd) / max;
  const lines = scenario.lines.map((line) => {
    const start: [number, number] = [x(0), y(billOn(line, 0))];
    const end: [number, number] = [x(DAYS), y(billOn(line, DAYS))];
    return {
      name: line.name,
      flat: line.flat,
      monthly_usd: line.monthly_usd,
      d: `M${start[0].toFixed(1)} ${start[1].toFixed(1)} L${end[0].toFixed(1)} ${end[1].toFixed(1)}`,
      end,
      labelY: end[1],
    };
  });
  const labels = spread(
    lines.map((l) => l.end[1]),
    32,
    SIZE.top + 6,
    SIZE.top + plot - 14,
  );
  lines.forEach((l, i) => {
    l.labelY = labels[i];
  });
  return {
    max,
    ticks: [0, 0.25, 0.5, 0.75, 1].map((f) => ({
      y: y(max * f),
      usd: max * f,
    })),
    lines,
  };
}

/** The x position of a day, and the day under an x position. */
export const dayX = x;
export function dayAt(px: number): number {
  const t = (px - SIZE.left) / (SIZE.width - SIZE.left - SIZE.right);
  return Math.max(1, Math.min(DAYS, Math.round(t * DAYS)));
}
