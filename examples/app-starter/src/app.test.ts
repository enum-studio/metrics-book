import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vectors from "@metrics-book/app/vectors.json" with { type: "json" };
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { type Config, demoSettings, readConfig } from "./config.ts";
import { MAX_BODY_BYTES, nodeListener } from "./node.ts";
import { pretendSupplier } from "./pretend-supplier.ts";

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
const SUPPLIER_TOKEN = "synthetic-supplier-token";
/** The time of the app and its supplier: a test moves it on and never sleeps. */
let clock = Date.parse("2027-01-04T09:00:00Z");
const now = () => clock;
let supplierAt: string;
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
const started = (
  database?: string,
  supplierUrl = supplierAt,
  more: Partial<Config> = {},
) =>
  createApp({
    supplierUrl,
    supplierToken: SUPPLIER_TOKEN,
    now,
    stack: vectors.stack,
    origin: vectors.origin,
    keys: keysAt,
    feedToken: FEED_TOKEN,
    signingKey: SIGNING_KEY,
    database,
    ...more,
  });
// A test that sends or receives an order changes it for that test alone.
// A supplier of its own too, since it remembers each key it was given.
beforeEach(async () => {
  supplierAt = await listening(
    nodeListener(
      pretendSupplier({ token: SUPPLIER_TOKEN, now }),
      "http://127.0.0.1",
    ),
  );
  app = started();
});
afterAll(() => {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
});

/** A good token of a person who holds these, whatever your permissions are called. */
function holding(...permissions: string[]) {
  return signed("app", permissions);
}

/** A good token for one use: the app's screen, or `part:<name>` on a page. */
function signed(use: string, permissions: string[], changed: object = {}) {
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
      ...changed,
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
/** A call of an operation, signed as Metrics Book signs it. */
function call(
  key: string,
  id = "send-1",
  changed: object = {},
  operation = "receive_order",
  fields: object = {},
) {
  const body = JSON.stringify({
    contract: vectors.contract,
    stack: vectors.stack,
    origin: vectors.origin,
    operation,
    permission: "edit_orders",
    id,
    person: { id: "person-1", attributes: {} },
    key,
    fields,
    ...changed,
  });
  const at = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", SIGNING)
    .update(`${id}.${at}.${body}`)
    .digest("base64");
  return new Request(`${vectors.origin}/metrics-book/operations/${operation}`, {
    method: "POST",
    headers: {
      "webhook-id": id,
      "webhook-timestamp": at,
      "webhook-signature": `v1,${signature}`,
    },
    body,
  });
}

/** What the person confirms of the draft of the first start. */
const CONFIRMED = {
  supplier: "Nordic Knit",
  products:
    "24 Kilde Wool Cardigan, 40 Aske Merino Vest, 30 Sten Wool Crew Knit",
  wanted_by: "2027-01-31",
  amount: 12590,
};
/** The send of that draft, or of it as `fields` says it has become. */
const sendDraft = (id = "send-1", fields: object = {}) =>
  call("PO-1052", id, {}, "send_order", { ...CONFIRMED, ...fields });

const ROUTES = [
  ["GET", "/api/orders"],
  ["GET", "/api/orders/PO-1042"],
  ["GET", "/api/catalog"],
  ["POST", "/api/orders"],
  ["PUT", "/api/orders/PO-1052"],
  ["DELETE", "/api/orders/PO-1052"],
  ["POST", "/api/orders/PO-1052/checked"],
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

type Seen = {
  id: string;
  state: string;
  total: string;
  problem: string | null;
  unsure: boolean;
  sending: boolean;
  tried: string | null;
  expected: string | null;
  version: number;
  lines: { product: string; units: number }[];
  events: { what: string; by?: string }[];
};
/** An order as the app's own screen gets it. */
async function seen(id: string, asked = app) {
  const answer = await asked(
    new Request(`${vectors.origin}/api/orders/${id}`, {
      headers: { Authorization: `Bearer ${holding("see_orders")}` },
    }),
  );
  return ((await answer.json()) as { order: Seen }).order;
}

/** A request of a person who may change orders, with a body. */
const change = (
  method: string,
  path: string,
  body?: object,
  token = holding("edit_orders"),
) =>
  app(
    new Request(`${vectors.origin}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}` },
      ...(body && { body: JSON.stringify(body) }),
    }),
  );
/** Saves a draft as the page does, over the version it has now. */
const save = async (body: object, id?: string, token?: string) =>
  change(
    id ? "PUT" : "POST",
    `/api/orders${id ? `/${id}` : ""}`,
    id ? { version: (await seen(id)).version, ...body } : body,
    token,
  );
const DRAFT = {
  supplier: "nordic_knit",
  wanted: "2027-02-01",
  note: "",
  lines: [{ product: "aske_vest", units: 2 }],
};
/** A supplier that answers as `reply` says, and remembers each key. */
async function supplierThat(reply: RequestListener) {
  const keys: unknown[] = [];
  const url = await listening((request, response) => {
    if (request.method === "POST")
      keys.push(request.headers["idempotency-key"]);
    reply(request, response);
  });
  return { url, keys };
}
const answering =
  (status: number, body: object = {}): RequestListener =>
  (_request, response) =>
    response.writeHead(status).end(JSON.stringify(body));
