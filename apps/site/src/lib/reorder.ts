// The reorder tool on the front page and the Data apps page: an illustration
// of a data app, with made-up products. The page draws it at 6 weeks, and the script redraws
// it when someone picks 4 or 8.

export const WEEKS = [4, 6, 8] as const;
export const FIRST_WEEKS = 6;

export const STOCK = [
  { name: "Day pack", onHand: 12, perWeek: 9 },
  { name: "Camp mug", onHand: 30, perWeek: 14 },
  { name: "Trail jacket", onHand: 18, perWeek: 5 },
  { name: "Merino socks", onHand: 64, perWeek: 11 },
  { name: "Rain shell", onHand: 40, perWeek: 4 },
] as const;

export interface Line {
  name: string;
  onHand: string;
  perWeek: string;
  cover: string;
  order: string;
  need: boolean;
}

/** Each product's weeks of cover and how many to order to last `weeks`. */
export function reorder(weeks: number): { lines: Line[]; summary: string } {
  const lines = STOCK.map(({ name, onHand, perWeek }) => {
    const order = Math.max(0, Math.ceil(weeks * perWeek - onHand));
    return {
      name,
      onHand: String(onHand),
      perWeek: String(perWeek),
      cover: (onHand / perWeek).toFixed(1),
      order: order ? String(order) : "Enough",
      need: order > 0,
    };
  });
  const short = lines.filter((line) => line.need).length;
  return {
    lines,
    summary: `${String(short)} of ${String(lines.length)} products run out within ${String(weeks)} weeks.`,
  };
}
