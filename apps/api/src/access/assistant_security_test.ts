import { globSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import {
  hiddenFromAssistant,
  refuseWithheldFromAssistant,
} from "../services/assistant-alerts.js";
import { createRecordStore } from "../services/record-store.js";
import { createSavedViews } from "../services/saved-views.js";
import { mayRunEach, openPages } from "../services/visibility.js";
import { mayRun } from "./action-decide.js";
import { type Caller, assistantOf } from "./action-question.js";
import { ceilingQuestion, LEVELS, levelOf } from "./assistant-ceiling.js";
import {
  type AccessResource,
  type AttributeValue,
  type Authorizer,
  AuthorizerUnavailable,
  createAuthorizer,
  type Question,
} from "./authorize.js";
import { withDecisionScope } from "./decision-scope.js";
import { askingOf, type CatalogAction } from "./page-catalog.js";
import type { Connection, Principal } from "./principal.js";

// An assistant never has more than its person, and may have less
// (docs/specs/2026-12-23-what-an-assistant-may-do.md). The authorizer alone asks the
// second question, so each way it has of asking Cerbos is held to it here, against a
// server that answers as Cerbos does and says what it was asked.

const SESSION: Connection = { kind: "session", id: "s-1" };
const client = (id: string): Connection => ({
  kind: "oauth",
  id,
  sessionId: "s-1",
  issuedAt: 0,
  expiresAt: 1,
});
const person = (over: Partial<Principal> = {}): Principal => ({
  kind: "person",
  id: "u-1",
  roles: ["viewer"],
  attributes: { markets: ["DK"] },
  via: "browser",
  client_id: null,
  connection: SESSION,
  ...over,
});
const MB: Partial<Principal> = {
  via: "api",
  client_id: "mb-cli",
  connection: client("mb-cli"),
};
const assistant = person(MB);
const sales: AccessResource = {
  kind: "dataset",
  id: "sales",
  attr: { tags: ["domain:sales", "label:shop"], domain: "sales" },
};

type Asked = {
  principal: { id: string; roles: string[]; attr?: Record<string, unknown> };
  kind: string;
  id: string;
  attr: Record<string, AttributeValue>;
  action: string;
};
type Answer = "yes" | "no" | "nothing" | "error";
/** A server in Cerbos's place: `decide` answers each question, and all are kept. */
async function cerbos(
  decide: (asked: Asked) => Answer,
  options: Parameters<typeof createAuthorizer>[1] = { sharedMaxAgeMs: 0 },
) {
  const trips: Asked[][] = [];
  const plans: Asked[] = [];
  const server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        requestId: string;
        principal: Asked["principal"];
        actions?: string[];
        action?: string;
        resource?: { kind: string; attr?: Asked["attr"] };
        resources?: {
          resource: { kind: string; id: string; attr?: Asked["attr"] };
          actions: string[];
        }[];
      };
      const { principal, requestId, resource } = body;
      const answer = (status: number, said: unknown) =>
        outgoing
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(said));
      if (resource !== undefined) {
        const action = body.actions?.[0] ?? body.action ?? "";
        const asked = {
          principal,
          kind: resource.kind,
          id: "",
          attr: resource.attr ?? {},
          action,
        };
        plans.push(asked);
        const said = decide(asked);
        if (said === "error") return answer(500, {});
        return answer(200, {
          requestId,
          action,
          actions: [action],
          resourceKind: resource.kind,
          policyVersion: "default",
          filter:
            said === "nothing"
              ? {
                  kind: "KIND_CONDITIONAL",
                  condition: {
                    expression: {
                      operator: "eq",
                      operands: [
                        { variable: "request.resource.attr.does" },
                        { value: "delete" },
                      ],
                    },
                  },
                }
              : {
                  kind:
                    said === "yes"
                      ? "KIND_ALWAYS_ALLOWED"
                      : "KIND_ALWAYS_DENIED",
                },
        });
      }
      const trip: Asked[] = [];
      const results = (body.resources ?? []).map((each) => ({
        resource: { ...each.resource, policyVersion: "default", scope: "" },
        actions: Object.fromEntries(
          each.actions.flatMap((action) => {
            const asked = {
              principal,
              ...each.resource,
              attr: each.resource.attr ?? {},
              action,
            };
            trip.push(asked);
            const said = decide(asked);
            if (said === "nothing") return [];
            return [
              [
                action,
                said === "error"
                  ? "error"
                  : said === "yes"
                    ? "EFFECT_ALLOW"
                    : "EFFECT_DENY",
              ],
            ];
          }),
        ),
      }));
      trips.push(trip);
      if (
        results.some(({ actions }) => Object.values(actions).includes("error"))
      )
        return answer(500, {});
      return answer(200, { requestId, results });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("no port");
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  });
  const authorizer = createAuthorizer(
    new URL(`http://127.0.0.1:${String(address.port)}`),
    options,
  );
  return { authorizer, trips, plans };
}

