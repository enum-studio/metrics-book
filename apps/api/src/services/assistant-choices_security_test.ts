import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeEach, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { grantTimes } from "../../test/grant-times.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import {
  choicesOf,
  createAssistantChoices,
  forgetGoneApps,
} from "./assistant-choices.js";
import type { AssistantLevel, Switch } from "./assistant-tools.js";
import { createConnections, endEverything } from "./connections.js";
import { createOwnActions } from "./admin-action.js";
import { ServiceError } from "./service-error.js";

// What a person lets an assistant do is theirs alone to change, from their own browser,
// and ends with the connection, however that ends.

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const writer = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(writer, api);
const DOMAIN = `choices-${randomUUID()}.example.com`;
const clients: string[] = [];
afterAll(async () => {
  await owner.query("delete from oauth_client where client_id=any($1)", [
    clients,
  ]);
  await owner.query('delete from "user" where email like $1', [`%@${DOMAIN}`]);
  await Promise.all([owner.end(), api.end(), writer.end()]);
});

let offered: Switch[];
const choices = createAssistantChoices({
  pool: api,
  audit,
  access: {
    tools: [],
    labelOf: (name) => name,
    verdicts: () => Promise.resolve([]),
    switches: () => Promise.resolve(offered),
  },
});
beforeEach(() => {
  offered = [
    { name: "purchasing", label: "Purchasing", asks: true },
    { name: "shop", label: "The shop", asks: false },
  ];
});

const SCOPES = ["metrics:read", "offline_access", "apps:use"];
/** A client this person said yes to, by its id; the consent's own id stands apart. */
async function consent(personId: string, clientId: string, scopes = SCOPES) {
  const id = randomUUID().replaceAll("-", "");
  await owner.query(
    `insert into oauth_consent(id,client_id,user_id,scopes,created_at,updated_at)
      values($1,$2,$3,$4,now() at time zone 'utc',now() at time zone 'utc')`,
    [id, clientId, personId, scopes],
  );
  return `consent_${id}`;
}
async function connected(scopes = SCOPES) {
  const id = randomUUID();
  const clientId = `assistant_${randomUUID()}`;
  clients.push(clientId);
  await owner.query(
    `insert into "user"(id,name,email,provider) values($1,'Someone',$2,'dev')`,
    [id, `${id}@${DOMAIN}`],
  );
  await owner.query(
    "insert into oauth_client(id,client_id,redirect_uris,scopes) values($1,$1,'{}',$2)",
    [clientId, scopes],
  );
  const person: Principal = {
    kind: "person",
    id,
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: randomUUID() },
  };
  return { person, clientId, connection: await consent(id, clientId, scopes) };
}
const stored = async (person: Principal, clientId: string) =>
  Object.fromEntries(
    await choicesOf(api, { personId: person.id, clientId }),
  ) as Record<string, AssistantLevel>;
const code = async (work: Promise<unknown>) => {
  const error: unknown = await work.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  return error instanceof ServiceError
    ? [error.status, error.code]
    : ["answered"];
};
const rowsOf = async (person: Principal) =>
  (
    await owner.query<{ decision: string; status: string; after: unknown }>(
      `select decision,status,after from audit_event
        where principal_id=$1 and action='choose_assistant_apps' order by id`,
      [person.id],
    )
  ).rows;

it("is Off until the person chooses, and counts from the next question", async () => {
  const { person, clientId, connection } = await connected();
  expect(await stored(person, clientId)).toEqual({});
  await choices.change(person, randomUUID(), connection, "purchasing", "ask");
  await choices.change(person, randomUUID(), connection, "shop", "look");
  expect(await stored(person, clientId)).toEqual({
    purchasing: "ask",
    shop: "look",
  });
  await choices.change(person, randomUUID(), connection, "purchasing", "off");
  expect(await stored(person, clientId)).toEqual({ shop: "look" });
  // It is this person's and this client's, and nobody else's.
  const other = await connected();
  expect(await stored(other.person, clientId)).toEqual({});
  expect(await stored(person, other.clientId)).toEqual({});
});

it("ends with the app it was made for, so a new one of that name starts from Off", async () => {
  const { person, clientId, connection } = await connected();
  offered.push({ name: "@records", label: "Records", asks: true });
  for (const [name, level] of [
    ["purchasing", "ask"],
    ["shop", "look"],
    ["@records", "ask"],
  ] as const)
    await choices.change(person, randomUUID(), connection, name, level);
  // The api starts with a project that has the shop, and no app purchasing any more.
  const gone = await forgetGoneApps(api, {
    connections: [{ name: "shop" }] as never,
  });
  expect(gone.purchasing).toBeGreaterThanOrEqual(1);
  expect(gone).not.toHaveProperty("shop");
  expect(gone).not.toHaveProperty("@records");
  const left = { shop: "look", "@records": "ask" };
  expect(await stored(person, clientId)).toEqual(left);
  // And again with another app by that name.
  await forgetGoneApps(api, {
    apps: [{ name: "purchasing" }] as never,
    connections: [{ name: "shop" }] as never,
  });
  expect(await stored(person, clientId)).toEqual(left);
});

