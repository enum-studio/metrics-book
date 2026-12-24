import { readFile } from "node:fs/promises";
import {
  feed,
  metricsBook,
  need,
  operations,
  Refused,
} from "@metrics-book/app/server";
import type { Config } from "./config.ts";
import { openStore } from "./store.ts";

export type Order = {
  id: number;
  supplier: string;
  product: string;
  units: number;
  /** Excl VAT, in EUR. Text, since a number would lose digits. */
  cost: string;
  expected: string;
  received: boolean;
  /** Grows with every change of any order: what the feed goes on from. */
  change: number;
};

/** In memory. What was received since is kept in the store (store.ts). */
const firstOrders = (): Order[] => [
  {
    id: 1,
    supplier: "Example Mills",
    product: "Canvas tote",
    units: 240,
    cost: "1200.00",
    expected: "2027-01-08",
    received: false,
    change: 1,
  },
  {
    id: 2,
    supplier: "Sample Ceramics",
    product: "Stoneware mug",
    units: 96,
    cost: "624.00",
    expected: "2027-01-12",
    received: false,
    change: 2,
  },
  {
    id: 3,
    supplier: "Example Mills",
    product: "Linen apron",
    units: 60,
    cost: "870.50",
    expected: "2026-12-18",
    received: true,
    change: 3,
  },
];

/** What an action of the project calls, as `operations` in the app's file has it. */
const RECEIVE = { name: "receive_order", permission: "edit_orders" };

/**
 * What this server knows, for `mb apps verify` to compare with apps/<name>.yml.
 * Add a permission here when the code below starts to ask for it.
 */
const MANIFEST = {
  contract: "trial-1",
  permissions: ["see_orders", "edit_orders"],
  operations: ["receive_order"],
  feeds: ["orders"],
  // A GET that needs a token: mb apps verify proves that it refuses bad ones.
  protected: "/api/orders",
};

/** What is still on its way, by product: the columns of `provides.on_order`. */
function onOrder(orders: readonly Order[], products: readonly string[]) {
  return Object.fromEntries(
    products.flatMap((product) => {
      const coming = orders.filter(
        (order) => order.product === product && !order.received,
      );
      const [expected] = coming.map((order) => order.expected).sort();
      return expected === undefined
        ? []
        : [
            [
              product,
              {
                units: coming.reduce((sum, order) => sum + order.units, 0),
                expected,
              },
            ],
          ];
    }),
  );
}

/** The orders as `feeds.orders` declares them, each column in every row. */
function ordersFeed(orders: readonly Order[], after: number, limit: number) {
  return orders
    .filter((order) => order.change > after)
    .sort((one, other) => one.change - other.change)
    .slice(0, limit)
    .map((order) => ({
      change: order.change,
      row: {
        order_id: String(order.id),
        supplier: order.supplier,
        product: order.product,
        ordered_units: order.units,
        order_cost_excl_vat_eur: order.cost,
        expected_date: order.expected,
        is_received: order.received,
      },
    }));
}

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const asset = (name: string) => new URL(name, import.meta.url);

