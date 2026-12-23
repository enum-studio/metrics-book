import { readFile } from "node:fs/promises";
import { metricsBook, need, Refused } from "@metrics-book/app/server";
import type { Config } from "./config.ts";

export type Order = {
  id: number;
  supplier: string;
  product: string;
  units: number;
  expected: string;
  received: boolean;
};

/** In memory, so the example needs no database: a restart brings them back. */
const firstOrders = (): Order[] => [
  {
    id: 1,
    supplier: "Example Mills",
    product: "Canvas tote",
    units: 240,
    expected: "2027-01-08",
    received: false,
  },
  {
    id: 2,
    supplier: "Sample Ceramics",
    product: "Stoneware mug",
    units: 96,
    expected: "2027-01-12",
    received: false,
  },
  {
    id: 3,
    supplier: "Example Mills",
    product: "Linen apron",
    units: 60,
    expected: "2026-12-18",
    received: true,
  },
];

/**
 * What this server knows, for `mb apps verify` to compare with apps/<name>.yml.
 * Add a permission here when the code below starts to ask for it.
 */
const MANIFEST = {
  contract: "trial-1",
  permissions: ["see_orders", "edit_orders"],
  operations: [],
  feeds: [],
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

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const asset = (name: string) => new URL(name, import.meta.url);

/** The app as one function from a request to its answer. */
export function createApp(config: Config) {
  const { person, part, provides } = metricsBook(config);
  const orders = firstOrders();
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
      return provides(request, "on_order", ({ keys }) => onOrder(orders, keys));

    // What that view shows. Its token is for the view alone, so `part` checks
    // it, and `person` below refuses it.
    if (asked === "GET /view-data/open_orders") {
      const viewer = await part(request, "open_orders");
      need(viewer, "see_orders");
      const product = new URL(request.url).searchParams.get("product");
      return json({
        orders: orders.filter(
          (order) =>
            !order.received && (product === null || order.product === product),
        ),
      });
    }

    // Everything under /api/ is a person's. A new route starts below this line.
    if (!pathname.startsWith("/api/")) return json({ error: "not_found" }, 404);
    const who = await person(request);

    if (asked === "GET /api/orders") {
      need(who, "see_orders");
      return json({ orders });
    }
    const received = /^POST \/api\/orders\/(\d+)\/received$/u.exec(asked);
    if (received !== null) {
      need(who, "edit_orders");
      const order = orders.find(({ id }) => id === Number(received[1]));
      if (order === undefined) return json({ error: "not_found" }, 404);
      order.received = true;
      // What a person does here is in this app's log, not in Metrics Book's.
      console.log(
        JSON.stringify({
          person: who.id,
          visit: who.visit,
          received: order.id,
        }),
      );
      return json({ order });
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
