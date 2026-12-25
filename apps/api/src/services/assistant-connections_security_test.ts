import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeEach, expect, it } from "vitest";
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

const tool = (name: string, label: string) =>
  ({ name, label, about: "Purchasing" }) as AssistantTool;
/** The tools this person has no right to today, and how often that was asked. */
let withheld: string[] = [];
let asked = 0;
let rights: () => Promise<void>;
/** The pages they may open today. */
let open: string[];
let pageRights: () => Promise<void>;
beforeEach(() => {
  withheld = [];
  asked = 0;
  rights = () => Promise.resolve();
  open = ["sales", "margin"];
  pageRights = () => Promise.resolve();
  said = null;
});
/** Whether the person may still do what was asked for. */
let said: "person" | "file" | "ceiling" | "choice" | null = null;
let offered: () => Promise<Switch[]> = () =>
  Promise.resolve([{ name: "purchasing", label: "Purchasing", asks: true }]);
const service = createAssistantConnections({
  pool: api,
  access: {
    tools: [
      tool("purchasing_stock", "Stock on hand"),
      tool("purchasing_cost", "Stock cost"),
    ],
    labelOf: (name) => (name === "shop" ? "The shop" : name),
    verdicts: async (_, tools) => {
      asked += 1;
      await rights();
      return tools.map(({ name }) =>
        withheld.includes(name) ? "person" : null,
      );
    },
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
  pages: {
    pages: [
      { path: "sales", title: "Sales" },
      { path: "margin", title: "Margin by supplier" },
    ],
    actions: [
      { name: "approve_order", label: "Approve purchase order" },
    ] as PageCatalog["actions"],
    apps: [{ name: "purchasing" }],
    connections: [{ name: "shop" }],
  } as unknown as PageCatalog,
  requests: {
    standings: (_, rows) =>
      Promise.resolve(
        new Map(
          rows.map(({ id, entity_key: key }) => [
            id,
            {
              by: said,
              theirs: key !== "PO-9",
              key: key === "PO-9" ? null : key,
            },
          ]),
        ),
      ),
  },
  openPages: async (_, paths) => {
    await pageRights();
    return new Set(paths.filter((path) => open.includes(path)));
  },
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

const called = (
  id: string,
  status = "ok",
  refusedBy?: string,
): Partial<AuditEvent> => ({
  action: "use_assistant_tool",
  resource: { kind: "assistant_tool", id },
  status,
  decision: status === "unknown_tool" ? "deny" : "allow",
  assistantTool: {
    level: "look",
    ...(refusedBy !== undefined && { refused_by: refusedBy }),
  },
});
const readPage = (path: string): Partial<AuditEvent> => ({
  action: "export",
  resource: { kind: "page", id: `page:${path}` },
  status: "decided",
});
const linesOf = async ({
  person,
  connection,
}: Awaited<ReturnType<typeof connected>>) =>
  (await service.own(person, [connection]))[0]?.recent?.map(
    ({ what, where, outcome }) => [what, where, outcome],
  );

it("tells nothing of a call that the person or the file refused, and tells one their choice refused", async () => {
  const held = await connected();
  await held.did(called("purchasing_cost", "unknown_tool", "person"));
  await held.did(called("purchasing_cost", "unknown_tool", "file"));
  expect(await linesOf(held)).toEqual([]);
  await held.did(called("purchasing_stock", "unknown_tool", "choice"));
  await held.did(called("purchasing_cost", "unknown_tool", "person"));
  expect(await linesOf(held)).toEqual([
    ["Stock on hand", "Purchasing", "refused"],
  ]);
});

it("names no app or page the person may not use today, whatever they could when it was used", async () => {
  const held = await connected();
  await held.did(called("purchasing_cost"));
  await held.did(called("purchasing_stock"));
  await held.did(readPage("margin"));
  expect(await linesOf(held)).toEqual([
    ["Read the page Margin by supplier", null, "ok"],
    ["Stock on hand", "Purchasing", "ok"],
    ["Stock cost", "Purchasing", "ok"],
  ]);
  // All the names on the page are asked about at once.
  expect(asked).toBe(1);
  withheld = ["purchasing_cost"];
  open = ["sales"];
  expect(await linesOf(held)).toEqual([
    ["Read a page", null, "ok"],
    ["Stock on hand", "Purchasing", "ok"],
    ["Used an app", null, "ok"],
  ]);
});

it("names nothing where nobody can say what the person may use", async () => {
  const held = await connected();
  await held.did(called("purchasing_stock"));
  await held.did(readPage("sales"));
  const down = () => Promise.reject(new Error("no policies"));
  rights = down;
  pageRights = down;
  expect(await linesOf(held)).toEqual([
    ["Read a page", null, "ok"],
    ["Used an app", null, "ok"],
  ]);
});

it("finds what it did behind any number of names it made up", async () => {
  const held = await connected();
  await held.did(called("purchasing_stock"));
  for (let each = 0; each < 60; each += 1)
    await held.did(called(`(invalid name) ${String(each)}`, "unknown_tool"));
  for (let each = 0; each < 60; each += 1)
    await held.did(called("purchasing_cost", "unknown_tool", "person"));
  expect(await linesOf(held)).toEqual([["Stock on hand", "Purchasing", "ok"]]);
});

it("says that it made an alert or asked a question, and nothing of what was written", async () => {
  const held = await connected();
  const made = (
    kind: string,
    action: string,
    over: Partial<AuditEvent> = {},
  ): Partial<AuditEvent> => ({
    action,
    resource: { kind, id: "orders.margin" },
    ...over,
  });
  await held.did(made("question", "create"));
  await held.did(
    made("personal_alert", "create", {
      decision: "deny",
      status: "alerts.scope_required",
    }),
  );
  await held.did(made("personal_alert", "remove"));
  // Not what it made: a list, and the same word on another thing.
  await held.did(made("personal_alert", "list"));
  await held.did(made("saved_item", "create"));
  expect(await linesOf(held)).toEqual([
    ["Removed an alert", null, "ok"],
    ["Made an alert", null, "refused"],
    ["Asked a question", null, "ok"],
  ]);
});

it("tells what it asked for and how that stands, only of a row the person may see today", async () => {
  const held = await connected();
  const requested = async (key: string, state: string, by = held) => {
    const id = randomUUID();
    const waits = state === "waiting";
    await owner.query(
      `insert into assistant_request(id,person_id,client_id,door,action,level,entity_key,body,body_digest,shown,request_id,state,expires_at,answered_at)
         values($1,$2,$3,'assistant','approve_order','ask',$4,$5,$6,$5,$1,$7,clock_timestamp()+interval '1 day',$8)`,
      [
        id,
        by.person.id,
        by.clientId,
        key,
        waits ? "{}" : null,
        "0".repeat(64),
        state,
        waits ? null : new Date(),
      ],
    );
    await held.did({
      action: "ask_person",
      resource: { kind: "assistant_request", id },
      status: "asked",
    });
    return id;
  };
  const waiting = await requested("PO-1042", "waiting");
  const declined = await requested("PO-1038", "declined");
  await requested("PO-9", "approved");
  const recent = async () =>
    (await service.own(held.person, [held.connection]))[0]?.recent?.map(
      ({ what, outcome, request }) => [what, outcome, request],
    );
  const known = [
    [
      "Asked to approve purchase order PO-1038",
      "ok",
      { id: declined, state: "declined" },
    ],
    [
      "Asked to approve purchase order PO-1042",
      "ok",
      { id: waiting, state: "waiting" },
    ],
  ];
  expect(await recent()).toEqual([["Used an app", "ok", undefined], ...known]);
  said = "person";
  expect(await recent()).toEqual(
    Array.from({ length: 3 }, () => ["Used an app", "ok", undefined]),
  );
  // The page of one that waits is closed by any no. One that is over stays the person's.
  for (const by of ["file", "ceiling", "choice"] as const) {
    said = by;
    expect(await recent()).toEqual([
      ["Used an app", "ok", undefined],
      known[0],
      ["Used an app", "ok", undefined],
    ]);
  }
  said = null;
  // Another person's request by its id is not told, whatever a row says.
  await owner.query(
    "delete from audit_event where resource_kind='assistant_request'",
  );
  await requested("PO-1042", "waiting", await connected());
  expect(await recent()).toEqual([["Used an app", "ok", undefined]]);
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

it("shows each app as it stands, one that is offered no more so that it can be ended, and none that is gone", async () => {
  const { person, clientId, connection } = await connected();
  await api.query(
    // The project had an app payroll once.
    "insert into assistant_choice(consent_id,app,level) values($1,'purchasing','look'),($1,'shop','look'),($1,'payroll','look')",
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