it("writes down every change with what was there before", async () => {
  const { person, clientId, connection } = await connected();
  await choices.change(person, randomUUID(), connection, "shop", "look");
  await choices.answer(
    person,
    randomUUID(),
    clientId,
    new Map([["purchasing", "ask"]]),
  );
  const told = (before: object, after: object) => ({
    assistant_choices: { client: clientId, before, after },
  });
  expect(await rowsOf(person)).toEqual([
    { decision: "allow", status: "decided", after: told({}, { shop: "look" }) },
    { decision: "allow", status: "ok", after: told({}, { shop: "look" }) },
    {
      decision: "allow",
      status: "decided",
      after: told({ shop: "look" }, { purchasing: "ask" }),
    },
    {
      decision: "allow",
      status: "ok",
      after: told({ shop: "look" }, { purchasing: "ask" }),
    },
  ]);
});

it("only takes away what an answer takes away, before the provider is asked", async () => {
  const { person, clientId, connection } = await connected();
  const narrow = (answer: [string, AssistantLevel][]) =>
    choices.narrow(person, randomUUID(), clientId, new Map(answer));
  // Nothing stands, so nothing is given and nothing is written down.
  await narrow([["purchasing", "ask"]]);
  expect(await stored(person, clientId)).toEqual({});
  expect(await rowsOf(person)).toEqual([]);
  await choices.change(person, randomUUID(), connection, "purchasing", "look");
  await choices.change(person, randomUUID(), connection, "shop", "look");
  const before = (await rowsOf(person)).length;
  await narrow([
    ["purchasing", "ask"],
    ["shop", "look"],
  ]);
  expect((await rowsOf(person)).length).toBe(before);
  await narrow([["purchasing", "ask"]]);
  expect(await stored(person, clientId)).toEqual({ purchasing: "look" });
  await narrow([]);
  expect(await stored(person, clientId)).toEqual({});
});

it("is changed by nobody but the person in their own browser", async () => {
  const { person, clientId, connection } = await connected();
  const through = (id: string, via: Principal["via"]): Principal => ({
    ...person,
    via,
    client_id: id,
    scopes: SCOPES,
    connection: {
      kind: "oauth",
      id,
      sessionId: null,
      ...grantTimes(60_000),
    },
  });
  const others: Record<string, Principal> = {
    "the connector itself": through(clientId, "mcp"),
    mb: through("mb-cli", "api"),
    "a declared app": through("app:portal", "api"),
    "a service account's key": {
      kind: "service_account",
      id: "agent",
      roles: ["admin"],
      attributes: {},
      via: "api",
      client_id: null,
      connection: { kind: "api_key", id: randomUUID() },
    },
    "a browser with no session behind it": (() => {
      const bare: Principal = { ...person };
      delete bare.connection;
      return bare;
    })(),
  };
  for (const [who, principal] of Object.entries(others)) {
    expect(
      await code(
        choices.change(principal, randomUUID(), connection, "shop", "look"),
      ),
      who,
    ).toEqual([403, "forbidden"]);
    expect(
      await code(
        choices.answer(
          principal,
          randomUUID(),
          clientId,
          new Map([["purchasing", "ask"]]),
        ),
      ),
      who,
    ).toEqual([403, "forbidden"]);
  }
  expect(await stored(person, clientId)).toEqual({});
  expect(
    new Set((await rowsOf(person)).map(({ decision }) => decision)),
  ).toEqual(new Set(["deny"]));
  // Somebody else's own browser finds no such connection.
  const other = await connected();
  expect(
    await code(
      choices.change(other.person, randomUUID(), connection, "shop", "look"),
    ),
  ).toEqual([404, "connection_not_found"]);
});

it("refuses an app that is not offered and a level it does not have, and stores nothing", async () => {
  const { person, clientId, connection } = await connected();
  for (const [app, level] of [
    ["payroll", "look"],
    ["shop", "ask"],
  ] as const)
    expect(
      await code(choices.change(person, randomUUID(), connection, app, level)),
      app,
    ).toEqual([400, "assistants.choice_refused"]);
  expect(await stored(person, clientId)).toEqual({});
  // What is no longer offered can still be switched off.
  await choices.change(person, randomUUID(), connection, "shop", "look");
  offered = [];
  await choices.change(person, randomUUID(), connection, "shop", "off");
  expect(await stored(person, clientId)).toEqual({});
});