const lost: RequestListener = (request) => request.socket.destroy();
/** An address where nothing listens. */
async function nowhere() {
  const gone = createServer();
  await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
  const { port } = gone.address() as AddressInfo;
  await new Promise((resolve) => gone.close(resolve));
  return `http://127.0.0.1:${String(port)}`;
}

it("receives an order on Metrics Book's signed call, once", async () => {
  expect((await seen("PO-1042")).state).toBe("on_its_way");
  const first = await app(call("PO-1042"));
  expect(first.status).toBe(200);
  expect((await seen("PO-1042")).state).toBe("received");
  // The same send again gets the first answer. Another send finds it done.
  expect(await (await app(call("PO-1042"))).json()).toEqual(await first.json());
  expect((await app(call("PO-1042", "send-2"))).status).toBe(409);
  expect((await app(call("PO-9999", "send-3"))).status).toBe(404);
  expect((await app(call("PO-1052", "send-4"))).status).toBe(409);
});

it("sends a draft to the supplier once, and follows what it says", async () => {
  const first = await app(sendDraft());
  expect(first.status).toBe(200);
  const answer: unknown = await first.json();
  expect(await (await app(sendDraft())).json()).toEqual(answer);
  expect((await app(sendDraft("send-2"))).status).toBe(409);
  expect((await seen("PO-1052")).state).toBe("sent");
  clock += 10_000;
  expect((await seen("PO-1052")).state).toBe("confirmed");
  clock += 30_000;
  const order = await seen("PO-1052");
  expect(order.state).toBe("on_its_way");
  expect(order.events.map(({ what }) => what)).toEqual([
    "sent",
    "confirmed",
    "left",
  ]);
});

it("sends nothing but what the person confirmed", async () => {
  const others = [
    { amount: 1 },
    { amount: "12590.01" },
    { amount: undefined },
    { amount: -12590 },
    { supplier: "Cotton House" },
    { products: "24 Kilde Wool Cardigan" },
    { wanted_by: "2027-02-01" },
    { note: "Leave it at the door" },
  ];
  for (const [at, other] of others.entries())
    expect((await app(sendDraft(`send-${String(at)}`, other))).status).toBe(
      409,
    );
  expect((await seen("PO-1052")).state).toBe("draft");
});

it("keeps the supplier's words when it refuses, and sends nothing", async () => {
  const draft = { ...DRAFT, lines: [{ product: "aske_vest", units: 1001 }] };
  expect((await save(draft, "PO-1052")).status).toBe(200);
  const answer = await app(
    sendDraft("send-1", {
      products: "1001 Aske Merino Vest",
      wanted_by: "2027-02-01",
      amount: 95095,
    }),
  );
  expect(answer.status).toBe(409);
  const words = "We cannot deliver more than 1,000 of one product.";
  expect(await answer.json()).toEqual({ message: words });
  expect(await seen("PO-1052")).toMatchObject({
    state: "draft",
    problem: words,
    unsure: false,
  });
});

it("marks nothing as sent when the supplier is out of reach", async () => {
  app = started(undefined, await nowhere());
  expect((await app(sendDraft())).status).toBe(409);
  expect(await seen("PO-1052")).toMatchObject({
    state: "draft",
    unsure: false,
  });
});

it("says it cannot tell, locks the order and uses the same key again", async () => {
  const { url, keys } = await supplierThat(lost);
  app = started(undefined, url);
  expect((await app(sendDraft("send-1"))).status).toBe(502);
  expect(await seen("PO-1052")).toMatchObject({
    state: "draft",
    unsure: true,
    tried: new Date(now()).toISOString(),
  });
  expect((await save(DRAFT, "PO-1052")).status).toBe(409);
  // The answer is not kept, so another send asks again, with the first key.
  expect((await app(sendDraft("send-2"))).status).toBe(502);
  expect(keys).toEqual(["send-1", "send-1"]);
});

it.each([401, 403, 404, 408, 409, 418, 425, 429, 500])(
  "keeps the key of an unsure send when the next is answered %i",
  async (status) => {
    let reply = lost;
    const supplier = await supplierThat((request, response) =>
      reply(request, response),
    );
    app = started(undefined, supplier.url);
    expect((await app(sendDraft("send-1"))).status).toBe(502);
    reply = answering(status);
    expect((await app(sendDraft("send-2"))).status).toBe(502);
    expect(await seen("PO-1052")).toMatchObject({ unsure: true });
    reply = answering(201, { number: "NW-1", status: "received" });
    expect((await app(sendDraft("send-3"))).status).toBe(200);
    expect(supplier.keys).toEqual(["send-1", "send-1", "send-1"]);
  },
);

it("unlocks an unsure order on the supplier's own no, and on nothing else", async () => {
  let reply = lost;
  const supplier = await supplierThat((request, response) =>
    reply(request, response),
  );
  app = started(undefined, supplier.url);
  expect((await app(sendDraft("send-1"))).status).toBe(502);
  reply = answering(422, { message: "We do not sell that now" });
  expect((await app(sendDraft("send-2"))).status).toBe(409);
  expect(await seen("PO-1052")).toMatchObject({
    state: "draft",
    unsure: false,
    problem: "We do not sell that now",
  });
});

