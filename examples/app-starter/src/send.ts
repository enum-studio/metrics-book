/** What the two operations do, once Metrics Book's call was checked. */
import type { OperationCall } from "@metrics-book/app/server";
import { productOf } from "./catalog.ts";
import { cents } from "./money.ts";
import { sendFields, shown, today, type Order, type Shown } from "./orders.ts";
import type { Answer, Orders } from "./store.ts";
import {
  isNumber,
  type SupplierClient,
  type SupplierOrder,
} from "./supplier.ts";

const no = (message: string, status = 409): Answer => ({
  status,
  body: { message },
});
/**
 * 502 and not 409: Metrics Book reads a 4xx as proof that nothing was done, and
 * an earlier send may have reached the supplier.
 */
export const CANNOT_TELL =
  "Nobody can tell whether the supplier has this order. Ask them, then say what you found on the order.";

/** What a page is told that shows an older order than the one kept. */
export const CHANGED = {
  error: "changed",
  message: "Somebody else changed this order.",
};

/** An order nothing is known to have been sent of: the next send is a new one. */
function release(order: Order) {
  delete order.attempt;
  order.lines = order.lines.map(({ product, units }) => ({ product, units }));
}

/** Whether what the person confirmed is what would be ordered. */
function confirmed(fields: OperationCall["fields"], order: Shown) {
  const { amount, ...words } = sendFields(order);
  const said = /^\d{1,12}(\.\d{1,2})?$/u.exec(String(fields.amount))?.[0];
  return (
    said !== undefined &&
    cents(said) === cents(order.total) &&
    Object.entries({ note: "", ...words }).every(
      ([name, value]) => (fields[name] ?? "") === value,
    )
  );
}

/** Takes over what the supplier says of an order. True when something is new. */
export function follow(order: Order, said: SupplierOrder): boolean {
  if (order.state !== "sent" && order.state !== "confirmed") return false;
  const state =
    said.status === "shipped"
      ? "on_its_way"
      : said.status === "confirmed"
        ? "confirmed"
        : order.state;
  const expected = said.expected ?? order.expected;
  if (state === order.state && expected === order.expected) return false;
  const have = new Set(order.events.map((event) => event.what));
  if (said.confirmed_at && !have.has("confirmed"))
    order.events.push({ what: "confirmed", at: said.confirmed_at });
  if (said.left_at && !have.has("left"))
    order.events.push({ what: "left", at: said.left_at });
  order.state = state;
  order.expected = expected;
  return true;
}

export function receive(
  store: Orders,
  { key, person }: OperationCall,
  now: number,
): Answer {
  const order = store.order(key);
  // The person's right was checked. The order's state is the app's to check.
  if (order === undefined) return no("There is no such order", 404);
  if (order.state === "draft")
    return no(
      order.attempt === undefined
        ? "It is not sent yet"
        : "It is not certain that the supplier has this order. Say what you found on the order first.",
    );
  if (order.state === "received") return no("It is received already");
  return {
    body: { received: order.id },
    write: () => {
      // As it is by now: what the supplier said meanwhile stays.
      const latest = store.order(key);
      if (latest === undefined || latest.state === "received") return;
      const by = store.nameOf(person.id);
      latest.state = "received";
      latest.events.push({
        what: "received",
        at: new Date(now).toISOString(),
        ...(by && { by }),
      });
      store.save(latest);
    },
  };
}

/**
 * Orders from the supplier. A 2xx is sent, a 4xx did nothing, and anything else
 * says that nobody can tell (packages/app/README.md).
 */
