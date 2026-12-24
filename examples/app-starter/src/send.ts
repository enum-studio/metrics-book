/** What the two operations do, once Metrics Book's call was checked. */
import type { OperationCall } from "@metrics-book/app/server";
import { productOf } from "./catalog.ts";
import { cents } from "./money.ts";
import { shown, type Order } from "./orders.ts";
import type { Answer, Store } from "./store.ts";
import type { SupplierClient, SupplierOrder } from "./supplier.ts";

const no = (message: string, status = 409): Answer => ({
  status,
  body: { message },
});

/** Takes over what the supplier says of an order. True when something is new. */
export function follow(order: Order, said: SupplierOrder): boolean {
  if (order.state !== "sent" && order.state !== "confirmed") return false;
  const state =
    said.status === "shipped"
      ? "on_its_way"
      : said.status === "confirmed"
        ? "confirmed"
        : order.state;
  if (state === order.state && said.expected === order.expected) return false;
  const have = new Set(order.events.map((event) => event.what));
  if (said.confirmed_at && !have.has("confirmed"))
    order.events.push({ what: "confirmed", at: said.confirmed_at });
  if (said.left_at && !have.has("left"))
    order.events.push({ what: "left", at: said.left_at });
  order.state = state;
  order.expected = said.expected;
  return true;
}

export function receive(
  store: Store,
  { key, person }: OperationCall,
  now: number,
): Answer {
  const order = store.order(key);
  // The person's right was checked. The order's state is the app's to check.
  if (order === undefined) return no("There is no such order", 404);
  if (order.state === "draft") return no("It is not sent yet");
  if (order.state === "received") return no("It is received already");
  return {
    body: { received: order.id },
    write: () => {
      const by = store.nameOf(person.id);
      order.state = "received";
      order.events.push({
        what: "received",
        at: new Date(now).toISOString(),
        ...(by && { by }),
      });
      store.save(order);
    },
  };
}

/**
 * Orders from the supplier. A 2xx is sent, a 4xx did nothing, and anything else
 * says that nobody can tell (packages/app/README.md).
 */
export async function send(
  store: Store,
  supplier: SupplierClient | undefined,
  { id, key, person, fields }: OperationCall,
  now: () => number,
): Promise<Answer> {
  const order = store.order(key);
  if (order === undefined) return no("There is no such order", 404);
  if (order.state !== "draft") return no("It is sent already");
  if (order.lines.length === 0) return no("The order has no products");
  const asked = shown(order, now());
  // The amount is what a project's policy limits, so it has to be the order's.
  const amount = /^\d{1,12}(\.\d{1,2})?$/u.exec(String(fields.amount))?.[0];
  if (amount === undefined || cents(amount) !== cents(asked.total))
    return no(
      `The order's total is ${asked.total} ${asked.currency}. Send it again.`,
    );
  if (supplier === undefined)
    return no("No supplier is set up. Nothing was sent.");

  const earlier = order.attempt;
  const attempt = earlier ?? id;
  // Saved before the call: after a crash the next send uses the same key.
  order.attempt = attempt;
  delete order.problem;
  store.save(order);
  const placed = await supplier.place(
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
  );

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
        latest.lines = latest.lines.map((line) => ({
          ...line,
          price: productOf(latest.supplier, line.product)!.price,
        }));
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
  const problem =
    placed.outcome === "refused"
      ? placed.message
      : "The supplier does not answer. Nothing was sent.";
  return {
    ...no(problem),
    write: update((latest) => {
      latest.problem = problem;
      // A supplier that answers has not got it. One out of reach says nothing
      // of an earlier send, so its key stays.
      if (placed.outcome === "refused" || earlier === undefined)
        delete latest.attempt;
    }),
  };
}
