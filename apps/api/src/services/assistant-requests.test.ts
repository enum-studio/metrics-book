import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditEvent } from "../audit/audit-log.js";
import { createLogger } from "../log.js";
import type { ShownColumn } from "./action-row-shown.js";
import type { ForRequest, PressFacts } from "./actions.js";
import {
  askerOf,
  asWritten,
  changedSince,
  type RequestView,
  requestDigest,
  same,
  type Seen,
} from "./assistant-request-shapes.js";
import {
  type AssistantRequests,
  createAssistantRequests,
} from "./assistant-requests.js";
import { notFound, ServiceError } from "./service-error.js";

/*
 * What the service does around a press, with a press and a table that stand in. That the
 * real ones hold is in assistant-requests_security_test.ts.
 */

const approve = {
  name: "approve_order",
  label: "Approve purchase order",
  roles: ["buyer"],
  assistants: "ask",
  fields: [
    { name: "status", type: "choice", options: ["approved", "sent_back"] },
    { name: "amount", type: "number", unit: { column: "orders.currency" } },
    { name: "note", type: "text", max: 500 },
  ],
  target: { app: "purchasing", object: "order", handler: "approve" },
} as unknown as CatalogAction;
const PERSON = "u-1";
const CLIENT = "https://claude.ai/oauth/client.json";
const browser: Principal = {
  kind: "person",
  id: PERSON,
  roles: ["buyer"],
  attributes: {},
  via: "browser",
  client_id: null,
  connection: { kind: "session", id: "s-1" },
};
const connector: Principal = {
  ...browser,
  via: "mcp",
  client_id: CLIENT,
  connection: {
    kind: "oauth",
    id: CLIENT,
    sessionId: "s-1",
    issuedAt: 0,
    expiresAt: 0,
  },
};

type Kept = {
  id: string;
  person_id: string;
  client_id: string;
  client_name: string;
  door: string;
  action: string;
  level: string | null;
  entity_key: string | null;
  body: unknown;
  shown: unknown;
  state: string;
  created_at: Date;
  expires_at: Date;
  answered_at: Date | null;
  send_id: string | null;
};
let table: Kept[];
let rows: AuditEvent[];
/** What the row holds now, and what the action goes to. */
let total: string;
let binding: string;
let units: Record<string, string>;
let label: string;
/** What the next real press meets as it is decided, after the page was read. */
let meanwhile: (() => void) | undefined;
let sent: string[];
let refusal: ServiceError | undefined;
let refuses: "person" | "file" | "ceiling" | null;
let choice: string | undefined;
let pressed: { principal: Principal; body: unknown; dryRun: boolean }[];
beforeEach(() => {
  table = [];
  rows = [];
  sent = [];
  pressed = [];
  total = "18000";
  binding = "handler-1";
  units = { amount: "DKK" };
  label = "Total";
  meanwhile = undefined;
  refusal = undefined;
  refuses = null;
  choice = "ask";
});

