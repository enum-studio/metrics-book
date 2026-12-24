import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vectors from "@metrics-book/app/vectors.json" with { type: "json" };
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { readConfig } from "./config.ts";
import { MAX_BODY_BYTES, nodeListener } from "./node.ts";

// The app as it runs, at the address the package's test tokens were made for.
// Its keys are the package's public ones and one made for this run, served the
// way Metrics Book serves its own.
const own = generateKeyPairSync("ed25519");
const servers: Server[] = [];
const listening = async (listener: RequestListener) => {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
};
let app: ReturnType<typeof createApp>;
let keysAt: string;
const FEED_TOKEN = "synthetic-feed-token";
const SIGNING = Buffer.from("synthetic-signing-key-of-32-byte");
const SIGNING_KEY = `whsec_${SIGNING.toString("base64")}`;
beforeAll(async () => {
  const keys = [
    ...vectors.keys.keys,
    {
      ...own.publicKey.export({ format: "jwk" }),
      kid: "made-for-this-run",
      alg: "EdDSA",
    },
  ];
  const address = await listening((_request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ keys }));
  });
  keysAt = `${address}/keys`;
});
const started = (database?: string) =>
  createApp({
    stack: vectors.stack,
    origin: vectors.origin,
    keys: keysAt,
    feedToken: FEED_TOKEN,
    signingKey: SIGNING_KEY,
    database,
  });
// A test that marks an order as received changes it for that test alone.
beforeEach(() => {
  app = started();
});
afterAll(() => {
  for (const server of servers) server.close();
});

/** A good token of a person who holds these, whatever your permissions are called. */
function holding(...permissions: string[]) {
  return signed("app", permissions);
}

/** A good token for one use: the app's screen, or `part:<name>` on a page. */
function signed(use: string, permissions: string[]) {
  const now = Math.floor(Date.now() / 1000);
  const text = [
    { alg: "EdDSA", typ: "mb-app+jwt", kid: "made-for-this-run" },
    {
      iss: vectors.stack,
      aud: vectors.origin,
      contract: vectors.contract,
      use,
      sub: "person-1",
      email: "buyer@example.com",
      name: "Example Buyer",
      permissions,
      // The values under `attributes` in the app's file, such as {markets: ["DK"]}.
      attributes: {},
      visit: "visit-1",
      iat: now,
      exp: now + 60,
      jti: "token-1",
    },
  ]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
  return `${text}.${sign(null, Buffer.from(text), own.privateKey).toString("base64url")}`;
}

/** Asks the app for a path, with a token or none. */
const ask = (path: string, token?: string, method = "GET") => {
  const headers = new Headers();
  if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
  return app(new Request(`${vectors.origin}${path}`, { method, headers }));
};
/** A call of the operation, signed as Metrics Book signs it. */
function call(key: string, id = "send-1", changed: object = {}) {
  const body = JSON.stringify({
    contract: vectors.contract,
    stack: vectors.stack,
    origin: vectors.origin,
    operation: "receive_order",
    permission: "edit_orders",
    id,
    person: { id: "person-1", attributes: {} },
    key,
    fields: {},
    ...changed,
  });
  const at = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", SIGNING)
    .update(`${id}.${at}.${body}`)
    .digest("base64");
  return new Request(
    `${vectors.origin}/metrics-book/operations/receive_order`,
    {
      method: "POST",
      headers: {
        "webhook-id": id,
        "webhook-timestamp": at,
        "webhook-signature": `v1,${signature}`,
      },
      body,
    },
  );
}

const ROUTES = [
  ["GET", "/api/orders"],
  ["POST", "/api/orders/1/received"],
  ["GET", "/api/a-route-nobody-wrote"],
] as const;

it.each(ROUTES)("refuses %s %s without a token", async (method, path) => {
  expect((await ask(path, undefined, method)).status).toBe(401);
});

it.each(vectors.vectors.filter(({ valid }) => !valid))(
  "refuses every /api/ route to a token that is wrong: $name",
  async ({ parts }) => {
    for (const [method, path] of ROUTES)
      expect((await ask(path, parts.join("."), method)).status).toBe(401);
  },
);

