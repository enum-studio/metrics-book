import { CURRENCY, productOf, supplierOf } from "./catalog.ts";
import { cents, decimal } from "./money.ts";

/** The most lines an order has, and the most units of one. */
const MAX_LINES = 20;
const MAX_UNITS = 100_000;
const MAX_NOTE = 500;

export type State = "draft" | "sent" | "confirmed" | "on_its_way" | "received";
export type Step =
  | "sent"
  | "confirmed"
  | "left"
  | "received"
  /** A person asked the supplier about a send nobody could tell of. */
  | "had_it"
  | "had_not";
/**
 * A line that was sent, or may have been, keeps the name and price it went
 * with. A draft takes the price list's.
 */
export type Line = {
  product: string;
  units: number;
  name?: string;
  price?: string;
};

/** An order as the store keeps it. */
export type Order = {
  id: string;
  supplier: string;
  state: State;
  /** Dates are YYYY-MM-DD. */
  wanted: string;
  expected?: string;
  note: string;
  lines: Line[];
  events: { what: Step; at: string; by?: string }[];
  /** The supplier's own number for it. */
  number?: string;
  /** The id of a send that the supplier may have got. The next one uses it again. */
  attempt?: string;
  /** When that send was last tried. */
  tried?: string;
  /** Why the last send did nothing, in words. */
  problem?: string;
  /** Grows with every change of any order: what the feed goes on from. */
  change: number;
};

export const today = (now: number) => new Date(now).toISOString().slice(0, 10);

/** Whether this is a day of the calendar as YYYY-MM-DD: 2027-02-31 is none. */
export const isDay = (value: unknown): value is string =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/u.test(value) &&
  !Number.isNaN(Date.parse(value)) &&
  today(Date.parse(value)) === value;

/** Days past the day it was expected, or 0. */
export function daysLate(order: Order, now: number): number {
  if (order.expected === undefined || order.state === "received") return 0;
  const days =
    (Date.parse(today(now)) - Date.parse(order.expected)) / 86_400_000;
  return Math.max(0, days);
}

/** An order as the page gets it: names, prices and sums worked out here. */
export function shown(order: Order, now: number, sending = false) {
  const lines = order.lines.map(({ product, units, name, price }) => {
    const found = productOf(order.supplier, product);
    const each = price ?? found?.price ?? "0";
    return {
      product,
      name: name ?? found?.name ?? product,
      units,
      price: decimal(cents(each)),
      total: decimal(cents(each) * BigInt(units)),
    };
  });
  return {
    id: order.id,
    supplier: {
      id: order.supplier,
      name: supplierOf(order.supplier)?.name ?? order.supplier,
    },
    state: order.state,
    wanted: order.wanted,
    expected: order.expected ?? null,
    late: daysLate(order, now),
    note: order.note,
    lines,
    units: lines.reduce((sum, line) => sum + line.units, 0),
    total: decimal(lines.reduce((sum, line) => sum + cents(line.total), 0n)),
    currency: CURRENCY,
    events: order.events,
    problem: order.problem ?? null,
    /** Its send is with the supplier right now, so nobody has to ask them. */
    sending,
    unsure: order.attempt !== undefined && !sending,
    tried: order.attempt === undefined ? null : (order.tried ?? null),
    /** A draft is saved over this version alone. */
    version: order.change,
  };
}
export type Shown = ReturnType<typeof shown> & {
  /** A sample, which a guest of an open demo may only look at. */
  read_only?: true;
};

/**
 * What a person confirms before an order is sent, as the fields of the action
 * in the project's `actions/`. The page fills them from the draft, and the
 * server refuses a call where they are not the draft's own.
 */
export const sendFields = (order: Shown) => ({
  supplier: order.supplier.name,
  products: order.lines
    .map(({ units, name }) => `${String(units)} ${name}`)
    .join(", "),
  wanted_by: order.wanted,
  amount: Number(order.total),
  ...(order.note !== "" && { note: order.note }),
});

/** Late and not certain first, then drafts, then what comes soonest; received orders newest first. */
export function sorted(orders: readonly Shown[]): Shown[] {
  const rank = (order: Shown) =>
    order.state === "received"
      ? 3
      : order.late > 0 || order.unsure
        ? 0
        : order.state === "draft"
          ? 1
          : 2;
  return [...orders].sort(
    (one, other) =>
      rank(one) - rank(other) ||
      (rank(one) === 3
        ? other.id.localeCompare(one.id)
        : (one.expected ?? "").localeCompare(other.expected ?? "") ||
          one.id.localeCompare(other.id)),
  );
}

export type Draft = Pick<Order, "supplier" | "wanted" | "note" | "lines">;

/** What a page sent as a draft, or why it is none. Prices are never taken from it. */
export function draftOf(sent: unknown, from: string): Draft | string {
  const { supplier, wanted, note, lines } = (sent ?? {}) as Record<
    string,
    unknown
  >;
  if (typeof supplier !== "string" || supplierOf(supplier) === undefined)
    return "Choose a supplier.";
  if (!isDay(wanted)) return "Choose the day you want it.";
  if (wanted < from) return "Choose a day from today on.";
  if (typeof note !== "string" || note.length > MAX_NOTE)
    return `A note is ${String(MAX_NOTE)} characters at most.`;
  if (!Array.isArray(lines) || lines.length > MAX_LINES)
    return `An order has ${String(MAX_LINES)} lines at most.`;
  const kept: Line[] = [];
  for (const line of lines as unknown[]) {
    const { product, units } = (line ?? {}) as Record<string, unknown>;
    if (
      typeof product !== "string" ||
      productOf(supplier, product) === undefined ||
      kept.some((each) => each.product === product)
    )
      return "That product is not on this supplier's list.";
    if (
      typeof units !== "number" ||
      !Number.isInteger(units) ||
      units < 1 ||
      units > MAX_UNITS
    )
      return `Units are a whole number from 1 to ${String(MAX_UNITS)}.`;
    kept.push({ product, units });
  }
  return { supplier, wanted, note, lines: kept };
}

/** What is still on its way, by product name: the columns of `provides.on_order`. */
export function onOrder(orders: readonly Shown[], products: readonly string[]) {
  const coming = orders.filter(
    ({ state }) => state !== "draft" && state !== "received",
  );
  return Object.fromEntries(
    products.flatMap((product) => {
      const found = coming.flatMap((order) =>
        order.lines
          .filter((line) => line.name === product)
          .map((line) => ({ units: line.units, expected: order.expected })),
      );
      const [expected] = found.flatMap((each) => each.expected ?? []).sort();
      return found.length === 0
        ? []
        : [
            [
              product,
              {
                units: found.reduce((sum, each) => sum + each.units, 0),
                expected: expected ?? null,
              },
            ],
          ];
    }),
  );
}

/** The sent orders as `feeds.orders` declares them, each column in every row. */
export function ordersFeed(
  orders: readonly Order[],
  now: number,
  after: number,
  limit: number,
) {
  return orders
    .filter((order) => order.state !== "draft" && order.change > after)
    .sort((one, other) => one.change - other.change)
    .slice(0, limit)
    .map((order) => {
      const all = shown(order, now);
      return {
        change: order.change,
        row: {
          order_id: order.id,
          supplier: all.supplier.name,
          status: order.state,
          ordered_units: all.units,
          order_cost_excl_vat_dkk: all.total,
          expected_date: all.expected,
          is_received: order.state === "received",
        },
      };
    });
}