/** The second half of a question, answered this way, and yes to every first. */
const below = (said: Answer) => (asked: Asked) =>
  asked.kind === "assistant" ? said : "yes";
const signal = () => AbortSignal.timeout(5000);

/**
 * Each way the authorizer has of asking, once. It is held to the methods the
 * authorizer has, so a new one is not left out.
 */
const WAYS: Record<
  // `forAssistant` asks Cerbos nothing: it only says which callers are asked twice.
  Exclude<keyof Authorizer, "sharedReadsMore" | "forAssistant">,
  Record<string, (from: Authorizer, who: Principal) => Promise<boolean>>
> = {
  authorize: {
    "outside a request": async (from, who) =>
      (await from.authorize(who, "query", [sales]))[0] === true,
    "in a request": async (from, who) =>
      (
        await withDecisionScope(() => from.authorize(who, "query", [sales]))
      )[0] === true,
    "for a sync": async (from, who) =>
      (await from.authorize(who, "query", [sales], { signal: signal() }))[0] ===
      true,
  },
  decide: {
    "one decision": async (from, who) =>
      (await from.decide?.(who, "query", sales))?.allowed === true,
  },
  ask: {
    "a question put together elsewhere": async (from, who) =>
      (await from.ask?.(question(who)))?.allowed === true,
  },
  plan: {
    "an open question": async (from, who) =>
      (await from.plan?.(question(who)))?.kind === "allowed",
  },
  hasAdminPermission: {
    "any admin right": (from, who) =>
      from.hasAdminPermission(who, ["read_access", "manage_access"]),
  },
};
const question = (who: Principal) => ({
  principal: {
    id: who.id,
    roles: who.roles,
    attr: { principal_kind: who.kind, via: who.via },
  },
  resource: {
    kind: "action" as const,
    id: "refund",
    policyVersion: "refund",
    attr: { name: "refund", does: "update", target_kind: "connection" },
  },
  action: "submit",
  asked_by: who,
});
const ways = Object.values(WAYS).flatMap((each) =>
  Object.entries(each).map(([name, ask]) => ({ name, ask })),
);

it("knows every way the authorizer asks", async () => {
  const { authorizer } = await cerbos(() => "yes");
  const methods = Object.entries(authorizer)
    .filter(([, value]) => typeof value === "function")
    // It asks Cerbos nothing.
    .map(([name]) => name)
    .filter((name) => name !== "forAssistant");
  expect(Object.keys(WAYS).sort()).toEqual(methods.sort());
});

it.each(ways)("asks twice for an assistant: $name", async ({ ask }) => {
  const open = await cerbos(() => "yes");
  expect(await ask(open.authorizer, assistant)).toBe(true);
  const all = [...open.trips.flat(), ...open.plans];
  const things = all.filter(({ kind }) => kind !== "assistant");
  const second = all.filter(({ kind }) => kind === "assistant");
  expect(second).toHaveLength(things.length);
  for (const each of second)
    expect(Object.keys(each.attr).sort()).toEqual([
      "action",
      "app",
      "client",
      "does",
      "kind",
      "level",
      "name",
      "tags",
    ]);
  // The same person asks both, with the same roles and values.
  const [first] = all;
  for (const { principal } of all) expect(principal).toEqual(first?.principal);
  const closed = await cerbos(below("no"));
  expect(await ask(closed.authorizer, assistant)).toBe(false);
});

