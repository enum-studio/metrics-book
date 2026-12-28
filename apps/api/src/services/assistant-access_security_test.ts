import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { withheld } from "../../test/assistant-ceiling.js";
import { roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { noLimit } from "../../test/no-limit.js";
import { policiesBefore } from "../../test/policies-before.js";
import { grantTimes } from "../../test/grant-times.js";
import { createAuthorizer } from "../access/authorize.js";
import type { CatalogAction, PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createActionDecision } from "./action-decision.js";
import { createAssistantCalls } from "./assistant-calls.js";
import { createAssistantChoices } from "./assistant-choices.js";
import { createAssistantRights } from "./assistant-rights.js";
import { createAssistantAccess } from "./assistant-tools.js";

// The four that say no to an assistant's tool, with the project's policies in Cerbos and
// the person's choice in Postgres. The same files are served to every person here.

const pages = {
  actions: [
    {
      name: "find_order",
      label: "Find an order",
      roles: ["buyer"],
      does: "read",
      starts_from: "nothing",
      fields: [{ name: "number", type: "text", required: true }],
      target: { connection: "shop", operation: "get_order" },
      assistants: "look",
    },
    {
      name: "find_return",
      label: "Find a return",
      roles: ["buyer"],
      does: "read",
      starts_from: "nothing",
      fields: [],
      target: { connection: "shop", operation: "get_return" },
    },
  ],
  apps: [
    {
      name: "purchasing",
      label: "Purchasing",
      permissions: {
        see_orders: { label: "See orders", roles: ["buyer"], writes: false },
        see_costs: { label: "See costs", roles: ["finance"], writes: false },
      },
      reads: {
        stock: {
          permission: "see_orders",
          metrics: [{ metric: "stock", dataset: "stock" }],
          assistants: "look",
        },
        costs: {
          permission: "see_costs",
          metrics: [{ metric: "cost", dataset: "stock" }],
          assistants: "look",
        },
      },
    },
  ],
  connections: [{ name: "shop", label: "The shop" }],
  record_types: [],
  shell: {},
} as unknown as PageCatalog;

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const writer = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(writer, api);
const DOMAIN = `access-${randomUUID()}.example.com`;
const clients: string[] = [];
afterAll(async () => {
  await owner.query("delete from paused where name='purchasing'");
  await owner.query("delete from oauth_client where client_id=any($1)", [
    clients,
  ]);
  await owner.query('delete from "user" where email like $1', [`%@${DOMAIN}`]);
  await Promise.all([owner.end(), api.end(), writer.end()]);
});

const policies = policiesBefore({
  shipped: {},
  no_actions: {
    "assistant.yaml": withheld('R.attr.action == "find_order"'),
  },
  no_app: { "assistant.yaml": withheld('R.attr.app == "purchasing"') },
  no_asking: { "assistant.yaml": withheld('"buyer" in P.roles', "ask") },
  no_level: { "assistant.yaml": withheld('R.attr.level == "look"') },
});
const by = (
  name: "shipped" | "no_actions" | "no_app" | "no_asking" | "no_level",
) => {
  const authorizer = createAuthorizer(policies.url(name));
  const access = createAssistantAccess({
    authorizer,
    pages,
    decision: createActionDecision({
      pool: api,
      authorizer,
      catalog: { names: () => [], attributes: () => Promise.resolve(null) },
      queries: undefined,
    }),
  });
  return {
    access,
    rights: createAssistantRights({
      pool: api,
      access,
      roles: () => Promise.resolve([{ role: "buyer" }]),
    }),
    choices: createAssistantChoices({ pool: api, audit, access }),
    calls: createAssistantCalls({
      access,
      pool: api,
      audit,
      logger,
      actions: {} as never,
      reads: {} as never,
      requests: {} as never,
      calls: noLimit,
      most: 40,
    }),
  };
};

/** A person with a connector, before they switched anything on. */
async function connected(roles: string[]) {
  const id = randomUUID();
  const clientId = `assistant_${randomUUID()}`;
  clients.push(clientId);
  const scopes = ["metrics:read", "apps:use"];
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
    roles,
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: randomUUID() },
  };
  const assistant: Principal = {
    ...person,
    via: "mcp",
    client_id: clientId,
    scopes,
    connection: {
      kind: "oauth",
      id: clientId,
      sessionId: null,
      ...grantTimes(60_000),
    },
  };
  const choose = (app: string, level: "off" | "look") =>
    by("shipped").choices.change(
      person,
      randomUUID(),
      `consent_${clientId}`,
      app,
      level,
    );
  return { person, assistant, clientId, choose };
}
const TOOLS = [
  "find_order",
  "find_return",
  "purchasing_stock",
  "purchasing_costs",
];
/** What the list holds, once each call was found to say the same. */
async function has(
  calls: ReturnType<typeof by>["calls"],
  assistant: Principal,
) {
  const listed = (await calls.list(assistant, randomUUID())).map(
    ({ name }) => name,
  );
  for (const name of TOOLS)
    expect(
      (await calls.open(assistant, randomUUID(), name)) !== null,
      name,
    ).toBe(listed.includes(name));
  return listed;
}
const refusedBy = async ({ id }: Principal, tool: string) =>
  (
    await owner.query<{ by: string }>(
      `select after#>>'{assistant_tool,refused_by}' as by from audit_event
        where principal_id=$1 and resource_id=$2 and action='use_assistant_tool'
          and decision='deny' order by id desc limit 1`,
      [id, tool],
    )
  ).rows[0]?.by;

