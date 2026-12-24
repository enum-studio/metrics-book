import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  operations,
  type OperationAnswer,
  type OperationCall,
  type OperationStore,
} from "./server.js";

const SECRET = Buffer.from("synthetic-signing-key-of-32-byte").toString(
  "base64",
);
const KEY = `whsec_${SECRET}`;
const STACK = "https://metrics.example.com";
const ORIGIN = "https://purchasing.example.com";
const OPERATION = { name: "receive_order", permission: "edit_orders" };
const ID = "0b9f6c1e-3a52-4f0e-9a5d-6c1f2b7e8a10";

let folder: string;
let open: DatabaseSync[];
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "mb-operations-"));
  open = [];
});
afterEach(() => {
  for (const database of open) if (database.isOpen) database.close();
  rmSync(folder, { recursive: true, force: true });
});

/** A store on a file: the ids and what a change writes commit together. */
function sqlite() {
  const database = new DatabaseSync(join(folder, "app.db"));
  open.push(database);
  database.exec(
    "CREATE TABLE IF NOT EXISTS done (id TEXT PRIMARY KEY, answer TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS received (order_id TEXT NOT NULL)",
  );
  const store: OperationStore<DatabaseSync> = {
    once(id, change) {
      database.exec("BEGIN IMMEDIATE");
      try {
        const kept = database
          .prepare("SELECT answer FROM done WHERE id = ?")
          .get(id);
        const answer =
          kept === undefined
            ? change(database)
            : (JSON.parse(String(kept.answer)) as OperationAnswer);
        if (kept === undefined)
          database
            .prepare("INSERT INTO done VALUES (?, ?)")
            .run(id, JSON.stringify(answer));
        database.exec("COMMIT");
        return answer;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const received = () =>
    database.prepare("SELECT order_id FROM received").all().length;
  return { database, store, received };
}

const receive = (call: OperationCall, database: DatabaseSync) => {
  database.prepare("INSERT INTO received VALUES (?)").run(call.key);
  return { body: { received: call.key, by: call.person.id } };
};

const envelope = (changed: Record<string, unknown> = {}) => ({
  contract: "trial-1",
  stack: STACK,
  origin: ORIGIN,
  operation: OPERATION.name,
  permission: OPERATION.permission,
  id: ID,
  person: { id: "person-1", attributes: { markets: ["DK"] } },
  key: "PO-1042",
  fields: { comment: "All boxes" },
  ...changed,
});

const now = () => Math.floor(Date.now() / 1000);
const sign = (content: string, secret = SECRET) =>
  `v1,${createHmac("sha256", Buffer.from(secret, "base64")).update(content).digest("base64")}`;

/** A request signed as the contract says, with any part of it changed after. */
function signed({
  body = JSON.stringify(envelope()),
  id = ID,
  at = now(),
  secret = SECRET,
  signature,
  sent,
  method = "POST",
}: {
  body?: string;
  id?: string;
  at?: number;
  secret?: string;
  signature?: string;
  /** The body as it arrives, where it was changed on the way. */
  sent?: string;
  method?: string;
} = {}) {
  return new Request(`${ORIGIN}/metrics-book/operations/receive_order`, {
    method,
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": String(at),
      "webhook-signature":
        signature ?? sign(`${id}.${String(at)}.${body}`, secret),
    },
    ...(method === "POST" && { body: sent ?? body }),
  });
}

const app = (store: OperationStore<DatabaseSync>, key: string | undefined) =>
  operations({ key, stack: STACK, origin: ORIGIN, store });

it("carries out a signed call, with what was signed", async () => {
  const { store, received } = sqlite();
  let seen: OperationCall | undefined;
  const answer = await app(store, KEY)(
    signed(),
    OPERATION,
    (call, database) => {
      seen = call;
      return receive(call, database);
    },
  );
  expect(answer.status).toBe(200);
  expect(answer.headers.get("cache-control")).toBe("no-store");
  expect(await answer.json()).toEqual({ received: "PO-1042", by: "person-1" });
  expect(seen).toEqual({
    id: ID,
    person: { id: "person-1", attributes: { markets: ["DK"] } },
    key: "PO-1042",
    fields: { comment: "All boxes" },
  });
  expect(received()).toBe(1);
});

it("takes a guest's call only where the app says so, and marks who it is", async () => {
  const { store, received } = sqlite();
  const guest = {
    id: "guest:3f0e",
    name: "Guest",
    guest: true,
    attributes: {},
  };
  const asked = (person: object) =>
    signed({ body: JSON.stringify(envelope({ person })) });
  const refused = await app(store, KEY)(asked(guest), OPERATION, receive);
  expect(refused.status).toBe(400);
  const takes = operations({
    key: KEY,
    stack: STACK,
    origin: ORIGIN,
    store,
    guests: true,
  });
  // The id and the word go together, for a guest and for a person.
  for (const person of [
    { ...guest, guest: undefined },
    { ...guest, guest: "true" },
    { ...guest, id: "person-1" },
  ])
    expect((await takes(asked(person), OPERATION, receive)).status).toBe(400);
  expect(received()).toBe(0);
  let who: OperationCall["person"] | undefined;
  const answer = await takes(asked(guest), OPERATION, (call, database) => {
    who = call.person;
    return receive(call, database);
  });
  expect(answer.status).toBe(200);
  expect(who).toEqual({ id: "guest:3f0e", attributes: {}, guest: true });
});

it("takes one good signature among several", async () => {
  const { store } = sqlite();
  const at = now();
  const body = JSON.stringify(envelope());
  const content = `${ID}.${String(at)}.${body}`;
  const other = Buffer.from("another-synthetic-key").toString("base64");
  const answer = await app(store, KEY)(
    signed({
      at,
      body,
      signature: `${sign(content, other)} ${sign(content)}`,
    }),
    OPERATION,
    receive,
  );
  expect(answer.status).toBe(200);
});

it("reads at most five signatures, and hashes nothing of a header with more", async () => {
  const { store, received } = sqlite();
  const at = now();
  const body = JSON.stringify(envelope());
  const good = sign(`${ID}.${String(at)}.${body}`);
  const send = (count: number) =>
    app(store, KEY)(
      signed({
        at,
        body,
        signature: [...Array<string>(count - 1).fill("v1,AAAA"), good].join(
          " ",
        ),
      }),
      OPERATION,
      receive,
    );
  const hashed = vi.spyOn(crypto.subtle, "sign");
  const digested = vi.spyOn(crypto.subtle, "digest");
  expect((await send(6)).status).toBe(401);
  expect(hashed).not.toHaveBeenCalled();
  expect(digested).not.toHaveBeenCalled();
  expect(received()).toBe(0);
  hashed.mockRestore();
  digested.mockRestore();
  expect((await send(5)).status).toBe(200);
});

it("refuses a forged, moved in time or unsigned call, and changes nothing", async () => {
  const { store, received } = sqlite();
  const forged = Buffer.from("another-synthetic-key").toString("base64");
  const refused = [
    signed({ secret: forged }),
    signed({ signature: "v1,AAAA" }),
    signed({ signature: "" }),
    signed({ sent: JSON.stringify(envelope({ key: "PO-9999" })) }),
    signed({ at: now() - 301 }),
    signed({ at: now() + 310 }),
  ];
  // The id and the time are part of what is signed.
  const at = now();
  const body = JSON.stringify(envelope());
  const signature = sign(`${ID}.${String(at)}.${body}`);
  refused.push(signed({ at: at - 1, body, signature }));
  refused.push(signed({ id: "another-id", at, body, signature }));
  for (const request of refused)
    expect((await app(store, KEY)(request, OPERATION, receive)).status).toBe(
      401,
    );
  for (const key of [undefined, ""])
    expect((await app(store, key)(signed(), OPERATION, receive)).status).toBe(
      401,
    );
  expect(received()).toBe(0);
});

it("refuses a signed call for anything else, and repeats nothing sent", async () => {
  const { store, received } = sqlite();
  const moved = [
    { contract: "trial-2" },
    { stack: "https://other.example.com" },
    { origin: "https://other.example.com" },
    { operation: "approve_order" },
    { permission: "see_orders" },
    { id: "another-id" },
    { person: { id: "", attributes: {} } },
    { person: { id: "person-1", attributes: { markets: "DK" } } },
    { key: "" },
    { key: 1042 },
    { fields: ["All boxes"] },
  ].map((changed) => JSON.stringify(envelope(changed)));
  for (const body of [...moved, "not json", "null"]) {
    const answer = await app(store, KEY)(signed({ body }), OPERATION, receive);
    expect(answer.status).toBe(400);
    expect(await answer.text()).not.toMatch(/PO-1042|other|All boxes/u);
  }
  const large = JSON.stringify(
    envelope({ fields: { comment: "x".repeat(32 * 1024) } }),
  );
  expect(
    (await app(store, KEY)(signed({ body: large }), OPERATION, receive)).status,
  ).toBe(413);
  expect(
    (await app(store, KEY)(signed({ method: "GET" }), OPERATION, receive))
      .status,
  ).toBe(405);
  expect(received()).toBe(0);
});

it("answers a repeat without a second change, also after the store opens again", async () => {
  const first = sqlite();
  const request = () => signed();
  const answered = await app(first.store, KEY)(request(), OPERATION, receive);
  const said: unknown = await answered.json();
  const again = await app(first.store, KEY)(request(), OPERATION, receive);
  expect(again.status).toBe(200);
  expect(await again.json()).toEqual(said);
  expect(first.received()).toBe(1);
  first.database.close();

  const second = sqlite();
  const later = await app(second.store, KEY)(request(), OPERATION, receive);
  expect(await later.json()).toEqual(said);
  expect(second.received()).toBe(1);
});

it("records nothing of a change that throws, and keeps a refusal", async () => {
  const { store, received } = sqlite();
  const operation = app(store, KEY);
  await expect(
    operation(signed(), OPERATION, (call, database) => {
      receive(call, database);
      throw new Error("the warehouse door is shut");
    }),
  ).rejects.toThrow("door is shut");
  expect(received()).toBe(0);
  const no = () => ({ status: 409, body: { message: "Closed" } });
  expect((await operation(signed(), OPERATION, no)).status).toBe(409);
  // The same send again is the same refusal.
  expect((await operation(signed(), OPERATION, receive)).status).toBe(409);
  expect(received()).toBe(0);
});

it("says at start that a key is not one", () => {
  const { store } = sqlite();
  expect(() => app(store, "not-a-signing-key")).toThrow("whsec_");
});

/** The body and the signature the sender's own functions made (Python). */
const VECTOR = JSON.parse(
  readFileSync(
    new URL(
      "../../../stack/tests/fixtures/app_operation_vector.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as Record<
  | "secret"
  | "stack"
  | "origin"
  | "operation"
  | "permission"
  | "path"
  | "id"
  | "person"
  | "object"
  | "body"
  | "signature",
  string
> & { timestamp: number };

it("accepts what Metrics Book sends, byte for byte", async () => {
  vi.useFakeTimers({ now: VECTOR.timestamp * 1000, toFake: ["Date"] });
  try {
    const { store, received } = sqlite();
    const operation = operations({
      key: `whsec_${Buffer.from(VECTOR.secret).toString("base64")}`,
      stack: VECTOR.stack,
      origin: VECTOR.origin,
      store,
    });
    const answer = await operation(
      new Request(`${VECTOR.origin}${VECTOR.path}`, {
        method: "POST",
        headers: {
          "webhook-id": VECTOR.id,
          "webhook-timestamp": String(VECTOR.timestamp),
          "webhook-signature": VECTOR.signature,
        },
        body: VECTOR.body,
      }),
      { name: VECTOR.operation, permission: VECTOR.permission },
      receive,
    );
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({
      received: VECTOR.object,
      by: VECTOR.person,
    });
    expect(received()).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});