it.each(ways)(
  "gives an assistant no more than its person: $name",
  async ({ ask }) => {
    const { authorizer } = await cerbos((asked) =>
      asked.kind === "assistant" ? "yes" : "no",
    );
    expect(await ask(authorizer, assistant)).toBe(false);
  },
);

it.each(ways)("refuses where either half fails: $name", async ({ ask }) => {
  for (const half of ["assistant", "thing"]) {
    const { authorizer } = await cerbos((asked) =>
      (asked.kind === "assistant") === (half === "assistant") ? "error" : "yes",
    );
    await expect(ask(authorizer, assistant)).rejects.toBeInstanceOf(
      AuthorizerUnavailable,
    );
  }
});

it.each(ways.filter(({ name }) => name !== "an open question"))(
  "refuses where Cerbos leaves the second half out: $name",
  async ({ ask }) => {
    const { authorizer } = await cerbos(below("nothing"));
    await expect(ask(authorizer, assistant)).rejects.toBeInstanceOf(
      AuthorizerUnavailable,
    );
  },
);

it("refuses a plan whose ceiling hangs on what is still open", async () => {
  const { authorizer } = await cerbos(below("nothing"));
  expect(await authorizer.plan?.(question(assistant))).toEqual({
    kind: "denied",
  });
});

it.each(ways)(
  "asks nothing more for everybody else: $name",
  async ({ ask }) => {
    for (const who of [
      person(),
      person({
        impersonation: {
          id: "i",
          actor_person_id: "a",
          actor_session_id: "s",
          expires_at: "2027-01-01T00:00:00Z",
        },
      }),
      person({
        kind: "service_account",
        via: "api",
        client_id: "sa:sync",
        connection: { kind: "key_pair", id: "k", expiresAt: 1 },
      }),
      person({
        kind: "anonymous",
        id: "anonymous",
        via: "mcp",
        connection: undefined,
      }),
      person({
        kind: "channel",
        via: "alert_check",
        client_id: "c",
        connection: undefined,
      }),
    ]) {
      const { authorizer, trips, plans } = await cerbos(below("no"));
      expect(await ask(authorizer, who)).toBe(true);
      const asked = [...trips.flat(), ...plans];
      expect(asked.map(({ kind }) => kind)).not.toContain("assistant");
      expect(trips.length).toBeLessThanOrEqual(1);
    }
  },
);

it("asks both halves in one round trip, and more than a check takes in two", async () => {
  const { authorizer, trips } = await cerbos(() => "yes");
  await withDecisionScope(() =>
    authorizer.authorize(assistant, "query", [sales]),
  );
  expect(trips).toHaveLength(1);
  const many = Array.from({ length: 40 }, (_, index) => ({
    ...sales,
    id: `d${String(index)}`,
  }));
  for (const options of [undefined, { signal: signal() }]) {
    trips.length = 0;
    const allowed = await authorizer.authorize(
      assistant,
      "query",
      many,
      options,
    );
    expect(allowed).toEqual(many.map(() => true));
    expect(trips).toHaveLength(2);
    for (const trip of trips) expect(trip.length).toBeLessThanOrEqual(50);
  }
});

it("joins each action's own two answers, and never one's with another's", async () => {
  // They may write the record and not read it; their assistant may read and not ask.
  const { authorizer } = await cerbos((asked) =>
    asked.kind === "assistant"
      ? asked.action === "look"
        ? "yes"
        : "no"
      : asked.action === "write"
        ? "yes"
        : "no",
  );
  const record: AccessResource = { kind: "record_type", id: "notes", attr: {} };
  const both = { record_type: ["read", "write"] };
  expect(await authorizer.authorize(person(), both, [record])).toEqual([true]);
  expect(await authorizer.authorize(assistant, both, [record])).toEqual([
    false,
  ]);
  expect(
    await withDecisionScope(() =>
      authorizer.authorize(assistant, both, [record]),
    ),
  ).toEqual([false]);
});

