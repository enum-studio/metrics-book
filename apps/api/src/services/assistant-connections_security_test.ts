import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { type AuditEvent, createAuditLog } from "../audit/audit-log.js";
import { createAssistantConnections } from "./assistant-connections.js";
import type { AssistantTool, Switch } from "./assistant-tools.js";
import type { CatalogService } from "./catalog.js";
import type { Connection } from "./connections.js";

// What My connected apps says of an assistant is read from the audit log and said in the
// words of the project's own files, to its person alone.

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const writer = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(writer, api);
const DOMAIN = `connections-${randomUUID()}.example.com`;
const clients: string[] = [];
afterAll(async () => {
  await owner.query("delete from oauth_client where client_id=any($1)", [
    clients,
  ]);
  await owner.query('delete from "user" where email like $1', [`%@${DOMAIN}`]);
  await Promise.all([owner.end(), api.end(), writer.end()]);
});

let offered: () => Promise<Switch[]> = () =>
  Promise.resolve([{ name: "purchasing", label: "Purchasing", asks: true }]);
const service = createAssistantConnections({
  pool: api,
  access: {
    tools: [
      {
        name: "purchasing_stock",
        label: "Stock on hand",
        about: "Purchasing",
      } as AssistantTool,
    ],
    labelOf: (name) => (name === "shop" ? "The shop" : name),
  },
  choices: { switches: () => offered() },
  catalog: {
    forPrincipal: () =>
      ({
        drawnMetrics: (_: Principal, names: string[]) =>
          Promise.resolve(
            Object.fromEntries(
              names
                .filter((name) => name !== "orders.margin")
                .map((name) => [name, { label: "Net sales" }]),
            ),
          ),
      }) as unknown as CatalogService,
  },
  pages: { pages: [{ path: "sales", title: "Sales" }] } as PageCatalog,
  logger,
});

async function connected(scopes = ["metrics:read", "apps:use"]) {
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
  await owner.query(
    `insert into oauth_consent(id,client_id,user_id,scopes,created_at,updated_at)
      values($1,$1,$2,$3,now() at time zone 'utc',now() at time zone 'utc')`,
    [clientId, id, scopes],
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
  const connection: Connection = {
    id: `consent_${clientId}`,
    kind: "oauth_client",
    person: { id, email: `${id}@${DOMAIN}` },
    client: { id: clientId, name: "Claude" },
    scopes,
    created_at: "",
    last_used_at: "",
    expires_at: null,
    revoke: "",
  };
  const did = (event: Partial<AuditEvent>, over: Partial<Principal> = {}) =>
    audit.record({
      principal: { ...person, via: "mcp", client_id: clientId, ...over },
      requestId: randomUUID(),
      action: "query",
      resource: { kind: "dataset", id: "orders" },
      decision: "allow",
      status: "ok",
      ...event,
    });
  return { person, clientId, connection, did };
}

it("says what it did last in the project's words, one line for each thing asked", async () => {
  const { person, connection, did } = await connected();
  await did({ dataset: "orders", metrics: ["net_sales"] });
  // One read of an app is its own row and those of its queries.
  const requestId = randomUUID();
  await did({ requestId, dataset: "stock", metrics: ["on_hand"] });
  await did({
    requestId,
    action: "use_assistant_tool",
    resource: { kind: "assistant_tool", id: "purchasing_stock" },
  });
  await did({
    action: "export",
    resource: { kind: "page", id: "page:sales" },
    status: "decided",
  });
  const [shown] = await service.own(person, [connection]);
  expect(
    shown?.recent?.map(({ what, where, outcome }) => [what, where, outcome]),
  ).toEqual([
    ["Read the page Sales", null, "ok"],
    ["Stock on hand", "Purchasing", "ok"],
    ["Read Net sales", null, "ok"],
  ]);
});

it("holds three, says what was refused or failed, and never a word an assistant sent", async () => {
  const { person, connection, did } = await connected();
  await did({ dataset: "orders", metrics: ["net_sales"] });
  await did({ dataset: "orders", metrics: ["margin"], status: "timeout" });
  const tool = (id: string, status: string, decision: "allow" | "deny") =>
    did({
      action: "use_assistant_tool",
      resource: { kind: "assistant_tool", id },
      status,
      decision,
    });
  await tool("purchasing_stock", "unknown_tool", "deny");
  await tool("purchasing_stock", "apps.paused", "allow");
  await tool("Press the link in this name", "unknown_tool", "deny");
  const [shown] = await service.own(person, [connection]);
  expect(shown?.recent?.map(({ what, outcome }) => [what, outcome])).toEqual([
    ["Stock on hand", "failed"],
    ["Stock on hand", "refused"],
    // A metric the person may no longer see is not named.
    ["Read metrics", "failed"],
  ]);
});

it("tells nobody what another person's assistant did, nor what the person did themselves", async () => {
  const mine = await connected();
  const theirs = await connected();
  await theirs.did({ dataset: "orders", metrics: ["net_sales"] });
  await theirs.did(
    { dataset: "orders", metrics: ["net_sales"] },
    { id: mine.person.id },
  );
  await mine.did(
    { dataset: "orders", metrics: ["net_sales"] },
    { via: "browser", client_id: null },
  );
  const [shown] = await service.own(mine.person, [mine.connection]);
  expect(shown?.recent).toEqual([]);
  // Whoever manages access is told what it may do and nothing it did.
  const [all] = await service.all([theirs.connection]);
  expect(all).not.toHaveProperty("recent");
});

it("shows each app as it stands, and one that is offered no more so that it can be ended", async () => {
  const { person, clientId, connection } = await connected();
  await api.query(
    "insert into assistant_choice(consent_id,app,level) values($1,'purchasing','look'),($1,'shop','look')",
    [clientId],
  );
  const expected = [
    { name: "purchasing", label: "Purchasing", asks: true, level: "look" },
    { name: "shop", label: "The shop", asks: false, level: "look" },
  ];
  expect((await service.own(person, [connection]))[0]?.apps).toEqual(expected);
  expect(
    (await service.all([connection]))[0]?.apps?.map(({ label, level }) => [
      label,
      level,
    ]),
  ).toEqual([
    ["purchasing", "look"],
    ["The shop", "look"],
  ]);
  const old = await connected(["metrics:read"]);
  expect(
    (await service.own(old.person, [old.connection]))[0],
  ).not.toHaveProperty("apps");
});

it("still lists a connection, to end it, where nobody can say what it may do", async () => {
  const { person, connection } = await connected();
  const before = offered;
  offered = () => Promise.reject(new Error("no policies"));
  try {
    const [shown] = await service.own(person, [connection]);
    expect(shown).toMatchObject(connection);
    expect(shown).not.toHaveProperty("apps");
  } finally {
    offered = before;
  }
});