it("does not say nothing was sent when an earlier send may have been", async () => {
  const cut = await supplierThat(lost);
  const file = join(mkdtempSync(join(tmpdir(), "app-starter-")), "orders.db");
  app = started(file, cut.url);
  expect((await app(sendDraft("send-1"))).status).toBe(502);
  app = started(file, await nowhere());
  const answer = await app(sendDraft("send-2"));
  expect(answer.status).toBe(502);
  expect(await answer.text()).toContain("Nobody can tell");
  expect(await seen("PO-1052")).toMatchObject({ unsure: true });
  const receive = await app(call("PO-1052", "send-3"));
  expect(await receive.text()).toContain("not certain");
});

it("says to whoever presses meanwhile that the order is being sent", async () => {
  const arrived = Promise.withResolvers<undefined>();
  const goOn = Promise.withResolvers<undefined>();
  const taken = answering(201, { number: "NW-1", status: "received" });
  const { url, keys } = await supplierThat((request, response) => {
    arrived.resolve(undefined);
    void goOn.promise.then(() => taken(request, response));
  });
  app = started(undefined, url);
  const first = app(sendDraft("send-1"));
  await arrived.promise;

  // Another press did nothing, and Metrics Book may say so.
  const second = await app(sendDraft("send-2"));
  expect(second.status).toBe(409);
  expect(await second.json()).toEqual({
    message: "This order is being sent right now.",
  });
  // The same press again may be the one that is on its way.
  expect((await app(sendDraft("send-1"))).status).toBe(502);
  expect(await seen("PO-1052")).toMatchObject({
    state: "draft",
    sending: true,
    unsure: false,
  });
  expect((await save(DRAFT, "PO-1052")).status).toBe(409);

  goOn.resolve(undefined);
  expect((await first).status).toBe(200);
  expect(keys).toEqual(["send-1"]);
  expect(await seen("PO-1052")).toMatchObject({
    state: "sent",
    sending: false,
  });
});

it("lets a person settle what nobody could tell", async () => {
  app = started(undefined, (await supplierThat(lost)).url);
  const settle = async (body: object, token?: string) => {
    const { version } = await seen("PO-1052");
    return change(
      "POST",
      "/api/orders/PO-1052/checked",
      { version, ...body },
      token,
    );
  };
  expect((await settle({ has: false })).status).toBe(409);
  await app(sendDraft("send-1"));
  expect((await settle({ has: false }, holding("see_orders"))).status).toBe(
    403,
  );
  for (const number of [" ", "..", "x".repeat(41)])
    expect((await settle({ has: true, number })).status).toBe(400);
  expect((await settle({ has: false })).status).toBe(200);
  expect(await seen("PO-1052")).toMatchObject({
    state: "draft",
    unsure: false,
    events: [{ what: "had_not", by: "Example Buyer" }],
  });
  await app(sendDraft("send-2"));
  expect((await settle({ has: true, number: "NW-7" })).status).toBe(200);
  expect(await seen("PO-1052")).toMatchObject({
    state: "sent",
    unsure: false,
    events: [{ what: "had_not" }, { what: "had_it", by: "Example Buyer" }],
  });
});

it("takes no answer about a send that was not the last one", async () => {
  const supplier = await supplierThat(lost);
  app = started(undefined, supplier.url);
  const settle = (body: object) =>
    change("POST", "/api/orders/PO-1052/checked", body);
  await app(sendDraft("send-1"));
  // Two people have the order open, and one of them settles and sends it again.
  const { version } = await seen("PO-1052");
  expect((await settle({ has: false, version })).status).toBe(200);
  await app(sendDraft("send-2"));
  for (const said of [{ has: false }, { has: true, number: "NW-7" }]) {
    const late = await settle({ ...said, version });
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: "changed" });
  }
  expect(await seen("PO-1052")).toMatchObject({ state: "draft", unsure: true });
  await app(sendDraft("send-3"));
  expect(supplier.keys).toEqual(["send-1", "send-2", "send-2"]);
});

it("takes an order with no real day as taken, without a day", async () => {
  const supplier = await supplierThat(
    answering(201, {
      number: "NW-1",
      status: "received",
      expected: "2027-13-45",
    }),
  );
  app = started(undefined, supplier.url);
  expect((await app(sendDraft())).status).toBe(200);
  expect(await seen("PO-1052")).toMatchObject({
    state: "sent",
    unsure: false,
    expected: null,
  });
});

it("draws the list without waiting for the supplier", async () => {
  const silent = await supplierThat((request, response) => {
    if (request.method === "POST")
      answering(201, { number: "NW-1", status: "received" })(request, response);
  });
  app = createApp({
    supplierUrl: silent.url,
    supplierToken: SUPPLIER_TOKEN,
    supplierTimeoutMs: 60_000,
    now,
    stack: vectors.stack,
    origin: vectors.origin,
    keys: keysAt,
    signingKey: SIGNING_KEY,
  });
  await app(sendDraft());
  expect((await ask("/api/orders", holding("see_orders"))).status).toBe(200);
});