it.each([
  { first: person(), then: assistant, answers: [true, false] },
  { first: assistant, then: person(), answers: [false, true] },
])(
  "keeps no answer of one for the other: $first.via first",
  async ({ first, then, answers }) => {
    const { authorizer, trips } = await cerbos(below("no"), {
      sharedMaxAgeMs: 10_000,
    });
    const ask = async (who: Principal) =>
      (await authorizer.authorize(who, "query", [sales]))[0];
    // In one request, whose answers both could take.
    await withDecisionScope(async () => {
      expect([await ask(first), await ask(then)]).toEqual(answers);
    });
    // And in later ones, from what earlier requests were told.
    const sent = trips.length;
    for (const [index, who] of [first, then].entries())
      expect(await withDecisionScope(() => ask(who))).toBe(answers[index]);
    expect(trips).toHaveLength(sent);
  },
);

it("says why not in no word of the rules that allowed the person", async () => {
  const { authorizer } = await cerbos(below("no"));
  expect(await authorizer.decide?.(assistant, "query", sales)).toEqual({
    allowed: false,
    outputs: [],
    byAssistantCeiling: true,
  });
});

it("takes a question that does not say who asks for an assistant's", async () => {
  const { authorizer } = await cerbos(below("no"));
  const said = async (via: string | undefined, kind = "person") => {
    const whole: Question = question(person());
    delete whole.asked_by;
    return (
      await authorizer.ask?.({
        ...whole,
        principal: {
          ...whole.principal,
          attr: { principal_kind: kind, ...(via !== undefined && { via }) },
        },
      })
    )?.allowed;
  };
  expect(await said("browser")).toBe(true);
  expect(await said("api", "service_account")).toBe(true);
  for (const via of ["assistant", "cli", "api", undefined])
    expect(await said(via), String(via)).toBe(false);
});

it("says who is an assistant, from the connection behind the request", () => {
  const direct = new Set(["till"]);
  const of = (over: Partial<Caller>) =>
    assistantOf(person(over), direct)?.client ?? null;
  // The person alone.
  expect(of({})).toBeNull();
  // Whom they have given a sign-in to. Only a declared app has a name that is proven.
  expect(of({ via: "mcp", connection: client("c-1") })).toBe("");
  expect(of(MB)).toBe("");
  expect(of({ via: "api", connection: client("c-2") })).toBe("");
  expect(of({ via: "api", connection: { kind: "api_key", id: "k" } })).toBe("");
  expect(of({ via: "api", connection: client("app:portal") })).toBe("portal");
  expect(of({ via: "api", connection: client("app:till") })).toBeNull();
  // A CSV link and an export of theirs come back with the connection that asked.
  expect(of({ via: "download_link", connection: client("c-1") })).toBe("");
  expect(
    of({ via: "download_link", connection: client("app:till") }),
  ).toBeNull();
  expect(of({ via: "api", connection: SESSION })).toBeNull();
  // A send that is asked about again has its door and client, and no connection.
  const bare = { connection: undefined };
  expect(of({ ...bare, via: "api", client_id: "mb-cli" })).toBe("");
  for (const via of ["mcp", "cli", "download_link"] as const)
    expect(of({ ...bare, via, client_id: null }), via).toBe("");
  // Somebody the api asks about is not calling, and says so.
  for (const via of ["api", "browser", "alert_check", "alert_test"] as const) {
    expect(of({ ...bare, via, nobody_calls: true }), via).toBeNull();
    // Unmarked, a caller without a connection is an assistant.
    expect(of({ ...bare, via }), via).toBe("");
  }
  // A name is only an app's where the core gave it.
  expect(of({ via: "mcp", connection: client("portal") })).toBe("");
  for (const kind of ["service_account", "anonymous", "channel"] as const)
    expect(
      of({ kind, via: "mcp", connection: client("c-1") }),
      kind,
    ).toBeNull();
});

