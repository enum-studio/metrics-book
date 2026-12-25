import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type CatalogAction,
  declaredAction,
  type PageCatalog,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditEvent } from "../audit/audit-log.js";
import { createLogger } from "../log.js";
import type { ShownColumn } from "./action-row-shown.js";
import {
  actionBody,
  budgetItem,
  type ForRequest,
  type PressFacts,
  sendBody,
} from "./actions.js";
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
  if (text.includes("from public.record r"))
    return Promise.resolve({
      rows: (values[0] as string[])
        // Ids come back in small letters, and only those are compared.
        .filter((id) => id === id.toLowerCase() && !gone.has(id))
        .map((id) => ({ id })),
    });
  if (text.includes("from public.action_send"))
    return Promise.resolve({ rows: [{ status: "done", wrote: true }] });
  return Promise.reject(new Error(`Unexpected query: ${text}`));
}
/** Records that somebody hid. */
const gone = new Set<string>();
const service = (
  other: Partial<Parameters<typeof createAssistantRequests>[0]> = {},
): AssistantRequests =>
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
    ...other,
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
    deletes: false,
    record: {
      id: "1",
      version: 2,
      held: { due_date: "2027-01-02" },
      about: null,
    },
    periods: [],
    dimensions: {},
  };
  expect(changedSince(before, before)).toEqual([]);
  expect(
    changedSince(before, {
      ...before,
      record: {
        id: "1",
        version: 3,
        held: { due_date: "2027-01-05" },
        about: null,
      },
    }),
  ).toEqual(["due date"]);
  // Changed in something the person may not read, so nothing can be named.
  expect(
    changedSince(before, {
      ...before,
      record: {
        id: "1",
        version: 3,
        held: { due_date: "2027-01-02" },
        about: null,
      },
    }),
  ).toEqual(["record"]);
});