/** The app as one function from a request to its answer. */
export function createApp(config: Config) {
  const { person, part, provides } = metricsBook(config);
  const feedOrders = feed({ token: config.feedToken });
  const store = openStore(config.database ?? ":memory:");
  const operation = operations({
    key: config.signingKey,
    stack: config.stack,
    origin: config.origin,
    store,
  });
  /** The orders as they are now. */
  const current = (): Order[] => {
    const received = store.received();
    return firstOrders().map((order) => {
      const change = received.get(order.id);
      return change === undefined
        ? order
        : { ...order, received: true, change };
    });
  };
  // Tells people that an order waits, with the key of a service account. Take the
  // // away here and at waiting.done below, import `work` above, and take the #
  // away from `work`, `opens` and `service_account` in the project's file.
  // const key = process.env.METRICS_BOOK_KEY!;
  // const waiting = work({ stack: config.stack, app: "app_starter", key });
  // for (const { id, product, expected, received } of current())
  //   if (!received)
  //     waiting
  //       .set("order_to_receive", String(id), {
  //         for: { permission: "edit_orders" },
  //         title: `${product}, order ${String(id)}`,
  //         open: { name: "order", key: String(id) },
  //         due: expected,
  //       })
  //       .catch(console.error);
  const { stack } = config;
  const pageHeaders = {
    // frame-ancestors lets your Metrics Book frame the page, and nobody else.
    "Content-Security-Policy": [
      "default-src 'none'",
      "script-src 'self'",
      "connect-src 'self'",
      `style-src 'self' ${stack}`,
      `font-src ${stack}`,
      "base-uri 'none'",
      "form-action 'none'",
      `frame-ancestors ${stack}`,
    ].join("; "),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-cache",
  };
  const file = async (
    name: string,
    type: string,
    change?: [string, string],
  ) => {
    const text = await readFile(asset(name), "utf8");
    return new Response(
      change === undefined ? text : text.replaceAll(...change),
      { headers: { ...pageHeaders, "Content-Type": `${type}; charset=utf-8` } },
    );
  };

  async function route(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const asked = `${request.method} ${pathname}`;

    // Public: the page holds no data, and asks for it with the person's token.
    // Served at each path the page can show: a reload or a shared link of
    // /orders/17 loads that path, not /orders. A new screen needs its own here.
    if (/^GET \/orders(?:\/.*)?$/u.test(asked))
      return file("index.html", "text/html", ["{{stack}}", stack]);
    // The view a page of the project frames: the same page, which draws less.
    if (asked === "GET /views/open-orders")
      return file("index.html", "text/html", ["{{stack}}", stack]);
    if (asked === "GET /page.js")
      return file("../dist/page.js", "text/javascript");
    if (asked === "GET /style.css") return file("style.css", "text/css");
    if (asked === "GET /.well-known/metrics-book.json") return json(MANIFEST);

    // Live columns of a page of the project. Its browser asks from your Metrics
    // Book with a token for this part alone, which `provides` checks, with the
    // browser's preflight. Every method comes here: the preflight is OPTIONS.
    if (pathname === "/metrics-book/provides/on_order")
      return provides(request, "on_order", ({ keys }) =>
        onOrder(current(), keys),
      );

    // The orders for the warehouse. Metrics Book asks each hour, with the token
    // you set on both sides, which feedOrders checks.
    if (pathname === "/metrics-book/feeds/orders")
      return feedOrders(request, ({ after, limit }) =>
        ordersFeed(current(), after, limit),
      );

    // What that view shows. Its token is for the view alone, so `part` checks
    // it, and `person` below refuses it.
    if (asked === "GET /view-data/open_orders") {
      const viewer = await part(request, "open_orders");
      need(viewer, "see_orders");
      const product = new URL(request.url).searchParams.get("product");
      return json({
        orders: current().filter(
          (order) =>
            !order.received && (product === null || order.product === product),
        ),
      });
    }

    // A person confirmed the action in Metrics Book, which calls with its
    // signature and no token. `operation` checks it, and runs the change once per
    // call, in one transaction with the call's id.
    if (pathname === "/metrics-book/operations/receive_order")
      return operation(request, RECEIVE, ({ id, person, key }) => {
        // The person's right was checked. The order's state is the app's to check.
        const order = current().find((each) => String(each.id) === key);
        if (order === undefined)
          return { status: 404, body: { message: "There is no such order" } };
        if (order.received)
          return { status: 409, body: { message: "It is received already" } };
        store.receive(order.id, Math.max(...current().map((o) => o.change)));
        // waiting.done("order_to_receive", key).catch(console.error);
        // What a person does here is in this app's log, and in Metrics Book's.
        console.log(
          JSON.stringify({ person: person.id, send: id, received: order.id }),
        );
        return { body: { received: order.id } };
      });

    // Everything under /api/ is a person's. A new route starts below this line.
    if (!pathname.startsWith("/api/")) return json({ error: "not_found" }, 404);
    const who = await person(request);

    if (asked === "GET /api/orders") {
      need(who, "see_orders");
      return json({ orders: current() });
    }
    return json({ error: "not_found" }, 404);
  }

  return async (request: Request): Promise<Response> => {
    try {
      return await route(request);
    } catch (error) {
      if (error instanceof Refused) return error.response();
      console.error(error);
      return json({ error: "failed" }, 500);
    }
  };
}