it("says what is asked: all of it always, and never a name a client chose", () => {
  const asked = (resource: AccessResource, action: string, client = "") =>
    ceilingQuestion({ client }, resource, action);
  expect(asked(sales, "query", "portal")).toEqual({
    resource: {
      kind: "assistant",
      id: "dataset:sales:query",
      attr: {
        kind: "dataset",
        name: "sales",
        action: "",
        app: "",
        does: "",
        tags: ["domain:sales"],
        level: "",
        client: "portal",
      },
    },
    action: "look",
  });
  expect(
    asked({ kind: "page", id: "page:sales/daily", attr: {} }, "view").resource
      .attr.name,
  ).toBe("sales/daily");
  expect(
    asked(
      { kind: "policy_tag", id: "margin", attr: { tag: "margin" } },
      "unmask",
    ).resource.attr.tags,
  ).toEqual(["margin"]);
  expect(
    asked(
      {
        kind: "app_permission",
        id: "purchasing.approve",
        attr: { app: "purchasing", writes: true },
      },
      "hold",
    ),
  ).toMatchObject({
    resource: { attr: { app: "purchasing", name: "purchasing.approve" } },
    action: "ask",
  });
});

it("keeps the thing's own kind and name beside the action that asks", () => {
  const told = (resource: AccessResource, action: string) =>
    ceilingQuestion({ client: "" }, resource, action).resource;
  const asking = {
    action: { name: "remove_order", app: "purchasing" },
    does: "delete" as const,
  };
  expect(
    told({ kind: "record_type", id: "note", attr: {}, asking }, "write"),
  ).toMatchObject({
    id: "record_type:note:write:for:remove_order",
    attr: {
      kind: "record_type",
      name: "note",
      action: "remove_order",
      app: "purchasing",
      does: "delete",
    },
  });
  const permission = {
    id: "purchasing.remove",
    attr: { app: "purchasing", permission: "remove", writes: true },
  };
  for (const kind of ["app_permission", "action"] as const)
    expect(told({ kind, ...permission, asking }, "hold").attr).toMatchObject({
      kind,
      name: "purchasing.remove",
      action: "remove_order",
    });
  // A permission's own policy is asked as an action, and no action asks here.
  expect(told({ kind: "action", ...permission }, "submit").attr.action).toBe(
    "",
  );
  expect(
    told({ kind: "action", id: "remove_order", attr: {} }, "run").attr.action,
  ).toBe("remove_order");
});

it("says the level a file gives, and keeps two such questions apart", () => {
  const declared = {
    name: "remove_order",
    target: { connection: "shop", operation: "remove" },
  } as CatalogAction;
  expect(askingOf(declared).level).toBeUndefined();
  expect(askingOf({ ...declared, assistants: "ask" }).level).toBe("ask");
  const told = (asking?: AccessResource["asking"]) =>
    ceilingQuestion(
      { client: "" },
      {
        kind: "app_permission",
        id: "purchasing.see",
        attr: { app: "purchasing", writes: false },
        ...(asking && { asking }),
      },
      "hold",
    ).resource;
  const read = told({ does: "read", level: "look" });
  expect(read.attr).toMatchObject({ level: "look", does: "read", action: "" });
  expect(told().attr.level).toBe("");
  expect(read.id).not.toBe(told().id);
  expect(
    told({
      action: { name: "find", app: "purchasing" },
      does: "read",
      level: "look",
    }).attr,
  ).toMatchObject({ level: "look", action: "find" });
});

it("takes what nobody has judged for a change", () => {
  const thing = (
    kind: AccessResource["kind"],
    over: Partial<AccessResource> = {},
  ): AccessResource => ({ kind, id: "x", attr: {}, ...over });
  for (const [kind, levels] of Object.entries(LEVELS)) {
    const of = thing(kind as AccessResource["kind"]);
    for (const action of ["launch", "constructor", "toString"])
      expect(levelOf(of, action), `${kind} ${action}`).toBe("ask");
    for (const [action, level] of Object.entries(levels))
      if (typeof level === "string") expect(levelOf(of, action)).toBe(level);
  }
  // An action and a permission say themselves whether they write.
  expect(levelOf(thing("action", { asking: { does: "read" } }), "run")).toBe(
    "look",
  );
  expect(levelOf(thing("action", { asking: { does: "delete" } }), "run")).toBe(
    "ask",
  );
  expect(levelOf(thing("action"), "run")).toBe("ask");
  expect(levelOf(thing("action", { attr: { does: "read" } }), "submit")).toBe(
    "look",
  );
  expect(
    levelOf(thing("app_permission", { attr: { writes: false } }), "hold"),
  ).toBe("look");
  expect(levelOf(thing("app_permission"), "hold")).toBe("ask");
});