const facts = (body: unknown): PressFacts => ({
  action: approve,
  binding,
  body: body as Record<string, unknown>,
  row: {
    name: { dimension: "orders.name", text: "PO-1042", hidden: false },
    digest: "d".repeat(64),
    columns: [],
  } as unknown as PressFacts["row"],
  decidedOn: [
    { name: "orders.total", label, value: total, type: "number" },
    { name: "orders.status", value: "Waiting for approval", type: "text" },
  ] as ShownColumn[],
  units,
  confirm: undefined,
});
const press = async (
  principal: Principal,
  _requestId: string,
  _name: string,
  body: unknown,
  dryRun: boolean,
  _asked: Date,
  bound: ForRequest,
) => {
  pressed.push({ principal, body, dryRun });
  await Promise.resolve();
  if (refusal !== undefined) throw refusal;
  if (!dryRun) meanwhile?.();
  bound.decided(facts(body));
  if (dryRun) return { status: "dry_run" as const, record: null };
  const send = randomUUID();
  await bound.settle?.({ query } as never, { send });
  sent.push(send);
  return { status: "pending" as const, send_id: send, record: null };
};
function query(text: string, values: unknown[] = []) {
  if (text.includes("assistant_request_ask")) {
    const [person, client, door, action, level, key, body, shown] =
      values as string[];
    const kept: Kept = {
      id: randomUUID(),
      person_id: person ?? "",
      client_id: client ?? "",
      client_name: "Claude",
      door: door ?? "",
      action: action ?? "",
      level: level ?? null,
      entity_key: key ?? null,
      body: JSON.parse(body ?? "null"),
      shown: JSON.parse(shown ?? "null"),
      state: "waiting",
      created_at: new Date("2027-01-01T13:02:00Z"),
      expires_at: new Date("2027-01-02T13:02:00Z"),
      answered_at: null,
      send_id: null,
    };
    table.push(kept);
    return Promise.resolve({
      rows: [
        {
          id: kept.id,
          state: "waiting",
          expires_at: kept.expires_at,
          repeated: false,
        },
      ],
    });
  }
  if (text.includes("assistant_request_expire"))
    return Promise.resolve({ rows: [] });
  if (text.includes("assistant_request_answer")) {
    const [id, person, approved, send] = values;
    const kept = table.find(
      (each) => each.id === id && each.person_id === person,
    );
    const outcome =
      kept === undefined
        ? "missing"
        : kept.state === "waiting"
          ? "answered"
          : kept.state;
    if (kept !== undefined && outcome === "answered")
      Object.assign(kept, {
        state: approved === true ? "approved" : "declined",
        body: null,
        shown: null,
        answered_at: new Date("2027-01-01T13:08:00Z"),
        send_id: send,
      });
    return Promise.resolve({ rows: [{ outcome }] });
  }
  if (text.includes("from public.assistant_request r")) {
    const [person, id] = values;
    return Promise.resolve({
      rows: table
        .filter((each) => each.person_id === person)
        .filter((each) =>
          id === null ? each.state === "waiting" : each.id === id,
        )
        .map((each) => ({ ...each })),
    });
  }
  if (text.includes("assistant_choice"))
    return Promise.resolve({
      rows: choice === undefined ? [] : [{ app: "purchasing", level: choice }],
    });
  if (text.includes("from public.action_send"))
    return Promise.resolve({ rows: [{ status: "done", wrote: true }] });
  return Promise.reject(new Error(`Unexpected query: ${text}`));
}
const service = (): AssistantRequests =>
  createAssistantRequests({
    pool: { query } as never,
    audit: {
      record: (event: AuditEvent) => {
        rows.push(event);
        return Promise.resolve();
      },
    },
    logger: createLogger("error", () => undefined),
    authorizer: {
      forAssistant: ({ connection }: Principal) => connection?.kind === "oauth",
    } as never,
    catalog: {} as never,
    pages: { actions: [approve], connections: [], record_types: [] },
    apps: [],
    access: {
      mayAsk: () => Promise.resolve(refuses),
      toolOf: () => ({ switches: ["purchasing"], about: "Purchasing" }),
    } as never,
    press,
    status: () => Promise.resolve({ status: "done", advice: null }) as never,
    history: () => Promise.reject(notFound("record_type_not_found")),
    digestKey: Buffer.alloc(32, 7),
    baseUrl: new URL("https://metrics.example.com"),
    most: 20,
    calls: { take: () => Promise.resolve({ allowed: true, retryAfter: 0 }) },
  });
const PRESS = {
  entity_key: "PO-1042",
  fields: { status: "approved", amount: "18000", note: "Within the plan." },
};
const asked = async (raw: unknown = PRESS) => {
  const answer = await service().ask(
    connector,
    randomUUID(),
    approve,
    raw,
    new Date(),
  );
  const id = answer.request?.id ?? "";
  expect(answer).toMatchObject({
    status: "waiting",
    record: null,
    request: { link: `https://metrics.example.com/requests/${id}` },
  });
  return id;
};
const read = async (id: string) =>
  (await service().read(browser, randomUUID(), id)) as RequestView;
const answers = async (id: string, digest: string) =>
  service().approve(browser, randomUUID(), id, digest, new Date());