it("saves a draft as it is written, with the price list's prices", async () => {
  const made = await save({ ...DRAFT, total: "1" });
  expect(made.status).toBe(201);
  const { order } = (await made.json()) as { order: Seen };
  expect(order).toMatchObject({ state: "draft", total: "190.00" });
  for (const wrong of [
    { ...DRAFT, supplier: "nobody" },
    { ...DRAFT, lines: [{ product: "skovsti_tee", units: 1 }] },
    { ...DRAFT, lines: [{ product: "aske_vest", units: 1.5 }] },
    { ...DRAFT, wanted: "soon" },
    { ...DRAFT, wanted: "2027-02-31" },
    { ...DRAFT, wanted: "2026-12-31" },
  ])
    expect((await save(wrong, order.id)).status).toBe(400);
  expect((await save(DRAFT, "PO-1042")).status).toBe(409);
  expect((await save(DRAFT, order.id, holding("see_orders"))).status).toBe(403);
});

it("refuses to save over a change the page has not seen", async () => {
  const { version } = await seen("PO-1052");
  expect((await save(DRAFT, "PO-1052")).status).toBe(200);
  const late = await change("PUT", "/api/orders/PO-1052", {
    ...DRAFT,
    version,
  });
  expect(late.status).toBe(409);
  expect(await late.json()).toEqual({
    error: "changed",
    message: "Somebody else changed this order.",
  });
});

it("deletes a draft, keeps its number and holds no more than a hundred", async () => {
  const made = async () => {
    const answer = await save(DRAFT);
    return ((await answer.json()) as { order: Seen }).order.id;
  };
  const first = await made();
  const remove = async (id: string, version?: number) =>
    change(
      "DELETE",
      `/api/orders/${id}?version=${String(version ?? (await seen(id)).version)}`,
    );
  expect((await remove("PO-1042")).status).toBe(409);
  const { version } = await seen(first);
  expect((await save(DRAFT, first)).status).toBe(200);
  expect((await remove(first, version)).status).toBe(409);
  expect((await remove(first)).status).toBe(200);
  expect((await remove(first, version)).status).toBe(404);
  expect(await made()).not.toBe(first);
  // The draft of the first start and the one above are two of them.
  for (let drafts = 2; drafts < 100; drafts += 1) await made();
  expect((await save(DRAFT)).status).toBe(409);
});

it("never gives the number of a deleted order to another", async () => {
  // The highest number there is, before the app has made one of its own.
  const { version } = await seen("PO-1052");
  const path = `/api/orders/PO-1052?version=${String(version)}`;
  expect((await change("DELETE", path)).status).toBe(200);
  const made = (await (await save(DRAFT)).json()) as { order: Seen };
  expect(made.order.id).toBe("PO-1053");
});

it("takes no call that is not signed for this app's operation", async () => {
  const person = holding("see_orders", "edit_orders");
  for (const operation of ["receive_order", "send_order"]) {
    const path = `/metrics-book/operations/${operation}`;
    expect((await ask(path, person, "POST")).status).toBe(401);
  }
  const elsewhere = { origin: "https://other.example.com" };
  expect((await app(call("PO-1042", "send-1", elsewhere))).status).toBe(400);
  // A call signed for one operation is no call of the other.
  const other = { operation: "receive_order" };
  expect(
    (await app(call("PO-1052", "send-1", other, "send_order"))).status,
  ).toBe(400);
  const closed = createApp({ stack: vectors.stack, origin: vectors.origin });
  expect((await closed(call("PO-1042"))).status).toBe(401);
  expect((await closed(sendDraft())).status).toBe(401);
  expect((await seen("PO-1042")).state).toBe("on_its_way");
});

it("remembers what it received after a restart", async () => {
  const folder = mkdtempSync(join(tmpdir(), "app-starter-"));
  try {
    const file = join(folder, "orders.db");
    const first = await started(file)(call("PO-1042"));
    const said: unknown = await first.json();
    const restarted = started(file);
    expect(await (await restarted(call("PO-1042"))).json()).toEqual(said);
    expect((await seen("PO-1042", restarted)).state).toBe("received");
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
            keys: [
              "Havbris Recycled Crew Knit",
              "Aske Merino Vest",
              "No such one",
            ],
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
    rows: {
      "Havbris Recycled Crew Knit": { units: 120, expected: "2027-01-09" },
    },
  });
});

it("answers its view to a token for that view alone", async () => {
  const path =
    "/view-data/open_orders?product=Havbris%20Recycled%20Crew%20Knit";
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
    orders: Seen[];
  };
  expect(orders.map(({ id }) => id)).toEqual(["PO-1042"]);
  expect(
    (await ask("/views/open-orders?product=Aske%20Merino%20Vest")).status,
  ).toBe(200);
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
  // Every sent order, and no draft.
  expect(whole.rows).toHaveLength(6);
  expect(whole.rows.find((row) => row.order_id === "PO-1042")).toEqual({
    order_id: "PO-1042",
    supplier: "Nordic Knit",
    status: "on_its_way",
    ordered_units: 120,
    order_cost_excl_vat_dkk: "18000.00",
    expected_date: "2027-01-09",
    is_received: false,
  });
  expect(whole.more).toBe(false);

  // Then only what changed since.
  await app(call("PO-1042"));
  const since = await ask(`${path}?after=${whole.after}`, FEED_TOKEN);
  const { rows } = (await since.json()) as Page;
  expect(rows).toMatchObject([{ order_id: "PO-1042", is_received: true }]);
});