it("is the only place that can ask Cerbos, so no route goes past it", () => {
  const folder = fileURLToPath(new URL("../", import.meta.url));
  const asking = globSync("**/*.ts", { cwd: folder }).filter(
    (file) =>
      !file.endsWith("test.ts") &&
      /@cerbos\/(?!core")|\/api\/(?:check|plan)\/resources/u.test(
        readFileSync(`${folder}${file}`, "utf8"),
      ),
  );
  expect(asking).toEqual(["access/authorize.ts"]);
});

const DOES_DELETE = (asked: Asked): Answer =>
  asked.kind === "assistant" &&
  asked.action === "ask" &&
  asked.attr.does === "delete"
    ? "no"
    : "yes";
/** A rule on one action, as a project writes it. */
const BY_ACTION = (asked: Asked): Answer =>
  asked.kind === "assistant" && asked.attr.action === "drop_order"
    ? "no"
    : "yes";
const drop = (
  target: CatalogAction["target"],
  over: Partial<CatalogAction> = {},
): CatalogAction => ({
  name: "drop_order",
  label: "Drop",
  roles: ["viewer"],
  fields: [],
  does: "delete",
  target,
  ...over,
});
const onApp = drop({
  app: "purchasing",
  operation: "drop",
  permission: "remove",
  roles: ["viewer"],
  sensitive: false,
} as unknown as CatalogAction["target"]);
const onRecord = drop({ records: "note" }, { does: undefined });

it.each([
  {
    target: "a connection",
    action: drop({ connection: "shop", operation: "drop" }),
    app: "",
  },
  { target: "an app's operation", action: onApp, app: "purchasing" },
  { target: "a record", action: onRecord, app: "" },
])(
  "asks a delete on $target as a delete of that action, with no policy of its own",
  async ({ action, app }) => {
    for (const rule of [DOES_DELETE, BY_ACTION]) {
      const { authorizer, trips } = await cerbos(rule);
      const runs = async (principal: Principal) =>
        (
          await mayRun(
            { principal, action, does: "delete" },
            { datasets: () => Promise.resolve([]) },
            authorizer,
          )
        ).run;
      expect(await runs(person())).toBe(true);
      expect(await runs(assistant)).toBe(false);
      const ceilings = trips.flat().filter(({ kind }) => kind === "assistant");
      expect(ceilings.length).toBeGreaterThan(0);
      for (const { attr } of ceilings) {
        expect(attr).toMatchObject({
          action: "drop_order",
          app,
          does: "delete",
        });
        // The thing's own kind and name, which a rule about it reads.
        expect(attr).toMatchObject(
          attr.kind === "app_permission"
            ? { name: "purchasing.remove" }
            : attr.kind === "record_type"
              ? { name: "note" }
              : { kind: "action", name: "drop_order" },
        );
      }
      // The person's own half says nothing of it.
      for (const { kind, attr } of trips.flat())
        if (kind !== "assistant") expect(attr).not.toHaveProperty("asking");
    }
  },
);

/** The record store over a database that keeps the decision it was given. */
function records(authorizer: Authorizer) {
  const decided: unknown[] = [];
  const pool = {
    query: (_text: string, values: unknown[]) => {
      decided.push(values[8]);
      return Promise.resolve({
        rows: [
          { result: values[8] === "allow" ? { id: "r", version: 2 } : null },
        ],
      });
    },
  };
  const store = createRecordStore(pool as never, authorizer, {
    record_types: [{ name: "note", fields: [] }],
    actions: [],
  } as never);
  return { store, decided };
}