it("refuses each permission the person lacks, by name", async () => {
  const answer = await ask("/api/orders", holding());
  expect(answer.status).toBe(403);
  expect(await answer.json()).toMatchObject({
    error: "missing_permission",
    permission: "see_orders",
  });
});

/** Whether the app's own screen shows the order as received. */
async function isReceived(id: number, asked = app) {
  const answer = await asked(
    new Request(`${vectors.origin}/api/orders`, {
      headers: { Authorization: `Bearer ${holding("see_orders")}` },
    }),
  );
  const { orders } = (await answer.json()) as {
    orders: { id: number; received: boolean }[];
  };
  return orders.find((order) => order.id === id)?.received;
}

it("receives an order on Metrics Book's signed call, once", async () => {
  expect(await isReceived(1)).toBe(false);
  const first = await app(call("1"));
  expect(first.status).toBe(200);
  expect(await isReceived(1)).toBe(true);
  // The same send again gets the first answer. Another send finds it done.
  expect(await (await app(call("1"))).json()).toEqual(await first.json());
  expect((await app(call("1", "send-2"))).status).toBe(409);
  expect((await app(call("9", "send-3"))).status).toBe(404);
});

it("takes no call that is not signed for this app's operation", async () => {
  const person = holding("see_orders", "edit_orders");
  const unsigned = await ask(
    "/metrics-book/operations/receive_order",
    person,
    "POST",
  );
  expect(unsigned.status).toBe(401);
  const elsewhere = { origin: "https://other.example.com" };
  expect((await app(call("1", "send-1", elsewhere))).status).toBe(400);
  const closed = createApp({ stack: vectors.stack, origin: vectors.origin });
  expect((await closed(call("1"))).status).toBe(401);
  expect(await isReceived(1)).toBe(false);
});