it("serves the page at each path it can show, and at no other", async () => {
  for (const path of ["/orders", "/orders/new", "/orders/PO-1042"])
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
  // Without a length up front it is counted as it comes, and a server that is
  // open to everyone takes less.
  const short = await listening(
    nodeListener(
      async (request) => new Response(await request.text()),
      vectors.origin,
      4,
    ),
  );
  const streamed = (text: string) =>
    fetch(short, {
      method: "POST",
      body: new Blob([text]).stream(),
      duplex: "half",
    } as RequestInit);
  expect(await (await streamed("four")).text()).toBe("four");
  expect((await streamed("fives")).status).toBe(413);
});

it("turns a stranger away before the body has come", async () => {
  const address = await listening(nodeListener(app, vectors.origin));
  const socket = connect(Number(new URL(address).port), "127.0.0.1");
  // A megabyte is said to follow, and one byte does.
  socket.write(
    `POST /api/orders HTTP/1.1\r\nHost: x\r\nContent-Length: ${String(MAX_BODY_BYTES)}\r\n\r\n{`,
  );
  const [answer] = (await once(socket, "data")) as [Buffer];
  expect(answer.toString()).toMatch(/^HTTP\/1\.1 401 /u);
  socket.destroy();
});

it("lets its Metrics Book frame the page, and nobody else", async () => {
  const page = await ask("/orders");
  expect(page.status).toBe(200);
  expect(page.headers.get("content-security-policy")?.split("; ")).toContain(
    `frame-ancestors ${vectors.stack}`,
  );
  const html = await page.text();
  expect(html).toContain(`href="${vectors.stack}/brand/app.css"`);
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

it("sends the supplier's token over https, or on this machine alone", () => {
  const set = {
    METRICS_BOOK_URL: "https://metrics.example.com",
    APP_ORIGIN: "https://app-starter.example.com",
  };
  for (const url of ["https://supplier.example.com", "http://127.0.0.1:5175"])
    expect(readConfig({ ...set, SUPPLIER_URL: url }).supplierUrl).toBe(url);
  for (const url of [
    "http://supplier.example.com",
    "http://localhost.example.com",
  ])
    expect(() => readConfig({ ...set, SUPPLIER_URL: url })).toThrow(/https/u);
});

// The guests of an open demo: visitors nobody signed in (guests.ts).
const guest = (id: string, permissions = ["see_orders", "edit_orders"]) =>
  signed("guest", permissions, {
    sub: `guest:${id}`,
    email: "",
    name: "Guest",
  });
const [ONE, OTHER] = [
  "3f0e6f43-1f3f-4a57-9d2c-0d7a3c1d5b11",
  "8c2f4a86-6f55-4c1e-8c0e-5a1f2f7f3c22",
];
/** Who a call is from, as Metrics Book signs it of a guest. */
const byGuest = (id: string) => ({
  person: { id: `guest:${id}`, name: "Guest", guest: true, attributes: {} },
});
const FULL = "You have 3 drafts. Delete one first.";
const BUSY = "The demo is busy. Try again in a moment.";
type Listed = {
  orders: (Seen & { read_only?: true })[];
  guest?: { pretend: boolean; full?: string };
};
const listed = async (token: string) =>
  (await (await ask("/api/orders", token)).json()) as Listed;
const drafted = async (token: string) => {
  const answer = await change("POST", "/api/orders", DRAFT, token);
  expect(answer.status).toBe(201);
  return ((await answer.json()) as { order: Seen }).order;
};
const open = () => {
  app = started(undefined, supplierAt, { guests: true });
};

it("lets no guest in without the setting", async () => {
  for (const [method, path] of ROUTES)
    expect((await ask(path, guest(ONE), method)).status).toBe(401);
});

it("keeps a guest's order from everybody else, on every route and in both operations", async () => {
  open();
  const { id, version } = await drafted(guest(ONE));
  expect((await listed(guest(ONE))).orders.map((each) => each.id)).toContain(
    id,
  );
  for (const token of [guest(OTHER), holding("see_orders", "edit_orders")]) {
    expect((await listed(token)).orders.map((each) => each.id)).not.toContain(
      id,
    );
    for (const [method, path, body] of [
      ["GET", `/api/orders/${id}`],
      ["PUT", `/api/orders/${id}`, { ...DRAFT, version }],
      ["DELETE", `/api/orders/${id}?version=${String(version)}`],
      ["POST", `/api/orders/${id}/checked`, { has: false, version }],
    ] as const)
      expect((await change(method, path, body, token)).status, method).toBe(
        404,
      );
  }
  const fields = {
    supplier: "Nordic Knit",
    products: "2 Aske Merino Vest",
    wanted_by: "2027-02-01",
    amount: 190,
  };
  for (const [at, operation] of ["send_order", "receive_order"].entries())
    for (const from of [
      byGuest(OTHER),
      byGuest(""),
      { person: { id: "person-1", attributes: {} } },
      { person: { id: "guest", attributes: {} } },
    ])
      expect(
        (
          await app(
            call(
              id,
              `other-${String(at)}-${from.person.id}`,
              from,
              operation,
              fields,
            ),
          )
        ).status,
        `${operation} ${from.person.id}`,
      ).toBe(404);
  // Nothing of it leaves for a page or the warehouse either.
  const feed = await app(
    new Request(`${vectors.origin}/metrics-book/feeds/orders`, {
      headers: { Authorization: `Bearer ${FEED_TOKEN}` },
    }),
  );
  expect(await feed.text()).not.toContain(id);
  // It is the guest's own to change and to delete.
  const saved = await change(
    "PUT",
    `/api/orders/${id}`,
    { ...DRAFT, version, lines: [{ product: "aske_vest", units: 5 }] },
    guest(ONE),
  );
  const { order } = (await saved.json()) as { order: Seen };
  expect(order).toMatchObject({ id, total: "475.00", state: "draft" });
  const gone = await change(
    "DELETE",
    `/api/orders/${id}?version=${String(order.version)}`,
    undefined,
    guest(ONE),
  );
  expect(gone.status).toBe(200);
  expect((await ask(`/api/orders/${id}`, guest(ONE))).status).toBe(404);
});

it("shows a guest the first orders to look at, whatever your people did", async () => {
  open();
  const first = (await listed(guest(ONE))).orders;
  expect(first).toHaveLength(6);
  expect(first.every((order) => order.read_only === true)).toBe(true);
  // No draft is among them: the only drafts a guest sees are their own.
  expect(first.some(({ state }) => state === "draft")).toBe(false);
  expect((await ask("/api/orders/PO-1052", guest(ONE))).status).toBe(404);
  // A person works on orders of these numbers, and types a note.
  expect((await save({ ...DRAFT, note: "Call Robin" }, "PO-1052")).status).toBe(
    200,
  );
  expect((await app(call("PO-1042"))).status).toBe(200);
  await save(DRAFT);
  expect((await listed(guest(ONE))).orders).toEqual(first);
  const one = await ask("/api/orders/PO-1042", guest(ONE));
  const { order } = (await one.json()) as { order: Seen };
  expect(order).toEqual(first.find(({ id }) => id === "PO-1042"));
  for (const [method, path, body] of [
    ["PUT", "/api/orders/PO-1042", { ...DRAFT, version: order.version }],
    ["DELETE", `/api/orders/PO-1042?version=${String(order.version)}`],
  ] as const)
    expect((await change(method, path, body, guest(ONE))).status).toBe(409);
  for (const operation of ["send_order", "receive_order"])
    expect(
      (
        await app(
          call(
            "PO-1042",
            `sample-${operation}`,
            byGuest(ONE),
            operation,
            CONFIRMED,
          ),
        )
      ).status,
    ).toBe(404);
  // Your people still share their orders, and are never told of guests.
  const team = await listed(holding("see_orders"));
  expect(team).not.toHaveProperty("guest");
  expect(team.orders.some((each) => "read_only" in each)).toBe(false);
});

it("gives a guest three drafts, and says which way out there is", async () => {
  open();
  const drafts = [];
  for (let at = 0; at < 3; at += 1) drafts.push(await drafted(guest(ONE)));
  expect((await listed(guest(ONE))).guest).toEqual({
    pretend: true,
    full: FULL,
  });
  const refused = await change("POST", "/api/orders", DRAFT, guest(ONE));
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "too_many", message: FULL });
  // Another guest still can, and this one again after a draft is gone.
  await drafted(guest(OTHER));
  const [{ id, version } = { id: "", version: 0 }] = drafts;
  await change(
    "DELETE",
    `/api/orders/${id}?version=${String(version)}`,
    undefined,
    guest(ONE),
  );
  await drafted(guest(ONE));
});

