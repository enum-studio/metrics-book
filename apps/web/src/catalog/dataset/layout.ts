import type { Dataset, Model } from "./queries";

export const WIDTH = 240;
/** How far a join runs straight out of its card before it turns: room for its label clear of other lines. */
const STUB = 24;
const HEAD = 44;
const ROW = 32;
const FOOT = 32;
/**
 * A table's visible fields: with `expanded` false only its primary keys and
 * the fields at either end of a join, which is what its card shows. A hidden
 * field shows only when a join needs it. Ported from Power BI Metrics Book's
 * diagram/layout.
 */
export function rowsFor(
  model: Model,
  joins: Dataset["relationships"],
  expanded: boolean,
) {
  const keys = new Set(
    joins
      .flatMap((join) => [join.from, join.to])
      .filter((end) => end.model === model.name)
      .map((end) => end.field),
  );
  return model.fields.filter(
    (field) =>
      (!field.hidden || keys.has(field.name)) &&
      (expanded || field.primary_key || keys.has(field.name)),
  );
}
/** The key fields a card shows, and how many of the table's other fields it leaves to the list below. */
export function cardRows(model: Model, joins: Dataset["relationships"]) {
  const rows = rowsFor(model, joins, false);
  return { rows, more: rowsFor(model, joins, true).length - rows.length };
}

/** Each table's card on the diagram: sources left, the tables they join to right of them. */
export function layout(dataset: Dataset) {
  const columns = new Map<string, number>();
  const remaining = new Set(dataset.models.map((model) => model.name));
  while (remaining.size > 0) {
    const ready = [...remaining].filter((name) =>
      dataset.relationships
        .filter((join) => join.to.model === name)
        .every((join) => columns.has(join.from.model)),
    );
    // Cycles have no leftmost source; keep them together rather than inventing a direction.
    if (ready.length === 0) {
      for (const name of remaining) columns.set(name, 0);
      break;
    }
    for (const name of ready) {
      columns.set(
        name,
        Math.max(
          -1,
          ...dataset.relationships
            .filter((join) => join.to.model === name)
            .map((join) => columns.get(join.from.model) ?? -1),
        ) + 1,
      );
      remaining.delete(name);
    }
  }
  const outgoing = (column: number) =>
    dataset.relationships.filter(
      (join) => columns.get(join.from.model) === column,
    ).length;
  const incoming = (column: number) =>
    dataset.relationships.filter(
      (join) => columns.get(join.to.model) === column,
    ).length;
  const positions = new Map<number, number>([[0, 24 + incoming(0) * 8]]);
  for (let column = 1; column <= Math.max(0, ...columns.values()); column++) {
    positions.set(
      column,
      (positions.get(column - 1) ?? 24) +
        WIDTH +
        Math.max(
          104,
          2 * STUB + 16 + (outgoing(column - 1) + incoming(column)) * 8,
        ),
    );
  }
  const longJoins = dataset.relationships.filter(
    (join) =>
      (columns.get(join.to.model) ?? 0) !==
      (columns.get(join.from.model) ?? 0) + 1,
  ).length;
  const bottoms = new Map<number, number>();
  return dataset.models
    .map((model) => {
      const column = columns.get(model.name) ?? 0;
      const { rows, more } = cardRows(model, dataset.relationships);
      const height =
        HEAD + rows.length * ROW + (more > 0 ? FOOT : 0) + FOOT + 2;
      const y = bottoms.get(column) ?? 24 + longJoins * 6;
      bottoms.set(column, y + height + 24);
      return { model, rows, column, x: positions.get(column) ?? 24, y, height };
    })
    .sort((first, second) => first.x - second.x || first.y - second.y);
}

type Point = { x: number; y: number };
type Card = ReturnType<typeof layout>[number];

/**
 * Where a join's cardinality label sits: just outside the card, above the
 * line's first or last stub. A lane keeps out of every label's box.
 */