export async function send(
  store: Orders,
  supplier: SupplierClient | undefined,
  { id, key, person, fields }: OperationCall,
  now: () => number,
): Promise<Answer> {
  const order = store.order(key);
  if (order === undefined) return no("There is no such order", 404);
  if (order.state !== "draft") return no("It is sent already");
  // The key of a send that may have reached the supplier.
  const earlier = order.attempt;
  /** This call orders nothing. That says nothing of an earlier one. */
  const nothing = (message: string) =>
    earlier === undefined ? no(message) : no(CANNOT_TELL, 502);
  // Another press did nothing. The same one again may be the one that is on its way.
  const underWay = store.sending.get(key);
  if (underWay !== undefined)
    return no(
      "This order is being sent right now.",
      underWay === id ? 502 : 409,
    );
  if (order.lines.length === 0) return nothing("The order has no products");
  const gone = order.lines.find(
    ({ product, price }) =>
      price === undefined && !productOf(order.supplier, product),
  );
  if (gone)
    return nothing(
      `${gone.product} is no longer on the price list. Remove it from the order.`,
    );
  const asked = shown(order, now());
  if (!confirmed(fields, asked))
    return nothing(
      "The order is not as you confirmed it. Look at it and send it again.",
    );
  if (supplier === undefined)
    return nothing("No supplier is set up. Nothing was sent.");
  if (earlier === undefined && order.wanted < today(now()))
    return no("The day you want it has passed. Choose a new one.");

  const attempt = earlier ?? id;
  // Saved before the call: after a crash the next send uses the same key, and
  // orders the same things at the same prices.
  order.attempt = attempt;
  order.tried = new Date(now()).toISOString();
  order.lines = asked.lines.map(({ product, name, units, price }) => ({
    product,
    name,
    units,
    price,
  }));
  delete order.problem;
  store.save(order);
  store.sending.set(key, id);
  const placed = await supplier
    .place(
      {
        lines: asked.lines.map(({ product, name, units }) => ({
          sku: product,
          product: name,
          units,
        })),
        wanted: order.wanted,
        note: order.note,
      },
      attempt,
    )
    .finally(() => store.sending.delete(key));

  /** The order as it is by now, changed and saved unless it was sent meanwhile. */
  const update = (change: (latest: Order) => void) => () => {
    const latest = store.order(key);
    if (latest?.state !== "draft") return;
    change(latest);
    store.save(latest);
  };
  if (placed.outcome === "taken")
    return {
      body: { sent: order.id, number: placed.order.number },
      write: update((latest) => {
        const by = store.nameOf(person.id);
        delete latest.attempt;
        delete latest.problem;
        latest.state = "sent";
        latest.number = placed.order.number;
        latest.expected = placed.order.expected;
        latest.events.push({
          what: "sent",
          at: new Date(now()).toISOString(),
          ...(by && { by }),
        });
        follow(latest, placed.order);
      }),
    };
  if (placed.outcome === "unsure")
    return no(
      "The supplier did not answer in full, so nobody can tell whether it got the order.",
      502,
    );
  // Only the supplier's own no settles an earlier send.
  if (placed.outcome === "not_taken" && earlier !== undefined)
    return no(CANNOT_TELL, 502);
  return {
    ...no(placed.message),
    write: update((latest) => {
      // Another send's key is not this call's to let go.
      if (latest.attempt !== attempt) return;
      release(latest);
      latest.problem = placed.message;
    }),
  };
}

/**
 * What a person found out from the supplier of a send nobody could tell of:
 * `{has: true, number}` marks the order as sent, `{has: false}` unlocks it.
 * `version` is the order they looked at: it was sent again since, so what they
 * found out is not of the last send. Gives why nothing was done, or nothing.
 */
export function checked(
  store: Orders,
  key: string,
  said: unknown,
  by: string,
  now: number,
): { status: number; message: string; error?: string } | undefined {
  const { has, number, version } = (said ?? {}) as Record<string, unknown>;
  const theirs = typeof number === "string" ? number.trim() : "";
  const refused = (message: string, status = 409) => ({ status, message });
  if (typeof has !== "boolean")
    return refused("Say whether the supplier has the order.", 400);
  if (has && !isNumber(theirs))
    return refused("Enter the supplier's order number.", 400);
  const order = store.order(key);
  if (order === undefined) return refused("There is no such order.", 404);
  if (order.state !== "draft" || order.attempt === undefined)
    return refused("There is nothing to check on this order.");
  if (store.sending.has(key))
    return refused(
      "This order is being sent right now. Try again in a moment.",
    );
  if (version !== order.change) return { status: 409, ...CHANGED };
  delete order.problem;
  if (has) {
    delete order.attempt;
    order.state = "sent";
    order.number = theirs;
  } else release(order);
  order.events.push({
    what: has ? "had_it" : "had_not",
    at: new Date(now).toISOString(),
    by,
  });
  store.save(order);
  return undefined;
}