it("has no choices without the scope that says it may", async () => {
  const { person, clientId, connection } = await connected([
    "metrics:read",
    "offline_access",
  ]);
  expect(
    await code(
      choices.change(person, randomUUID(), connection, "shop", "look"),
    ),
  ).toEqual([404, "connection_not_found"]);
  expect(await stored(person, clientId)).toEqual({});
});

it("ends with the connection, and a client connected again starts from Off", async () => {
  const unused = {
    pool: api,
    access: { assignments: [], serviceAccounts: new Map(), apps: new Map() },
    act: createOwnActions(audit),
  } as unknown as Parameters<typeof createConnections>[0];
  const ways: Record<
    string,
    (held: Awaited<ReturnType<typeof connected>>) => Promise<unknown>
  > = {
    "the person disconnects it": ({ person, connection }) =>
      createConnections({ ...unused, ownerId: person.id }).revoke(
        person,
        randomUUID(),
        connection,
      ),
    "they sign out everywhere": ({ person }) =>
      createConnections({ ...unused, ownerId: person.id }).signOut(
        person,
        randomUUID(),
      ),
    "their access ends": async ({ person }) => {
      const db = await api.connect();
      try {
        await db.query("begin");
        await endEverything(db, person.id);
        await db.query("commit");
      } finally {
        db.release();
      }
    },
    "the client is deleted": async ({ clientId }) => {
      await owner.query("delete from oauth_client where client_id=$1", [
        clientId,
      ]);
      await owner.query(
        "insert into oauth_client(id,client_id,redirect_uris,scopes) values($1,$1,'{}',$2)",
        [clientId, SCOPES],
      );
    },
  };
  for (const [way, end] of Object.entries(ways)) {
    const held = await connected();
    const { person, clientId, connection } = held;
    await choices.change(person, randomUUID(), connection, "purchasing", "ask");
    await end(held);
    expect(await stored(person, clientId), way).toEqual({});
    await consent(person.id, clientId);
    expect(await stored(person, clientId), way).toEqual({});
    const { rows } = await owner.query(
      "select 1 from assistant_choice a left join oauth_consent c on c.id=a.consent_id where c.id is null",
    );
    expect(rows, way).toEqual([]);
  }
});

it("goes in the transaction that ends the connection, and stays where that fails", async () => {
  const { person, clientId, connection } = await connected();
  await choices.change(person, randomUUID(), connection, "purchasing", "ask");
  const db = await api.connect();
  try {
    await db.query("begin");
    await endEverything(db, person.id);
    expect(
      (
        await db.query("select 1 from assistant_choice where consent_id=$1", [
          connection.slice("consent_".length),
        ])
      ).rows,
    ).toEqual([]);
    await db.query("rollback");
  } finally {
    db.release();
  }
  expect(await stored(person, clientId)).toEqual({ purchasing: "ask" });
});

it("writes down which client it was about where ending a connection fails", async () => {
  const { person, clientId } = await connected();
  const failing = createAssistantChoices({
    pool: {
      connect: () => Promise.reject(new Error("no database")),
    } as unknown as pg.Pool,
    audit,
    access: {
      tools: [],
      labelOf: (name) => name,
      verdicts: () => Promise.resolve([]),
      switches: () => Promise.resolve(offered),
    },
  });
  expect(await code(failing.end(person, randomUUID(), clientId))).toEqual([
    503,
    "unavailable",
  ]);
  const { rows } = await owner.query<{ status: string; reason: string }>(
    `select status,reason from audit_event
      where principal_id=$1 and action='revoke_connection' order by id`,
    [person.id],
  );
  expect(rows).toEqual([
    { status: "decided", reason: "own_session" },
    { status: "error", reason: `client ${clientId}` },
  ]);
});

it("stores nothing when it cannot be written down", async () => {
  const { person, clientId, connection } = await connected();
  const failing = createAssistantChoices({
    pool: api,
    audit: {
      record: () => Promise.reject(new Error("no audit")),
    },
    access: {
      tools: [],
      labelOf: (name) => name,
      verdicts: () => Promise.resolve([]),
      switches: () => Promise.resolve(offered),
    },
  });
  await expect(
    failing.change(person, randomUUID(), connection, "shop", "look"),
  ).rejects.toThrow();
  expect(await stored(person, clientId)).toEqual({});
});

it("holds no other level and no other name, whoever writes the row", async () => {
  const { connection } = await connected();
  const insert = (app: string, level: string) =>
    api.query(
      "insert into assistant_choice(consent_id,app,level) values($1,$2,$3)",
      [connection.slice("consent_".length), app, level],
    );
  await expect(insert("shop", "run")).rejects.toMatchObject({
    constraint: "assistant_choice_level_check",
  });
  await expect(insert("Shop; drop", "look")).rejects.toMatchObject({
    constraint: "assistant_choice_app_check",
  });
  await expect(
    api.query("update assistant_choice set level='ask'"),
  ).rejects.toMatchObject({ code: "42501" });
});
