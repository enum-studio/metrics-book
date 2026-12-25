import { readFile } from "node:fs/promises";
import {
  feed,
  metricsBook,
  need,
  operations,
  Refused,
} from "@metrics-book/app/server";
import { firstOrders, SUPPLIERS } from "./catalog.ts";
import type { Config } from "./config.ts";
import { BUSY, isGuest, openGuests, SENT_ALL } from "./guests.ts";
import {
  draftOf,
  onOrder,
  ordersFeed,
  shown,
  sorted,
  today,
  type Order,
  type Shown,
} from "./orders.ts";
import {
  CANNOT_TELL,
  CHANGED,
  checked,
  follow,
  receive,
  send,
} from "./send.ts";
import { openStore, type Answer, type Orders } from "./store.ts";
import { supplierClient } from "./supplier.ts";

/** What an action of the project calls, as `operations` in the app's file has it. */
const RECEIVE = { name: "receive_order", permission: "edit_orders" };
const SEND = { name: "send_order", permission: "edit_orders" };
/** How many orders one request asks the supplier about, and how many at a time. */
const MOST_ASKED = 20;
const AT_A_TIME = 4;
/** The most drafts kept at once. */
const MAX_DRAFTS = 100;
/** A status is worth a short wait alone: the list draws without it. */
const STATUS_MS = 1500;

/**
 * What this server knows, for `mb apps verify` to compare with apps/<name>.yml.
 * Add a permission here when the code below starts to ask for it.
 */
const MANIFEST = {
  contract: "trial-1",
  permissions: ["see_orders", "edit_orders"],
  operations: ["receive_order", "send_order"],
  feeds: ["orders"],
  // A GET that needs a token: mb apps verify proves that it refuses bad ones.
  protected: "/api/orders",
};

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const asset = (name: string) => new URL(name, import.meta.url);