it("keeps 6,000 orders of guests in all, and then drops the one left alone the longest", async () => {
  open();
  /** Drafts of others, three each. One minute takes 600, so the minutes go by. */
  let made = 0;
  const others = async (count: number) => {
    for (const last = made + count; made < last; made += 1) {
      if (made % 500 === 0) clock += 60_000;
      await drafted(guest(`filler-${String(Math.floor(made / 3))}`));
    }
  };
  const mine = await drafted(guest(ONE));
  const kept = await drafted(guest(ONE));
  const there = async ({ id }: { id: string }) =>
    (await ask(`/api/orders/${id}`, guest(ONE))).status;
  await others(3000);
  // A change is a sign of life.
  const saved = await change(
    "PUT",
    `/api/orders/${kept.id}`,
    { ...DRAFT, version: kept.version },
    guest(ONE),
  );
  expect(saved.status).toBe(200);
  await others(2998);
  expect([await there(mine), await there(kept)]).toEqual([200, 200]);
  await others(1);
  expect([await there(mine), await there(kept)]).toEqual([404, 200]);
  // Nobody is refused, and your people's own orders are not touched.
  await drafted(guest(OTHER));
  expect((await save(DRAFT)).status).toBe(201);
  expect((await ask("/api/orders/PO-1052", holding("see_orders"))).status).toBe(
    200,
  );
}, 30_000);