export const LABEL = { from: 4, to: -12, baseline: -7 } as const;
export function labelBox(point: Point, side: "from" | "to") {
  const x = point.x + LABEL[side];
  return { left: x - 2, right: x + 10, top: point.y - 18, bottom: point.y - 3 };
}
export function routeJoins(cards: Card[], joins: Dataset["relationships"]) {
  const cardOf = (name: string) => {
    const card = cards.find((card) => card.model.name === name);
    if (!card) throw new Error("Join names a model absent from the dataset");
    return card;
  };
  const endpoints = joins.flatMap((join) => [join.from, join.to]);
  const ports = new Map<string, number>();
  const port = (
    end: Dataset["relationships"][number]["from"],
    side: "from" | "to",
  ) => {
    const card = cardOf(end.model);
    const key = `${side}:${end.model}.${end.field}`;
    const count = joins.filter(
      (join) =>
        join[side].model === end.model && join[side].field === end.field,
    ).length;
    const ordinal = ports.get(key) ?? 0;
    ports.set(key, ordinal + 1);
    const offset =
      (ordinal - (count - 1) / 2) * Math.min(6, 20 / Math.max(1, count - 1));
    return {
      x: card.x + (side === "from" ? WIDTH : 0),
      y:
        card.y +
        HEAD +
        (card.rows.findIndex((field) => field.name === end.field) + 0.5) * ROW +
        offset,
    };
  };
  const routes = joins.map((join) => ({
    join,
    start: port(join.from, "from"),
    end: port(join.to, "to"),
  }));
  const usedY = routes.flatMap(({ start, end }) => [start.y, end.y]);
  const labels = routes.flatMap(({ start, end }) => [
    labelBox(start, "from"),
    labelBox(end, "to"),
  ]);
  const outgoing = new Map<number, number>();
  const incoming = new Map<number, number>();
  const track = (tracks: Map<number, number>, column: number) => {
    const index = tracks.get(column) ?? 0;
    tracks.set(column, index + 1);
    return index * 8;
  };
  return routes.map(({ join, start, end }) => {
    // Outgoing tracks start at the left of a gap, incoming tracks at its right.
    const left =
      start.x + STUB + track(outgoing, cardOf(join.from.model).column);
    const right = end.x - STUB - track(incoming, cardOf(join.to.model).column);
    const candidates = [
      ...routes.flatMap(({ start, end }) => [
        start.y - 4,
        start.y + 4,
        end.y - 4,
        end.y + 4,
        start.y - 12,
        end.y + 12,
      ]),
      ...cards.flatMap((card) => [card.y - 8, card.y + card.height + 8]),
      ...endpoints.map((_, index) => 8 + index * 6),
      ...endpoints.map(
        (_, index) =>
          Math.max(...cards.map((card) => card.y + card.height)) +
          8 +
          index * 6,
      ),
    ];
    const distance = (y: number) => Math.abs(y - start.y) + Math.abs(y - end.y);
    const lane = candidates
      .sort((first, second) => distance(first) - distance(second))
      .find(
        (y) =>
          y >= 4 &&
          usedY.every((used) => Math.abs(used - y) >= 4) &&
          labels.every(
            (label) =>
              !(
                y >= label.top &&
                y <= label.bottom &&
                Math.max(left, right) >= label.left &&
                Math.min(left, right) <= label.right
              ),
          ) &&
          cards.every(
            (card) =>
              !(
                y >= card.y - 2 &&
                y <= card.y + card.height + 2 &&
                Math.max(left, right) >= card.x - 2 &&
                Math.min(left, right) <= card.x + WIDTH + 2
              ),
          ),
      );
    if (lane === undefined)
      throw new Error("No clear join lane around model cards");
    usedY.push(lane);
    const points: Point[] = [
      start,
      { x: left, y: start.y },
      { x: left, y: lane },
      { x: right, y: lane },
      { x: right, y: end.y },
      end,
    ];
    return { join, points, start, end };
  });
}

/** A join's line as an SVG path, its corners rounded where the segments leave room. */
export function joinPath(points: readonly Point[], radius = 6) {
  const toward = (from: Point, to: Point, distance: number) => {
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    const part = length === 0 ? 0 : Math.min(distance, length / 2) / length;
    return {
      x: from.x + (to.x - from.x) * part,
      y: from.y + (to.y - from.y) * part,
    };
  };
  return points
    .map((point, index) => {
      const before = points[index - 1];
      const after = points[index + 1];
      if (before === undefined)
        return `M ${String(point.x)} ${String(point.y)}`;
      if (after === undefined) return `L ${String(point.x)} ${String(point.y)}`;
      const start = toward(point, before, radius);
      const end = toward(point, after, radius);
      return `L ${String(start.x)} ${String(start.y)} Q ${String(point.x)} ${String(point.y)} ${String(end.x)} ${String(end.y)}`;
    })
    .join(" ");
}