/** The app as one function from a request to its answer. */
export function createApp(config: Config) {
  const { person, part, provides } = metricsBook(config);
  const feedOrders = feed({ token: config.feedToken });
  const now = config.now ?? Date.now;
  /** What your people share. No guest's order is in it. */
  const store = openStore(config.database ?? ":memory:", now);
  const guests = openGuests(now);
  const ordersOf = (id: string) => (isGuest(id) ? guests.of(id) : store);
  const operation = operations<void, Answer | Promise<Answer>>({
    key: config.signingKey,
    stack: config.stack,
    origin: config.origin,
    store,
    guests: config.guests,
  });
  const { supplierUrl: url, supplierToken: token } = config;
  const client = (timeoutMs?: number) =>
    url && token ? supplierClient({ url, token, timeoutMs }) : undefined;
  const supplier = client(config.supplierTimeoutMs);
  const asking = client(config.supplierTimeoutMs ?? STATUS_MS);
  let pretend: boolean | undefined;
  /** Asked once, and again only while the supplier has not said. */
  const isPretend = async () => (pretend ??= await asking?.pretend()) === true;

  const view = (order: Order, from: Orders = store) =>
    shown(order, now(), from.sending.has(order.id));
  const current = () => sorted(store.all().map((order) => view(order)));
  /**
   * The sent orders of the first start, for every guest to look at. Nobody changes
   * these, and what your people did since is not in them.
   */
  const samples = () =>
    firstOrders(now())
      .filter(({ state }) => state !== "draft")
      .map((order): Shown => ({ ...shown(order, now()), read_only: true }));
  let count = 0;
  /**
   * Asks the supplier where these stand, for those that may still move. Those that
   * were not asked about for the longest go first.
   */
  async function refresh(from: Orders, orders: readonly Order[]) {
    const moving = orders
      .filter(
        ({ state, number }) =>
          number !== undefined && (state === "sent" || state === "confirmed"),
      )
      .sort(
        (one, other) =>
          (from.asked.get(one.id) ?? 0) - (from.asked.get(other.id) ?? 0),
      )
      .slice(0, MOST_ASKED);
    for (const { id } of moving) from.asked.set(id, ++count);
    for (let start = 0; asking && start < moving.length; start += AT_A_TIME)
      await Promise.all(
        moving.slice(start, start + AT_A_TIME).map(async ({ id, number }) => {
          const said = await asking.status(number!);
          // Read again: it may have been received while the supplier answered.
          const order = from.order(id);
          if (said && order && follow(order, said)) from.save(order);
        }),
      );
  }
  const refreshing = new Set<string>();
  /** The same for all of a reader's orders, without anybody waiting: one round at a time. */
  function refreshLater(from: Orders, whose: string) {
    if (refreshing.has(whose)) return;
    refreshing.add(whose);
    void refresh(from, from.all())
      .catch(console.error)
      .finally(() => refreshing.delete(whose));
  }
  // Tells people that an order waits, with the key of a service account. Take the
  // // away here and at waiting.done below, import `work` above, and take the #
  // away from `work`, `opens` and `service_account` in the project's file.
  // const key = process.env.METRICS_BOOK_KEY!;
  // const waiting = work({ stack: config.stack, app: "app_starter", key });
  // for (const { id, supplier, state, expected } of current())
  //   if (state !== "draft" && state !== "received")
  //     waiting
  //       .set("order_to_receive", id, {
  //         for: { permission: "edit_orders" },
  //         title: `${supplier.name}, order ${id}`,
  //         open: { name: "order", key: id },
  //         due: expected!,
  //       })
  //       .catch(console.error);
  const { stack } = config;
  const pageHeaders = {
    // frame-ancestors lets your Metrics Book frame the page, and nobody else.
    "Content-Security-Policy": [
      "default-src 'none'",
      "script-src 'self'",
      "connect-src 'self'",
      // The page draws with classes alone, so no inline style is let in.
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
        ordersFeed(store.all(), now(), after, limit),
      );

    // What that view shows. Its token is for the view alone, so `part` checks
    // it, and `person` below refuses it.
    if (asked === "GET /view-data/open_orders") {
      const viewer = await part(request, "open_orders");
      need(viewer, "see_orders");
      const product = new URL(request.url).searchParams.get("product");
      return json({
        orders: current().filter(
          ({ state, lines }) =>
            state !== "draft" &&
            state !== "received" &&
            (product === null || lines.some(({ name }) => name === product)),
        ),
      });
    }

    // A person confirmed an action in Metrics Book, which calls with its
    // signature and no token. `operation` checks it, and runs the change once per
    // call, in one transaction with the call's id.
    const run = (change: Parameters<typeof operation>[2], as: typeof SEND) =>
      operation(request, as, async (call, tx) => {
        const { id } = call.person;
        // An order that is not this person's is not there, and asking for it is
        // no change.
        const theirs = isGuest(id) ? ordersOf(id).order(call.key) : undefined;
        const full = theirs
          ? as === SEND && guests.sentAll(id)
            ? SENT_ALL
            : guests.mayChange(id)
              ? undefined
              : BUSY
          : undefined;
        // Metrics Book reads a 4xx as "nothing was done", which a refusal here
        // cannot say of an earlier send that nobody can tell of.
        const unsure = as === SEND && theirs?.attempt !== undefined;
        const answer =
          full === undefined
            ? await change(call, tx)
            : unsure
              ? { status: 502, body: { message: CANNOT_TELL } }
              : { status: 429, body: { message: full } };
        // What a person does here is in this app's log, and in Metrics Book's.
        console.log(
          JSON.stringify({
            person: call.person.id,
            send: call.id,
            operation: as.name,
            order: call.key,
            status: answer.status ?? 200,
          }),
        );
        // waiting.done("order_to_receive", call.key).catch(console.error);
        return answer;
      });
    if (pathname === "/metrics-book/operations/receive_order")
      return run(
        (call) => receive(ordersOf(call.person.id), call, now()),
        RECEIVE,
      );
    if (pathname === "/metrics-book/operations/send_order")
      return run(
        (call) => send(ordersOf(call.person.id), supplier, call, now),
        SEND,
      );

    // Everything under /api/ is a person's. A new route starts below this line.
    if (!pathname.startsWith("/api/")) return json({ error: "not_found" }, 404);
    const who = await person(request);
    // Your people share their orders. Each guest of an open demo has their own.
    const orders = ordersOf(who.id);
    /** Asked right before a change is made: what is refused counts for nobody. */
    const tooMany = () =>
      who.guest && !guests.mayChange(who.id)
        ? Response.json(
            { error: "busy", message: BUSY },
            {
              status: 429,
              headers: { "Cache-Control": "no-store", "Retry-After": "60" },
            },
          )
        : undefined;

    if (asked === "GET /api/orders") {
      need(who, "see_orders");
      // The list does not wait for the supplier: the page asks again.
      refreshLater(orders, who.guest ? who.id : "");
      if (!who.guest) return json({ orders: current() });
      return json({
        orders: sorted([
          ...samples(),
          ...orders.all().map((order) => view(order, orders)),
        ]),
        guest: { pretend: await isPretend(), full: guests.full(who.id) },
      });
    }
    if (asked === "GET /api/catalog") {
      need(who, "see_orders");
      return json({
        suppliers: SUPPLIERS,
        pretend: await isPretend(),
        guest: who.guest === true,
        today: today(now()),
      });
    }
    const [, id, check] =
      /^\/api\/orders\/(PO-\d{1,12})(\/checked)?$/u.exec(pathname) ?? [];
    const missing = () =>
      json({ error: "not_found", message: "There is no such order." }, 404);
    const locked = () =>
      json(
        { error: "locked", message: "This order can't be changed now." },
        409,
      );
    const sample =
      who.guest && id !== undefined
        ? samples().find((each) => each.id === id)
        : undefined;
    if (request.method === "GET" && id !== undefined && !check) {
      need(who, "see_orders");
      const guest = who.guest && { guest: true };
      if (sample) return json({ order: sample, ...guest });
      const found = orders.order(id);
      if (found) await refresh(orders, [found]);
      const order = orders.order(id);
      return order ? json({ order: view(order, orders), ...guest }) : missing();
    }
    // What the person found out from the supplier, where nobody could tell.
    if (request.method === "POST" && id !== undefined && check) {
      need(who, "edit_orders");
      // It takes a number the person types, and a guest types nothing.
      if (who.guest) return missing();
      const said: unknown = await request.json().catch(() => undefined);
      const by = who.name ?? who.email;
      const refused = checked(store, id, said, by, now());
      return refused
        ? json(
            {
              error: refused.error ?? "not_checked",
              message: refused.message,
            },
            refused.status,
          )
        : json({ order: view(store.order(id)!) });
    }
    if (request.method === "DELETE" && id !== undefined && !check) {
      need(who, "edit_orders");
      if (sample) return locked();
      const old = orders.order(id);
      if (!old) return missing();
      if (old.state !== "draft" || old.attempt !== undefined) return locked();
      // Only what the person saw is deleted.
      const version = new URL(request.url).searchParams.get("version");
      if (version !== String(old.change)) return json(CHANGED, 409);
      const busy = tooMany();
      if (busy) return busy;
      orders.remove(id);
      return json({ deleted: id });
    }
    // A draft is written by the page as the person works on it. Sending it is an
    // action.
    if (
      asked === "POST /api/orders" ||
      (request.method === "PUT" && id !== undefined && !check)
    ) {
      need(who, "edit_orders");
      const sent: unknown = await request.json().catch(() => undefined);
      const draft = draftOf(sent, today(now()));
      if (typeof draft === "string")
        return json({ error: "invalid", message: draft }, 400);
      if (who.guest && draft.note !== "")
        return json(
          { error: "invalid", message: "A guest's order has no note." },
          400,
        );
      if (sample) return locked();
      const old = id === undefined ? undefined : orders.order(id);
      if (id !== undefined && old === undefined) return missing();
      if (old && (old.state !== "draft" || old.attempt !== undefined))
        return locked();
      // Saved over what the page read, and nothing newer.
      if (old && (sent as { version?: unknown }).version !== old.change)
        return json(CHANGED, 409);
      const drafts = () => store.all().filter(({ state }) => state === "draft");
      const full = who.guest
        ? guests.full(who.id)
        : drafts().length >= MAX_DRAFTS
          ? `There are ${String(MAX_DRAFTS)} drafts. Delete one first.`
          : undefined;
      if (!old && full !== undefined)
        return json({ error: "too_many", message: full }, 409);
      const busy = tooMany();
      if (busy) return busy;
      if (!who.guest) store.meet(who.id, who.name ?? who.email);
      const order: Order = {
        ...draft,
        id: old?.id ?? orders.nextId(),
        state: "draft",
        events: old?.events ?? [],
        change: 0,
      };
      orders.save(order);
      return json(
        { order: view(orders.order(order.id)!, orders) },
        old ? 200 : 201,
      );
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