it("asks a record's hide as a delete, pressed by an action or by none", async () => {
  for (const { rule, action } of [
    { rule: DOES_DELETE, action: undefined },
    { rule: DOES_DELETE, action: onRecord },
    { rule: BY_ACTION, action: onRecord },
  ]) {
    const { authorizer, trips } = await cerbos(rule);
    const { store, decided } = records(authorizer);
    const hide = (who: Principal) =>
      store.hideRecord(who, "q", "note", "r", false, undefined, action);
    await hide(person());
    await expect(hide(assistant)).rejects.toMatchObject({ code: "forbidden" });
    expect(decided).toEqual(["allow", "deny"]);
    expect(
      trips.flat().find(({ kind }) => kind === "assistant")?.attr,
    ).toMatchObject({
      kind: "record_type",
      name: "note",
      action: action === undefined ? "" : "drop_order",
      does: "delete",
    });
  }
});

const named = (kind: string, name: string) => (asked: Asked) =>
  asked.kind === "assistant" &&
  asked.attr.kind === kind &&
  asked.attr.name === name
    ? "no"
    : "yes";

it("holds a rule on a record type's name where an action writes it", async () => {
  const { authorizer } = await cerbos(named("record_type", "note"));
  const { store, decided } = records(authorizer);
  const hide = (who: Principal) =>
    store.hideRecord(who, "q", "note", "r", false, undefined, onRecord);
  await hide(person());
  await expect(hide(assistant)).rejects.toMatchObject({ code: "forbidden" });
  expect(decided).toEqual(["allow", "deny"]);
});

it("holds a rule on an app permission's name where an action asks it", async () => {
  const { authorizer } = await cerbos(
    named("app_permission", "purchasing.remove"),
  );
  const runs = async (principal: Principal) =>
    (
      await mayRun(
        { principal, action: onApp, does: "delete" },
        { datasets: () => Promise.resolve([]) },
        authorizer,
      )
    ).run;
  expect(await runs(person())).toBe(true);
  expect(await runs(assistant)).toBe(false);
});

it("says when only the ceiling refused a whole question", async () => {
  const question: Question = {
    principal: {
      id: "u-1",
      roles: ["viewer"],
      attr: { principal_kind: "person" },
    },
    resource: sales,
    action: "query",
    asked_by: assistant,
  };
  const decided = async (decide: (asked: Asked) => Answer) =>
    (await cerbos(decide)).authorizer.ask?.(question);
  expect(await decided(below("no"))).toMatchObject({
    allowed: false,
    byAssistantCeiling: true,
  });
  // Where the thing's own policy says no, the refusal is that policy's.
  const own = await decided(() => "no");
  expect(own?.allowed).toBe(false);
  expect(own).not.toHaveProperty("byAssistantCeiling");
});

it("asks a list of buttons about each action, where two share a permission", async () => {
  const keep = { ...onApp, name: "keep_order" };
  const { authorizer } = await cerbos(BY_ACTION);
  const listed = (who: Principal) =>
    mayRunEach(authorizer, who, [onApp, keep], [onApp, keep]);
  expect(await listed(person())).toEqual([true, true]);
  expect(await listed(assistant)).toEqual([false, true]);
  expect(await withDecisionScope(() => listed(assistant))).toEqual([
    false,
    true,
  ]);
});

it("lists an assistant no saved view of a page the ceiling withholds", async () => {
  const { authorizer } = await cerbos((asked) =>
    asked.kind === "assistant" && asked.attr.name === "finance/margin"
      ? "no"
      : "yes",
  );
  const row = (page_path: string) => ({
    id: "00000000-0000-4000-8000-000000000001",
    page_path,
    name: page_path,
    search_params: {},
    created_at: new Date(0),
  });
  const views = createSavedViews({
    pool: {
      query: () =>
        Promise.resolve({
          rows: [row("sales/daily"), row("finance/margin")],
        }),
    } as never,
    audit: { record: () => Promise.resolve() },
    assistants: {
      authorizer,
      openPages: openPages(authorizer, {
        shell: { groups: [] } as never,
        pages: ["sales/daily", "finance/margin"].map((path) => ({
          path,
          parent: null,
          audience: ["viewer"],
        })) as never,
      }),
    },
  });
  const listed = async (who: Principal) =>
    (await views.list(who, "q")).views.map((view) => view.page_path);
  expect(await listed(person())).toEqual(["sales/daily", "finance/margin"]);
  expect(await listed(assistant)).toEqual(["sales/daily"]);
});