describe("a tool is there while all four say yes", () => {
  it("nothing before the person chose, and what they chose after", async () => {
    const { assistant, choose } = await connected(["buyer"]);
    const { calls } = by("shipped");
    expect(await has(calls, assistant)).toEqual([]);
    expect(await refusedBy(assistant, "find_order")).toBe("choice");
    await choose("shop", "look");
    expect(await has(calls, assistant)).toEqual(["find_order"]);
    await choose("purchasing", "look");
    expect(await has(calls, assistant)).toEqual([
      "find_order",
      "purchasing_stock",
    ]);
    await choose("shop", "off");
    expect(await has(calls, assistant)).toEqual(["purchasing_stock"]);
  });

  it("never what the file does not give, or the person has no right to", async () => {
    const { assistant, choose } = await connected(["buyer"]);
    const { calls } = by("shipped");
    await choose("shop", "look");
    await choose("purchasing", "look");
    expect(await has(calls, assistant)).not.toContain("find_return");
    expect(await refusedBy(assistant, "find_return")).toBe("file");
    expect(await refusedBy(assistant, "purchasing_costs")).toBe("person");
    // The same connection, once the person's role is gone.
    const viewer = { ...assistant, roles: ["viewer"] };
    expect(await has(calls, viewer)).toEqual([]);
    expect(await refusedBy(assistant, "find_order")).toBe("person");
  });

  it.each([
    ["no_actions", ["purchasing_stock"], "find_order"],
    ["no_app", ["find_order"], "purchasing_stock"],
    ["no_level", [], "purchasing_stock"],
  ] as const)(
    "never what the company withholds from assistants: %s",
    async (rule, left, gone) => {
      const { person, assistant, clientId, choose } = await connected([
        "buyer",
      ]);
      await choose("shop", "look");
      await choose("purchasing", "look");
      const { calls, choices } = by(rule);
      expect(await has(calls, assistant)).toEqual(left);
      expect(await refusedBy(assistant, gone)).toBe("ceiling");
      // Nor is it offered on the page where the person chooses.
      const offered = (await choices.offered(person, clientId)).map(
        ({ name }) => name,
      );
      expect(offered).toEqual(
        left.map((name) => (name === "find_order" ? "shop" : "purchasing")),
      );
    },
  );

  it("nothing of an app that is paused, from the next question on", async () => {
    const { assistant, choose } = await connected(["buyer"]);
    const { calls } = by("shipped");
    await choose("purchasing", "look");
    expect(await has(calls, assistant)).toEqual(["purchasing_stock"]);
    await owner.query(
      "insert into paused(name,paused_by,reason) values('purchasing',$1,'Checking it')",
      [assistant.id],
    );
    expect(await calls.list(assistant, randomUUID())).toEqual([]);
    await owner.query("delete from paused where name='purchasing'");
    expect(await has(calls, assistant)).toEqual(["purchasing_stock"]);
  });

  it("nothing for another client of the same person, nor after a disconnect", async () => {
    const { person, assistant, clientId, choose } = await connected(["buyer"]);
    const { calls } = by("shipped");
    await choose("purchasing", "look");
    const other = await connected(["buyer"]);
    expect(
      await calls.list(
        {
          ...assistant,
          client_id: other.clientId,
        },
        randomUUID(),
      ),
    ).toEqual([]);
    await owner.query(
      "delete from oauth_consent where user_id=$1 and client_id=$2",
      [person.id, clientId],
    );
    expect(await has(calls, assistant)).toEqual([]);
  });

  it.each(["shipped", "no_actions", "no_app", "no_level"] as const)(
    "and an administrator is told of exactly those: %s",
    async (rule) => {
      const { person, assistant, clientId, choose } = await connected([
        "buyer",
      ]);
      await choose("shop", "look");
      const { calls, rights } = by(rule);
      const { connections } = await rights.ofPerson(person);
      expect(connections.map(({ client }) => client.id)).toEqual([clientId]);
      const told = connections[0]?.tools ?? [];
      expect(
        told
          .filter(({ held_back_by }) => held_back_by === null)
          .map(({ tool }) => tool),
      ).toEqual(await has(calls, assistant));
      for (const { tool, held_back_by } of told)
        if (held_back_by !== null)
          expect(await refusedBy(assistant, tool), tool).toBe(held_back_by);
    },
  );
});

it("lets an assistant ask for a change only where the person, the file and the company all allow it", async () => {
  const { assistant } = await connected(["buyer"]);
  const mb: Principal = { ...assistant, via: "api" };
  const cancel = {
    name: "cancel_order",
    label: "Cancel order",
    roles: ["buyer"],
    starts_from: "nothing",
    fields: [],
    target: { connection: "shop", operation: "cancel_order" },
    assistants: "ask",
  } as unknown as CatalogAction;
  const mayAsk = (
    who: Principal,
    action = cancel,
    policy: Parameters<typeof by>[0] = "shipped",
  ) => by(policy).access.mayAsk(who, action);
  expect(await mayAsk(assistant)).toBeNull();
  expect(await mayAsk({ ...assistant, roles: ["viewer"] })).toBe("person");
  expect(await mayAsk(assistant, cancel, "no_asking")).toBe("ceiling");
  expect(await mayAsk(mb, cancel, "no_asking")).toBe("ceiling");
  const unnamed: CatalogAction = { ...cancel, assistants: undefined };
  // Only a connector is held to the file: `mb` has no tools, and its person presses.
  expect(await mayAsk(assistant, unnamed)).toBe("file");
  expect(await mayAsk(assistant, { ...cancel, assistants: "look" })).toBe(
    "file",
  );
  expect(await mayAsk(mb, unnamed)).toBeNull();
});