describe("the page says all that an approval counts for", () => {
  const OLD = "The old text of the note.";
  const NOTE = "22222222-2222-4222-8222-222222222222";
  const OTHER = "33333333-3333-4333-8333-333333333333";
  const types = [
    {
      name: "note",
      entity: "orders.order_id",
      key: "orders.order_id",
      fields: [
        { name: "text", type: "text" },
        { name: "priority", type: "choice", options: ["low", "high"] },
      ],
      edit: "role",
    },
    {
      name: "budget",
      attach: { metrics: "any", date: "period" },
      fields: [{ name: "value", type: "number" }],
      edit: "owner",
      owners_from: ["budget"],
    },
    {
      name: "annotation",
      attach: { metrics: "any", date: "range", narrow_by: ["orders.country"] },
      fields: [{ name: "text", type: "text" }],
      edit: "own",
    },
    {
      name: "follow_up",
      attach: { metrics: "any", date: "point", narrow_by: [] },
      fields: [
        { name: "status", type: "choice", options: ["open", "done"] },
        { name: "assignee", type: "person" },
      ],
      edit: "role",
    },
    {
      name: "rating",
      attach: {
        metrics: "any",
        date: "range",
        narrow_by: ["stores.country", "buyers.country"],
      },
      fields: [{ name: "value", type: "number" }],
      edit: "role",
    },
  ] as unknown as PageCatalog["record_types"];
  const action = (target: object, more: object = {}) =>
    ({
      name: "ask_it",
      label: "Do it",
      roles: ["buyer"],
      assistants: "ask",
      fields: [],
      target,
      ...more,
    }) as unknown as CatalogAction;
  const text = { name: "text", type: "text" };
  const onNet = {
    attach_metric: "net_sales",
    attach_from: "2027-01-01",
    attach_to: "2027-01-31",
  };
  const change = (over: object = {}) => ({
    ...onNet,
    attach_grain: "month",
    narrow: { country: "DK" },
    id: OTHER,
    version: 1,
    old: null,
    new: "125.50",
    change: "new",
    ...over,
  });
  const note = (id: string) => ({
    version: 1,
    key: id === NOTE ? "PO-7" : "PO-8",
    fields: { text: `${OLD} ${id}`, priority: "high" },
    metric: null,
    from: null,
    to: null,
    attach_grain: null,
    narrow: {},
  });
  const followUp = {
    ...note(NOTE),
    key: null,
    metric: "net_sales",
    from: "2027-01-05",
    fields: { status: "open", assignee: "u-1" },
  };

  type Kind = {
    action: CatalogAction;
    body: Record<string, unknown>;
    /** What was decided on beside the body. */
    decidedOn?: { name: string; value: string; type: string }[];
    /** What a press that writes a record of ours would have written. */
    written?: unknown;
    held?: (id: string) => object;
    confirm?: string;
    /** By the path in the body: what the page says in its place. */
    said?: Record<string, (shown: Shown) => unknown>;
  };
  type Shown = NonNullable<RequestView["shown"]>;
  /** Of these the page needs no word of the body itself. */
  const byRecord = {
    // An id tells nobody anything. The record itself is there, whole.
    record_id: (shown: Shown) => shown.record !== null,
  };
  const kinds: Record<string, Kind> = {
    send: {
      action: action(
        { connection: "shop", operation: "approve" },
        { fields: [{ name: "amount", type: "number" }, text] },
      ),
      body: { entity_key: "PO-7", fields: { amount: "18000", text: "Go." } },
    },
    "send of an app": {
      action: action(
        { app: "purchasing", operation: "approve", object: "order" },
        { fields: [text] },
      ),
      body: { entity_key: "PO-7", fields: { text: "Go." } },
    },
    handler: {
      action: action(
        { connection: "shop", handler: "refund" },
        {
          starts_from: "nothing",
          fields: [
            { name: "sizes", type: "list", options: ["s", "m"] },
            { name: "gift", type: "bool" },
            { name: "day", type: "date" },
          ],
        },
      ),
      body: { fields: { sizes: ["s", "m"], gift: true, day: "2027-01-08" } },
    },
    "handler on several services": {
      action: action({ connections: ["shop", "mail"], handler: "refund" }),
      body: { entity_key: "PO-7", fields: {} },
    },
    delete: {
      action: action(
        { connection: "shop", operation: "drop" },
        { does: "delete" },
      ),
      body: { entity_key: "PO-7", fields: {} },
      confirm: "c".repeat(64),
    },
    "record, new": {
      action: action({ records: "note" }, { fields: [text] }),
      body: { entity_key: "PO-7", fields: { text: "New." } },
      written: { id: OTHER, version: 1 },
    },
    "record, edited": {
      action: action({ records: "note" }, { fields: [text] }),
      body: { record_id: NOTE, fields: { text: "New." } },
      written: { id: NOTE, version: 2 },
      held: note,
      said: byRecord,
    },
    "record, hidden": {
      action: action({ records: "note" }, { fields: [text] }),
      body: { record_id: NOTE, hide: true },
      written: { id: NOTE, version: 2 },
      held: note,
      said: { ...byRecord, hide: ({ deletes }) => deletes === "hide" },
    },
    target: {
      action: action(
        { records: "budget" },
        { fields: [{ name: "value", type: "number" }] },
      ),
      body: {
        ...onNet,
        attach_grain: "month",
        narrow: { country: "DK" },
        fields: { value: "125.50" },
      },
      written: change(),
    },
    "batch of targets": {
      action: action(
        { records: "budget" },
        { fields: [{ name: "value", type: "number" }] },
      ),
      body: {
        items: [
          {
            ...onNet,
            attach_grain: "month",
            narrow: { country: "DK" },
            fields: { value: "125.50" },
          },
        ],
        backfill: true,
        replace: true,
      },
      written: {
        changes: [change({ backfill: true })],
        replaced: [
          {
            id: NOTE,
            ...onNet,
            attach_to: "2027-12-31",
            attach_grain: "year",
            narrow: { country: "DK" },
            value: "900",
          },
        ],
      },
      said: {
        // Each period it fills says so, and each target it takes away is a line.
        backfill: ({ periods }) => periods.some(({ backfill }) => backfill),
        replace: ({ periods }) =>
          periods.some((each) => each.change === "hide" && each.old === "900"),
      },
    },
    annotation: {
      action: action({ records: "annotation" }, { fields: [text] }),
      body: {
        ...onNet,
        narrow: { "orders.country": "DK" },
        fields: { text: "A fair in Lyon." },
      },
      written: { id: OTHER, version: 1 },
    },
    explanation: {
      action: action(
        { records: "follow_up", explanation: "annotation" },
        { fields: [text] },
      ),
      body: { record_id: NOTE, fields: { text: "A fair in Lyon." } },
      written: { id: NOTE, version: 2 },
      held: () => followUp,
      said: byRecord,
    },
  };

  /** What the assistant asked for, and the page of it as its person reads it. */
  async function pageOf(kind: Kind) {
    const all = service({
      pages: { actions: [kind.action], connections: [], record_types: types },
      pool: {
        query: (sql: string, values: unknown[] = []) =>
          sql.includes("catalog_node") && sql.includes("breakdowns")
            ? Promise.resolve({
                rows: [{ key: "country", field: "orders.country" }],
              })
            : sql.includes("id,label from catalog_node")
              ? Promise.resolve({
                  rows: [
                    { id: "dimension:orders.country", label: "Ship country" },
                    { id: "dimension:stores.country", label: "Country" },
                    { id: "dimension:buyers.country", label: "Country" },
                  ].filter(({ id }) => (values[0] as string[]).includes(id)),
                })
              : query(sql, values),
      } as never,
      press: async (_p, _r, _n, body, dryRun, _a, bound) => {
        await Promise.resolve();
        if (!dryRun && kind.confirm !== undefined)
          expect(body).toMatchObject({ confirm: kind.confirm });
        bound.decided({
          action: kind.action,
          binding: null,
          body: body as Record<string, unknown>,
          row: undefined,
          decidedOn: kind.decidedOn ?? [],
          units: {},
          confirm: kind.confirm,
        });
        if (dryRun && kind.written !== undefined) bound.tried?.(kind.written);
        if (!dryRun)
          await bound.settle?.(
            { query } as never,
            kind.written === undefined
              ? { send: randomUUID() }
              : { written: kind.written },
          );
        return { status: "dry_run", record: null };
      },
      history: (_p, _t, id) =>
        kind.held === undefined
          ? Promise.reject(notFound("record_type_not_found"))
          : (Promise.resolve({ records: [kind.held(id)] }) as never),
    });
    const answer = await all.ask(
      connector,
      randomUUID(),
      kind.action,
      kind.body,
      new Date(),
    );
    const id = answer.request?.id ?? "";
    // Nobody can say here whose the row is, so its key is not asked about.
    const kept = table.find((each) => each.id === id);
    const listed = kept?.entity_key;
    if (kept !== undefined && kind.held !== undefined) kept.entity_key = null;
    const view = (await all.read(browser, randomUUID(), id)) as RequestView;
    if (view.shown === undefined) throw new Error(JSON.stringify(view));
    return { all, id, view, shown: view.shown, listed };
  }
  /** All that a person reads of it: not the digest, and no name of a part. */
  const read_ = ({ label, key, shown, open }: RequestView) => ({
    label,
    key,
    open,
    page: { ...shown, digest: undefined },
  });
  const leaves = (value: unknown, path = ""): [string, string][] =>
    typeof value === "object" && value !== null
      ? Object.entries(value).flatMap(([name, each]) =>
          leaves(each, path === "" ? name : `${path}.${name}`),
        )
      : [[path, String(value)]];

  beforeEach(() => {
    // The key of a row of ours has questions of its own, which are not asked here.
    for (const type of types.slice(0, 1))
      Reflect.deleteProperty(type, "entity");
  });

  it.each(Object.entries(kinds))(
    "%s: every value of it is on the page",
    async (_, kind) => {
      const { view, shown } = await pageOf(kind);
      const read = new Set(leaves(read_(view)).map(([, value]) => value));
      for (const [path, value] of leaves(kind.body)) {
        const said = kind.said?.[path];
        if (said !== undefined) expect(said(shown), path).toBe(true);
        else expect(read, `${path}: ${value}`).toContain(value);
      }
    },
  );

  it("has an entry for every body and every target an action may have", () => {
    const bodies = [sendBody, ...actionBody.options];
    for (const [at, schema] of bodies.entries()) {
      const sent = Object.values(kinds).filter(
        ({ body }) => schema.safeParse(body).success,
      );
      expect(sent, `body ${String(at)}`).not.toEqual([]);
      const shapes = [
        Object.keys(schema.shape),
        ...("items" in schema.shape ? [Object.keys(budgetItem.shape)] : []),
      ];
      const names = new Set(
        sent.flatMap(({ body }) =>
          leaves(body).flatMap(([path]) => path.split(".")),
        ),
      );
      for (const name of shapes.flat())
        // How a press is repeated and confirmed is the page's own, and is not kept.
        if (
          !["press_id", "confirm", "row_digest", "app_version"].includes(
            name,
          ) &&
          name !== "fields"
        )
          expect(names, `body ${String(at)}`).toContain(name);
    }
    const targets = declaredAction.shape.target.options.map((schema) =>
      Object.keys(schema.shape).sort().join(" "),
    );
    const had = new Set(
      Object.values(kinds).map(({ action: { target } }) =>
        Object.keys(
          "records" in target ? { explanation: 1, records: 1 } : target,
        )
          .sort()
          .join(" "),
      ),
    );
    for (const each of targets)
      expect(
        [...had].some((keys) =>
          keys.split(" ").every((key) => each.split(" ").includes(key)),
        ),
        each,
      ).toBe(true);
  });

  const { "record, hidden": hidden, "record, edited": edited } = kinds;
  const { target, "batch of targets": batch } = kinds;
  if (!hidden || !edited || !target || !batch) throw new Error("no kind");
  const differ = async (one: Kind, other: Kind) => {
    const [a, b] = [await pageOf(one), await pageOf(other)];
    expect(read_(a.view)).not.toEqual(read_(b.view));
    return [a, b] as const;
  };

  it("tells two records apart, and says what is there now under what comes", async () => {
    const other = { id: OTHER, version: 2 };
    const [hide] = await differ(hidden, {
      ...hidden,
      body: { record_id: OTHER, hide: true },
      written: other,
    });
    expect(hide.shown).toMatchObject({
      deletes: "hide",
      record: {
        word: "note",
        key: "PO-7",
        fields: [
          { name: "text", value: `${OLD} ${NOTE}` },
          { name: "priority", value: "high" },
        ],
      },
    });
    // A list can name it, which the id alone could not.
    expect(hide.listed).toBe("PO-7");
    const [edit] = await differ(edited, {
      ...edited,
      body: { record_id: OTHER, fields: { text: "New." } },
      written: other,
    });
    expect(edit.shown).toMatchObject({
      texts: [{ name: "text", text: "New.", from: `${OLD} ${NOTE}` }],
      // A version holds what it is given alone, so what is left out goes.
      fields: [{ name: "priority", value: null, from: "high" }],
      record: { key: "PO-7", fields: [] },
    });
  });

  it("tells two targets apart by their period and what narrows them, in the project's words", async () => {
    const [one] = await differ(target, {
      ...target,
      body: { ...target.body, narrow: { country: "SE" } },
      written: change({ narrow: { country: "SE" } }),
    });
    expect(one.shown.periods).toEqual([
      {
        metric: "net_sales",
        from: "2027-01-01",
        to: "2027-01-31",
        grain: "month",
        narrow: [{ dimension: "country", label: "Ship country", value: "DK" }],
        change: "set",
        old: null,
        new: "125.50",
        backfill: false,
      },
    ]);
    await differ(target, {
      ...target,
      body: {
        ...target.body,
        attach_to: "2027-03-31",
        attach_grain: "quarter",
      },
      written: change({ attach_to: "2027-03-31", attach_grain: "quarter" }),
    });
  });

  it("says what a single target takes the place of, though the write does not", async () => {
    // As a single press answers: the record's id and version, and nothing else.
    const over = (value: string): Kind => ({
      ...target,
      written: { id: NOTE, version: 2 },
      held: () => ({
        ...note(NOTE),
        key: null,
        metric: "net_sales",
        from: "2027-01-01",
        to: "2027-01-31",
        attach_grain: "month",
        narrow: { country: "DK" },
        fields: { value },
      }),
    });
    const [one] = await differ(over("100"), over("499"));
    expect(one.shown.periods).toMatchObject([
      { change: "set", old: "100", new: "125.50" },
    ]);
  });

  it("says the period and the narrowing of a record whose field is called value, and which of two dimensions by one name", async () => {
    const rating = (more: object, value: unknown = 5): Kind => ({
      action: action(
        { records: "rating" },
        { fields: [{ name: "value", type: "number" }] },
      ),
      body: { ...onNet, narrow: {}, fields: { value }, ...more },
      written: { id: OTHER, version: 1 },
    });
    const [one] = await differ(
      rating({ narrow: { "stores.country": "DK" } }),
      rating({ narrow: { "buyers.country": "DK" } }),
    );
    expect(one.shown.periods).toMatchObject([
      {
        change: "attach",
        from: "2027-01-01",
        narrow: [{ label: "Country (stores.country)", value: "DK" }],
      },
    ]);
    expect(one.shown.fields).toMatchObject([{ name: "value", value: 5 }]);
    await differ(rating({}, "5"), rating({ attach_from: "2026-01-01" }, "5"));
  });

  it("never takes a column of the row for what a record of ours holds", async () => {
    const [one] = await differ(
      {
        ...edited,
        body: { record_id: NOTE, fields: { text: "New.", priority: "low" } },
        decidedOn: [{ name: "orders.priority", value: "paid", type: "text" }],
      },
      {
        ...edited,
        body: { record_id: NOTE, fields: { text: "New.", priority: "low" } },
        decidedOn: [{ name: "orders.priority", value: "paid", type: "text" }],
        held: (id) => ({
          ...note(id),
          fields: { text: `${OLD} ${id}`, priority: "medium" },
        }),
      },
    );
    expect(one.shown.fields).toMatchObject([
      { name: "priority", from: "high", value: "low" },
    ]);
  });

  it("says a text that is sent empty, and lists nothing about a record that somebody hid", async () => {
    const { send } = kinds;
    if (send === undefined) throw new Error("no kind");
    const [, none] = await differ(send, {
      ...send,
      body: { entity_key: "PO-7", fields: { amount: "18000", text: "" } },
    });
    expect(none.shown.texts).toEqual([{ name: "text", text: "" }]);
    table.length = 0;
    const { all, id } = await pageOf(hidden);
    expect((await all.mine(browser, "r")).requests).toMatchObject([{ id }]);
    // An id may be sent in capitals.
    const capitals = "2A2B2C2D-2222-4222-8222-222222222222";
    const loud = await pageOf({
      ...hidden,
      body: { record_id: capitals, hide: true },
      written: { id: capitals.toLowerCase(), version: 2 },
    });
    expect(loud.view.state).toBe("waiting");
    table.pop();
    gone.add(NOTE);
    try {
      expect((await all.mine(browser, "r")).requests).toEqual([]);
      expect(await all.read(browser, "r", id)).toMatchObject({
        state: "not_allowed",
        label: null,
      });
    } finally {
      gone.clear();
    }
  });

  it("tells a batch that fills a closed period from one that does not", async () => {
    await differ(batch, {
      ...batch,
      written: { changes: [change()], replaced: [] },
    });
  });

  it("takes no approval of a page that did not say it deletes", async () => {
    const quiet: Kind = {
      action: action({ connection: "shop", handler: "tidy" }),
      body: { entity_key: "PO-7", fields: {} },
    };
    const { all, id, shown } = await pageOf(quiet);
    expect(shown.deletes).toBeNull();
    // Deployed anew, the handler may call a DELETE, and the press now has to be confirmed.
    quiet.confirm = "c".repeat(64);
    const answer = await all.approve(
      browser,
      randomUUID(),
      id,
      shown.digest,
      new Date(),
    );
    expect(answer).toMatchObject({
      answered: false,
      request: { state: "waiting", shown: { deletes: "delete" } },
    });
    expect(
      (
        await all.approve(
          browser,
          randomUUID(),
          id,
          answer.request.shown?.digest ?? "",
          new Date(),
        )
      ).answered,
    ).toBe(true);
  });

  it.each([
    ["not at all", undefined],
    [
      "without a value that narrows it",
      () => ({
        ...note(NOTE),
        narrow: {},
        masked_fields: [{ field: "narrow.country", tag: "pii", mask: "deny" }],
      }),
    ],
    [
      "with a mask in place of a value that narrows it",
      () => ({
        ...note(NOTE),
        narrow: { country: "(masked)" },
        masked_fields: [
          { field: "narrow.country", tag: "pii", mask: "constant" },
        ],
      }),
    ],
  ] as [string, Kind["held"]][])(
    "a record its person may read %s is not asked for, and one that waits cannot be approved",
    async (_, held) => {
      await expect(
        pageOf({
          ...hidden,
          ...(held ? { held } : { held: undefined }),
        }),
      ).rejects.toMatchObject({
        status: 403,
        code: "assistants.record_unreadable",
      });
      expect(table).toEqual([]);
      const kind = { ...hidden };
      const { all, id, shown } = await pageOf(kind);
      kind.held = held;
      const forced = await all.approve(
        browser,
        randomUUID(),
        id,
        shown.digest,
        new Date(),
      );
      expect(forced).toMatchObject({
        answered: false,
        request: { state: "not_allowed", label: null, key: null, open: null },
      });
      expect(forced.request.shown).toBeUndefined();
      expect(table[0]?.state).toBe("waiting");
    },
  );

  it("counts for where it goes and for the link beside it", async () => {
    const id = await asked();
    let about = "Purchasing";
    const all = () =>
      service({
        access: {
          mayAsk: () => Promise.resolve(null),
          toolOf: () => ({ switches: ["purchasing"], about }),
        } as never,
      });
    const { shown } = (await all().read(browser, "r", id)) as RequestView;
    about = "Another place";
    expect(
      await all().approve(browser, "r", id, shown?.digest ?? "", new Date()),
    ).toMatchObject({
      answered: false,
      request: { shown: { goes_to: ["Another place"] } },
    });
    expect(sent).toEqual([]);
  });
});