it("takes 30 changes a minute of one guest, and 600 of all of them", async () => {
  open();
  clock = Math.ceil(clock / 60_000) * 60_000;
  /** Drafts an order, or saves it again: `count` changes that are made. */
  const latest = new Map<string, Seen>();
  const changes = async (id: string, count: number) => {
    const answers = [];
    for (let at = 0; at < count; at += 1) {
      const before = latest.get(id);
      const answer = await change(
        before ? "PUT" : "POST",
        before ? `/api/orders/${before.id}` : "/api/orders",
        { ...DRAFT, version: before?.version },
        guest(id),
      );
      answers.push(answer.status);
      if (answer.ok)
        latest.set(id, ((await answer.json()) as { order: Seen }).order);
    }
    return answers;
  };
  const operation = async (key: string, id: string) =>
    (await app(call(key, `limit-${key}-${id}`, byGuest(id), "receive_order")))
      .status;
  await changes(ONE, 1);
  const { id, version } = latest.get(ONE)!;
  /** Changes that are refused for what they ask. */
  const refusals = async () => {
    for (const [method, path, body, status] of [
      ["DELETE", "/api/orders/PO-9999", undefined, 404],
      ["PUT", "/api/orders/PO-9999", DRAFT, 404],
      ["POST", `/api/orders/${id}/checked`, { has: true }, 404],
      ["DELETE", "/api/orders/PO-1042?version=1", undefined, 409],
      ["PUT", `/api/orders/${id}`, { ...DRAFT, version: version - 1 }, 409],
      ["POST", "/api/orders", { ...DRAFT, note: "Watches" }, 400],
      ["POST", "/api/nothing", {}, 404],
    ] as const)
      expect(
        (await change(method, path, body, guest(ONE))).status,
        `${method} ${path}`,
      ).toBe(status);
    expect(await operation("PO-9999", ONE)).toBe(404);
  };
  // Far more than the minute has, and none of them counts.
  for (let at = 0; at < 100; at += 1) await refusals();
  expect(new Set(await changes(ONE, 29))).toEqual(new Set([200]));
  // Far over their own, which takes nothing from the others.
  expect(new Set(await changes(ONE, 700))).toEqual(new Set([429]));
  expect(await operation(id, ONE)).toBe(429);
  const refused = await change(
    "DELETE",
    `/api/orders/${id}?version=${String(latest.get(ONE)!.version)}`,
    undefined,
    guest(ONE),
  );
  expect(refused.status).toBe(429);
  expect(await refused.json()).toEqual({ error: "busy", message: BUSY });
  expect(refused.headers.get("retry-after")).toBe("60");
  for (let at = 0; at < 19; at += 1)
    expect(await changes(`filler-${String(at)}`, 30)).not.toContain(429);
  // The 601st change of the minute, by somebody new.
  expect(await changes(OTHER, 1)).toEqual([429]);
  // Looking is no change, and people are not held to it.
  expect((await ask("/api/orders", guest(ONE))).status).toBe(200);
  expect((await save(DRAFT)).status).toBe(201);
  clock += 60_000;
  expect(await changes(OTHER, 1)).toEqual([201]);
  expect(await changes(ONE, 1)).toEqual([200]);
});

it("ends a guest's orders after a day, or when the server starts again", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "app-starter-")), "orders.db");
  const start = () => started(file, supplierAt, { guests: true });
  app = start();
  const { id, version } = await drafted(guest(ONE));
  clock += 24 * 60 * 60_000 - 1;
  // A save does not make it last longer.
  await change("PUT", `/api/orders/${id}`, { ...DRAFT, version }, guest(ONE));
  expect((await ask(`/api/orders/${id}`, guest(ONE))).status).toBe(200);
  clock += 1;
  expect((await ask(`/api/orders/${id}`, guest(ONE))).status).toBe(404);
  const next = await drafted(guest(ONE));
  // Its number is not one that was used.
  expect(next.id).not.toBe(id);
  app = start();
  expect((await ask(`/api/orders/${next.id}`, guest(ONE))).status).toBe(404);
});

/** What a guest confirms of DRAFT, or of it as `fields` says it has become. */
const sendOf = (key: string, id: string, by = ONE, fields: object = {}) =>
  app(
    call(key, id, byGuest(by), "send_order", {
      supplier: "Nordic Knit",
      products: "2 Aske Merino Vest",
      wanted_by: "2027-02-01",
      amount: 190,
      ...fields,
    }),
  );

it("sends a guest's order once Metrics Book calls, and follows it for them alone", async () => {
  open();
  const { id } = await drafted(guest(ONE));
  // The words that were confirmed have to be the draft's.
  expect((await sendOf(id, "one", ONE, { amount: 1 })).status).toBe(409);
  expect((await sendOf(id, "two", OTHER)).status).toBe(404);
  expect((await sendOf(id, "three")).status).toBe(200);
  // The same call again orders nothing, and another finds it sent.
  expect((await sendOf(id, "three")).status).toBe(200);
  expect((await sendOf(id, "four")).status).toBe(409);
  const mine = async () =>
    (await (await ask(`/api/orders/${id}`, guest(ONE))).json()) as {
      order: Seen & { events: object[] };
      guest?: true;
    };
  const sent = await mine();
  expect(sent.guest).toBe(true);
  // Nobody is named on it.
  expect(sent.order.events).toEqual([
    { what: "sent", at: new Date(clock).toISOString() },
  ]);
  expect(sent.order.state).toBe("sent");
  clock += 10_000;
  expect((await mine()).order.state).toBe("confirmed");
  clock += 30_000;
  expect((await mine()).order.state).toBe("on_its_way");
  expect((await ask(`/api/orders/${id}`, guest(OTHER))).status).toBe(404);
  expect(
    (await listed(holding("see_orders"))).orders.map((each) => each.id),
  ).not.toContain(id);
});