it("keeps what was asked, sends nothing, and shows the person all of it", async () => {
  const id = await asked();
  expect(sent).toEqual([]);
  expect(pressed.map(({ dryRun }) => dryRun)).toEqual([true, true]);
  // Asked as the assistant, then as the person alone.
  expect(pressed.map(({ principal }) => principal.via)).toEqual(["mcp", "mcp"]);
  expect(pressed[1]?.principal).toMatchObject({
    nobody_calls: true,
    asked_via: "assistant",
  });
  expect(await read(id)).toMatchObject({
    state: "waiting",
    label: "Approve purchase order",
    key: "PO-1042",
    asked_by: { name: "Claude", host: "claude.ai", not_checked: false },
    shown: {
      fields: [
        { name: "status", value: "approved", from: "Waiting for approval" },
        { name: "amount", value: "18000", unit: "DKK" },
      ],
      texts: [{ name: "note", text: "Within the plan." }],
      thing: {
        word: "order",
        columns: [{ name: "orders.total", value: "18000" }],
      },
      changed: [],
      action_changed: false,
    },
  });
});

it("approves what was shown once, as the person, and marks the door it was asked through", async () => {
  const id = await asked();
  const { shown } = await read(id);
  const [first, second] = await Promise.all([
    answers(id, shown?.digest ?? ""),
    answers(id, shown?.digest ?? ""),
  ]);
  expect([first.answered, second.answered].sort()).toEqual([false, true]);
  expect(sent).toHaveLength(1);
  const [real] = pressed.filter(({ dryRun }) => !dryRun);
  expect(real?.principal).toMatchObject({
    id: PERSON,
    via: "browser",
    asked_via: "assistant",
  });
  expect(real?.body).toMatchObject({
    press_id: id,
    row_digest: "d".repeat(64),
  });
  expect(await answers(id, shown?.digest ?? "")).toMatchObject({
    answered: false,
    request: { state: "approved" },
  });
  expect(sent).toHaveLength(1);
});

describe("an approval counts for what the page showed", () => {
  const changes: [string, () => void, Partial<RequestView["shown"]>][] = [
    ["the total", () => (total = "24000"), { changed: ["Total"] }],
    [
      "the unit",
      () => (units = { amount: "EUR" }),
      { changed: ["unit of amount"] },
    ],
    [
      "what the action goes to",
      () => (binding = "handler-2"),
      { changed: [], action_changed: true },
    ],
    ["a column's name", () => (label = "Total paid"), {}],
  ];
  it.each(changes)(
    "%s changed after the page was read: nothing is sent, and the new state is the answer",
    async (_, change, expected) => {
      const id = await asked();
      const { shown } = await read(id);
      change();
      const answer = await answers(id, shown?.digest ?? "");
      expect(answer.answered).toBe(false);
      expect(answer.request).toMatchObject({
        state: "waiting",
        shown: expected ?? {},
      });
      expect(answer.request.shown?.digest).not.toBe(shown?.digest);
      expect(sent).toEqual([]);
      expect(rows.at(-1)).toMatchObject({
        decision: "deny",
        status: "assistants.request_changed",
      });
      // Seen, it is approved like any other.
      const digest = answer.request.shown?.digest ?? "";
      expect((await answers(id, digest)).answered).toBe(true);
    },
  );

  it.each(changes)(
    "%s changed in the middle of the press: the same",
    async (_, change) => {
      const id = await asked();
      const { shown } = await read(id);
      meanwhile = () => {
        change();
        meanwhile = undefined;
      };
      const answer = await answers(id, shown?.digest ?? "");
      expect(answer).toMatchObject({
        answered: false,
        request: { state: "waiting" },
      });
      expect(sent).toEqual([]);
      expect(table[0]?.state).toBe("waiting");
    },
  );

  it("shows the old value under the new one", async () => {
    const id = await asked();
    total = "24000";
    expect((await read(id)).shown?.thing?.columns).toMatchObject([
      { name: "orders.total", value: "24000", was: "18000" },
    ]);
  });

  it("takes no digest of another request, none and no old one", async () => {
    const one = await asked();
    const other = await asked();
    const { shown } = await read(other);
    for (const digest of [shown?.digest ?? "", "", "0".repeat(64)])
      expect((await answers(one, digest)).answered).toBe(false);
    expect(sent).toEqual([]);
  });

  it("sends nothing where the request was over as the send was queued", async () => {
    const id = await asked();
    const { shown } = await read(id);
    meanwhile = () => {
      const [kept] = table;
      if (kept !== undefined)
        Object.assign(kept, { state: "expired", answered_at: new Date() });
    };
    expect(await answers(id, shown?.digest ?? "")).toMatchObject({
      answered: false,
      request: { state: "expired" },
    });
    expect(sent).toEqual([]);
  });
});