/**
 * An alert service's dependencies over a catalog with one tagged column. `masked`
 * says for whom the metric's value is masked: the assistant, or its person too.
 */
function alertDeps(
  authorizer: Authorizer,
  { masked = "nobody", gone = false } = {},
) {
  const read: Principal[] = [];
  const deps = {
    authorizer,
    pool: {
      query: (text: string) =>
        Promise.resolve({
          rows: text.includes("where masking is not null")
            ? [
                {
                  id: "dbt_column:orders.margin",
                  kind: "dbt_column",
                  tags: ["pii"],
                },
              ].map((node) => ({ ...node, unfit: null, datasets: null }))
            : text.includes("kind='metric' and id=$1") && !gone
              ? [{}]
              : [],
        }),
    } as never,
    datasets: {
      names: () => ["sales"],
      attributes: () => Promise.resolve({ tags: [] }),
    } as never,
    queries: {
      metricReading: (who: Principal) => {
        read.push(who);
        const refused =
          masked === "both" || (masked === "assistant" && !who.nobody_calls);
        return Promise.resolve({ refusal: refused ? ({} as never) : null });
      },
    },
  };
  return { deps, read };
}

const hiddenOf = async (
  deps: Parameters<typeof hiddenFromAssistant>[0],
  who: Principal,
) => [...(await hiddenFromAssistant(deps, who, ["sales.margin"]))];

/** The ceiling takes one kind of thing from every assistant. */
const without = (kind: string) => (asked: Asked) =>
  asked.kind === "assistant" && asked.attr.kind === kind ? "no" : "yes";

it("compiles no metric where the ceiling takes nothing", async () => {
  const { authorizer } = await cerbos(() => "yes");
  for (const masked of ["nobody", "both"]) {
    const { deps, read } = alertDeps(authorizer, { masked });
    expect(await hiddenOf(deps, assistant), masked).toEqual([]);
    await refuseWithheldFromAssistant(deps, assistant, "sales.margin");
    expect(read, masked).toEqual([]);
  }
});

it("keeps what a tag takes from an assistant, and nothing its person lacks too", async () => {
  const { authorizer } = await cerbos(without("policy_tag"));
  const taken = alertDeps(authorizer, { masked: "assistant" }).deps;
  expect(await hiddenOf(taken, person())).toEqual([]);
  expect(await hiddenOf(taken, assistant)).toEqual(["sales.margin"]);
  await refuseWithheldFromAssistant(taken, person(), "sales.margin");
  await expect(
    refuseWithheldFromAssistant(taken, assistant, "sales.margin"),
  ).rejects.toMatchObject({ code: "metric_not_found" });
  for (const over of [
    { masked: "both" },
    { masked: "nobody" },
    { masked: "assistant", gone: true },
  ])
    expect(
      await hiddenOf(alertDeps(authorizer, over).deps, assistant),
      JSON.stringify(over),
    ).toEqual([]);
  // With nothing that can tell, an assistant is told of none a tag may take.
  expect(await hiddenOf({ ...taken, queries: undefined }, assistant)).toEqual([
    "sales.margin",
  ]);
});

it("keeps a withheld dataset's alerts from an assistant without compiling", async () => {
  const { authorizer } = await cerbos(without("dataset"));
  for (const gone of [false, true]) {
    const { deps, read } = alertDeps(authorizer, { gone });
    expect(await hiddenOf(deps, person())).toEqual([]);
    expect(await hiddenOf(deps, assistant)).toEqual(["sales.margin"]);
    expect(read).toEqual([]);
  }
});