it("keeps a guest's draft and the supplier's words when it refuses", async () => {
  open();
  const { id, version } = await drafted(guest(ONE));
  const lines = [{ product: "aske_vest", units: 1001 }];
  await change(
    "PUT",
    `/api/orders/${id}`,
    { ...DRAFT, version, lines },
    guest(ONE),
  );
  const refused = await sendOf(id, "one", ONE, {
    products: "1001 Aske Merino Vest",
    amount: 95095,
  });
  const words = "We cannot deliver more than 1,000 of one product.";
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ message: words });
  const { order } = (await (
    await ask(`/api/orders/${id}`, guest(ONE))
  ).json()) as { order: Seen };
  expect(order).toMatchObject({ state: "draft", problem: words });
});

it("takes ten sent orders of one guest, beside the three drafts", async () => {
  open();
  for (let at = 0; at < 10; at += 1) {
    clock += 60_000;
    const { id } = await drafted(guest(ONE));
    expect((await sendOf(id, `sent-${String(at)}`)).status).toBe(200);
  }
  const { id } = await drafted(guest(ONE));
  expect((await sendOf(id, "one-more")).status).toBe(429);
  const { order } = (await (
    await ask(`/api/orders/${id}`, guest(ONE))
  ).json()) as { order: Seen };
  expect(order.state).toBe("draft");
  await drafted(guest(ONE));
  await drafted(guest(ONE));
  // Another guest's are their own.
  const other = await drafted(guest(OTHER));
  expect((await sendOf(other.id, "other", OTHER)).status).toBe(200);
});

it.each([
  ["the minute is full", 0],
  ["they have sent all they may", 10],
])(
  "answers 502 for an unsure send of a guest once %s",
  async (_, sentBefore) => {
    let cut = false;
    const real = nodeListener(
      pretendSupplier({ token: SUPPLIER_TOKEN, now }),
      "http://127.0.0.1",
    );
    const supplier = await supplierThat((request, response) => {
      if (cut && request.method === "POST") lost(request, response);
      else void real(request, response);
    });
    app = started(undefined, supplier.url, { guests: true });
    const unsure = await drafted(guest(ONE));
    cut = true;
    expect((await sendOf(unsure.id, "lost")).status).toBe(502);
    cut = false;
    for (let at = 0; at < sentBefore; at += 1) {
      clock += 60_000;
      const { id } = await drafted(guest(ONE));
      expect((await sendOf(id, `sent-${String(at)}`)).status).toBe(200);
    }
    if (sentBefore === 0) {
      // Drafts made and deleted use up the guest's changes of this minute.
      let status = 201;
      for (let at = 0; at < 40 && status !== 429; at += 1) {
        const made = await change("POST", "/api/orders", DRAFT, guest(ONE));
        status = made.status;
        if (!made.ok) break;
        const { order } = (await made.json()) as { order: Seen };
        status = (
          await change(
            "DELETE",
            `/api/orders/${order.id}?version=${String(order.version)}`,
            undefined,
            guest(ONE),
          )
        ).status;
      }
      expect(status).toBe(429);
    }
    const asked = supplier.keys.length;
    const answer = await sendOf(unsure.id, "again");
    expect(answer.status).toBe(502);
    expect(await answer.json()).toEqual({
      message: expect.stringContaining("Nobody can tell") as string,
    });
    // Refused before the supplier is asked.
    expect(supplier.keys).toHaveLength(asked);
  },
);

it("takes a guest's call only where guests are let in, and only as one", async () => {
  const wrong = [
    { person: { id: `guest:${ONE}`, attributes: {} } },
    { person: { id: "person-1", guest: true, attributes: {} } },
  ];
  expect((await app(call("PO-1042", "closed", byGuest(ONE)))).status).toBe(400);
  open();
  for (const from of wrong)
    expect((await app(call("PO-1042", "wrong", from))).status).toBe(400);
});

it("takes no text a guest typed", async () => {
  open();
  const said = await change(
    "POST",
    "/api/orders",
    { ...DRAFT, note: "Buy cheap watches" },
    guest(ONE),
  );
  expect(said.status).toBe(400);
  const { id } = await drafted(guest(ONE));
  // What it does not know, it does not keep.
  const { version } = (
    (await (await ask(`/api/orders/${id}`, guest(ONE))).json()) as {
      order: Seen;
    }
  ).order;
  const answer = await change(
    "PUT",
    `/api/orders/${id}`,
    {
      ...DRAFT,
      version,
      number: "Watches",
      problem: "Watches",
      lines: [{ product: "aske_vest", units: 1, name: "Watches" }],
    },
    guest(ONE),
  );
  expect(answer.status).toBe(200);
  expect(await answer.text()).not.toContain("Watches");
});

it("runs a demo with the pretend supplier alone, and keeps nothing on disk", () => {
  const settings = {
    METRICS_BOOK_URL: vectors.stack,
    APP_ORIGIN: vectors.origin,
    SUPPLIER_TOKEN: "synthetic",
    DATABASE_FILE: "orders.db",
  };
  expect(demoSettings(settings)).toMatchObject({
    guests: true,
    database: ":memory:",
    supplierUrl: undefined,
    supplierToken: undefined,
  });
  for (const SUPPLIER_URL of ["https://supplier.example.com", ""])
    expect(() => demoSettings({ ...settings, SUPPLIER_URL })).toThrow(
      "Take SUPPLIER_URL away",
    );
  expect(readConfig(settings).guests).toBeUndefined();
});