describe("the four are asked again", () => {
  it.each([
    [
      "person",
      (): void => {
        refuses = "person";
      },
    ],
    [
      "file",
      (): void => {
        refuses = "file";
      },
    ],
    [
      "ceiling",
      (): void => {
        refuses = "ceiling";
      },
    ],
    [
      "choice",
      (): void => {
        choice = undefined;
      },
    ],
    [
      "choice",
      (): void => {
        choice = "look";
      },
    ],
  ] as const)(
    "%s says no: the page is one nameless sentence, and the audit row says who",
    async (who, withdraw) => {
      const id = await asked();
      const { shown } = await read(id);
      withdraw();
      const answer = await answers(id, shown?.digest ?? "");
      expect(answer).toMatchObject({
        answered: false,
        request: { state: "not_allowed", label: null, key: null, open: null },
      });
      expect(JSON.stringify(answer)).not.toMatch(/person|ceiling|choice/u);
      expect(sent).toEqual([]);
      expect(rows.at(-1)).toMatchObject({
        action: "approve_request",
        decision: "deny",
        assistantRequest: { refused_by: who, client: CLIENT, level: "ask" },
      });
    },
  );

  it.each([
    [
      "person",
      (): void => {
        refuses = "person";
      },
    ],
    [
      "choice",
      (): void => {
        choice = "look";
      },
    ],
  ] as const)(
    "%s says no as it is asked: it answers as an unknown action",
    async (who, withdraw) => {
      withdraw();
      await expect(asked()).rejects.toMatchObject({
        status: 404,
        code: "action_not_found",
      });
      expect(table).toEqual([]);
      expect(rows.at(-1)?.assistantRequest?.refused_by).toBe(who);
    },
  );

  it("says why a policy or a limit stops it now, and lets it be declined", async () => {
    const id = await asked();
    refusal = new ServiceError(
      403,
      "actions.refused",
      "Orders over 20,000 need a second person.",
    );
    const stopped = await read(id);
    expect(stopped).toMatchObject({
      state: "waiting",
      key: "PO-1042",
      blocked: { message: "Orders over 20,000 need a second person." },
    });
    expect(stopped.shown).toBeUndefined();
    expect(await service().decline(browser, randomUUID(), id)).toMatchObject({
      answered: true,
      request: { state: "declined" },
    });
    expect(sent).toEqual([]);
  });
});

it("names nothing of a row nobody can say is theirs to see now", async () => {
  // No query about the row is answered here, and no answer is no.
  Object.assign(approve, { entity: "orders.order_id" });
  try {
    const id = await asked();
    expect(await read(id)).toMatchObject({
      state: "not_allowed",
      label: null,
      key: null,
    });
    expect((await answers(id, "")).answered).toBe(false);
    expect((await service().mine(browser, "r")).requests).toEqual([]);
  } finally {
    Reflect.deleteProperty(approve, "entity");
  }
});