it("remembers what it received after a restart", async () => {
  const folder = mkdtempSync(join(tmpdir(), "app-starter-"));
  try {
    const file = join(folder, "orders.db");
    const first = await started(file)(call("1"));
    const said: unknown = await first.json();
    const restarted = started(file);
    expect(await (await restarted(call("1"))).json()).toEqual(said);
    expect(await isReceived(1, restarted)).toBe(true);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it("shows the orders to who may not change them", async () => {
  expect((await ask("/api/orders", holding("see_orders"))).status).toBe(200);
});

it("answers a page's live columns to a token for that part alone", async () => {
  const onOrder = (token?: string, method = "POST") => {
    const headers = new Headers({ Origin: vectors.stack });
    if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
    return app(
      new Request(`${vectors.origin}/metrics-book/provides/on_order`, {
        method,
        headers,
        ...(method === "POST" && {
          body: JSON.stringify({
            contract: vectors.contract,
            keys: ["Canvas tote", "Linen apron", "No such product"],
          }),
        }),
      }),
    );
  };
  const preflight = await onOrder(undefined, "OPTIONS");
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe(
    vectors.stack,
  );
  for (const token of [undefined, holding("see_orders")])
    expect((await onOrder(token)).status).toBe(401);
  const part = signed("part:on_order", ["see_orders"]);
  expect((await ask("/api/orders", part)).status).toBe(401);
  const answer = await onOrder(part);
  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({
    rows: { "Canvas tote": { units: 240, expected: "2027-01-08" } },
  });
});

it("answers its view to a token for that view alone", async () => {
  const path = "/view-data/open_orders?product=Canvas%20tote";
  for (const token of [
    undefined,
    holding("see_orders"),
    signed("part:on_order", ["see_orders"]),
  ])
    expect((await ask(path, token)).status).toBe(401);
  expect((await ask(path, signed("part:open_orders", []))).status).toBe(403);
  const view = signed("part:open_orders", ["see_orders"]);
  expect((await ask("/api/orders", view)).status).toBe(401);
  const { orders } = (await (await ask(path, view)).json()) as {
    orders: { product: string }[];
  };
  expect(orders.map(({ product }) => product)).toEqual(["Canvas tote"]);
  expect((await ask("/views/open-orders?product=Canvas%20tote")).status).toBe(
    200,
  );
});

it("gives the warehouse its orders with the feed's token, and nobody else", async () => {
  const path = "/metrics-book/feeds/orders";
  const everything = holding("see_orders", "edit_orders");
  for (const token of [undefined, "wrong", everything])
    expect((await ask(path, token)).status).toBe(401);
  expect((await ask("/api/orders", FEED_TOKEN)).status).toBe(401);
  const closed = createApp({ stack: vectors.stack, origin: vectors.origin });
  const unset = new Request(`${vectors.origin}${path}`, {
    headers: { Authorization: `Bearer ${FEED_TOKEN}` },
  });
  expect((await closed(unset)).status).toBe(401);

  type Page = { rows: Record<string, unknown>[]; after: string; more: boolean };
  const whole = (await (await ask(path, FEED_TOKEN)).json()) as Page;
  expect(whole.rows).toHaveLength(3);
  expect(whole.rows[0]).toEqual({
    order_id: "1",
    supplier: "Example Mills",
    product: "Canvas tote",
    ordered_units: 240,
    order_cost_excl_vat_eur: "1200.00",
    expected_date: "2027-01-08",
    is_received: false,
  });
  expect(whole.more).toBe(false);

  // Then only what changed since.
  await app(call("1"));
  const since = await ask(`${path}?after=${whole.after}`, FEED_TOKEN);
  const { rows } = (await since.json()) as Page;
  expect(rows).toMatchObject([{ order_id: "1", is_received: true }]);
});

it("serves the page at each path it can show, and at no other", async () => {
  for (const path of ["/orders", "/orders/17", "/orders/17/lines"])
    expect((await ask(path)).headers.get("content-type")).toMatch(
      /^text\/html/u,
    );
  for (const path of ["/", "/ordersheet", "/other"])
    expect((await ask(path)).status).toBe(404);
});

it("hands the app a request's body, up to its limit", async () => {
  const address = await listening(
    nodeListener(
      async (request) =>
        new Response(
          `${request.method} ${String((await request.arrayBuffer()).byteLength)}`,
        ),
      vectors.origin,
    ),
  );
  const send = (method: string, body?: Uint8Array<ArrayBuffer>) =>
    fetch(address, { method, body: body ?? null });
  expect(await (await send("GET")).text()).toBe("GET 0");
  expect(await (await send("POST")).text()).toBe("POST 0");
  const longest = await send("POST", new Uint8Array(MAX_BODY_BYTES));
  expect(await longest.text()).toBe(`POST ${String(MAX_BODY_BYTES)}`);
  const refused = await send("PUT", new Uint8Array(MAX_BODY_BYTES + 1));
  expect(refused.status).toBe(413);
  expect(await refused.json()).toMatchObject({ error: "too_large" });
});

it("lets its Metrics Book frame the page, and nobody else", async () => {
  const page = await ask("/orders");
  expect(page.status).toBe(200);
  expect(page.headers.get("content-security-policy")?.split("; ")).toContain(
    `frame-ancestors ${vectors.stack}`,
  );
  const html = await page.text();
  expect(html).toContain(`href="${vectors.stack}/brand/palette.css"`);
  expect(html).not.toContain("{{");
});

it("knows the permissions its code asks for, in the manifest", async () => {
  const manifest = await ask("/.well-known/metrics-book.json");
  const { permissions } = (await manifest.json()) as { permissions: string[] };
  const code = readFileSync(new URL("app.ts", import.meta.url), "utf8");
  const asked = [
    ...code.matchAll(/(?:need\(who, |permission: )"([a-z_]+)"/gu),
  ].map(([, name]) => name);
  expect(new Set(permissions)).toEqual(new Set(asked));
});

it("does not start without its two addresses", () => {
  expect(() => readConfig({})).toThrow(/METRICS_BOOK_URL/u);
  expect(() =>
    readConfig({ METRICS_BOOK_URL: "https://metrics.example.com" }),
  ).toThrow(/APP_ORIGIN/u);
});