describe("for everybody else it is not there", () => {
  const others: [string, Principal][] = [
    ["another person", { ...browser, id: "u-2" }],
    [
      "an administrator who views as them",
      { ...browser, impersonation: {} } as unknown as Principal,
    ],
    [
      "mb",
      {
        ...connector,
        via: "api",
        client_id: "mb-cli",
        connection: { ...connector.connection, id: "mb-cli" },
      } as Principal,
    ],
    ["an API key", { ...browser, kind: "service_account", via: "api" }],
  ];
  it.each(others)("%s cannot see, approve or decline it", async (_, other) => {
    const id = await asked();
    const digest = (await read(id)).shown?.digest ?? "";
    const tries: (() => Promise<unknown>)[] = [
      () => service().read(other, "r", id),
      () => service().approve(other, "r", id, digest, new Date()),
      () => service().decline(other, "r", id),
    ];
    const answered = (work: Promise<unknown>) =>
      work.catch((cause: unknown) => cause);
    const missing = await answered(
      service().decline(browser, "r", randomUUID()),
    );
    for (const attempt of tries) {
      const said = await answered(attempt());
      expect(said).toEqual(missing);
      expect(said).toMatchObject({ status: 404, code: "request_not_found" });
    }
    expect(table[0]?.state).toBe("waiting");
    expect(sent).toEqual([]);
  });

  it("the assistant that asked reads how it stands and nothing else, and answers nothing", async () => {
    const id = await asked();
    const digest = (await read(id)).shown?.digest ?? "";
    expect(await service().read(connector, "r", id)).toEqual({
      id,
      state: "waiting",
      expires_at: "2027-01-02T13:02:00.000Z",
      link: `https://metrics.example.com/requests/${id}`,
    });
    const tries: (() => Promise<unknown>)[] = [
      () => service().approve(connector, "r", id, digest, new Date()),
      () => service().decline(connector, "r", id),
    ];
    for (const attempt of tries)
      await expect(attempt()).rejects.toMatchObject({ status: 404 });
    await service().decline(browser, "r", id);
    expect(await service().read(connector, "r", id)).toEqual({
      id,
      state: "declined",
      expires_at: "2027-01-02T13:02:00.000Z",
    });
  });
});

it("makes what the assistant wrote plain, and leaves the rest of it as it was sent", () => {
  const raw = {
    entity_key: "PO-1042",
    fields: {
      status: "app\u202Eroved",
      note: "First\u202E\u0007 line\r\nSee [this](https://bad.example.com) <b>now</b>\u200B",
    },
  };
  expect(asWritten(approve, raw)).toEqual({
    entity_key: "PO-1042",
    fields: {
      status: "app\u202Eroved",
      note: "First line\nSee [this](https://bad.example.com) <b>now</b>",
    },
  });
});

it("says who asked, and whether anybody checked the name", () => {
  expect(askerOf(CLIENT, "Claude")).toEqual({
    name: "Claude",
    kind: "assistant",
    host: "claude.ai",
    not_checked: false,
  });
  expect(askerOf("k3v9", "Cla\u202Eude\nFinance team")).toEqual({
    name: "Claude Finance team",
    kind: "assistant",
    host: null,
    not_checked: true,
  });
  expect(askerOf("mb-cli", "mb")).toMatchObject({
    kind: "cli",
    not_checked: false,
  });
  expect(askerOf("k3v9", "\u200B")).toMatchObject({ name: "An assistant" });
});

it("gives equal things one digest whatever order their keys came in, and others another", () => {
  const key = Buffer.alloc(32, 1);
  expect(requestDigest(key, { a: 1, b: { c: [1, 2] } })).toBe(
    requestDigest(key, { b: { c: [1, 2] }, a: 1 }),
  );
  expect(requestDigest(key, { a: [1, 2] })).not.toBe(
    requestDigest(key, { a: [2, 1] }),
  );
  expect(requestDigest(key, { a: 1 })).not.toBe(
    requestDigest(Buffer.alloc(32, 2), { a: 1 }),
  );
  expect(same({ a: 1, b: undefined }, { a: 1 })).toBe(true);
});

it("names what changed in the words of the page", () => {
  const before: Seen = {
    definition: "x",
    name: null,
    columns: [],
    leaving: [],
    units: {},
    record: { id: "1", version: 2, held: { due_date: "2027-01-02" } },
    periods: [],
  };
  expect(changedSince(before, before)).toEqual([]);
  expect(
    changedSince(before, {
      ...before,
      record: { id: "1", version: 3, held: { due_date: "2027-01-05" } },
    }),
  ).toEqual(["due date"]);
  // Changed in something the person may not read, so nothing can be named.
  expect(
    changedSince(before, {
      ...before,
      record: { id: "1", version: 3, held: { due_date: "2027-01-02" } },
    }),
  ).toEqual(["record"]);
});
