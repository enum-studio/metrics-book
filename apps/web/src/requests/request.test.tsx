import {
  focusManager,
  onlineManager,
  type QueryClient,
} from "@tanstack/react-query";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invalidateAnswers } from "../api/answer-cache";
import { api } from "../api/client";
import { close, openAt } from "../pages/test-open";
import type { AssistantRequest } from "./data";
import { changedWords, dueWords, untilWords } from "./words";

type Shown = NonNullable<AssistantRequest["shown"]>;
const ID = "11111111-1111-4111-8111-111111111111";
const SHOWN: Shown = {
  digest: "a".repeat(64),
  fields: [
    {
      name: "status",
      type: "choice",
      options: ["approved", "sent_back"],
      value: "approved",
      unit: null,
      from: "Waiting for approval",
    },
  ],
  texts: [
    { name: "note", text: "Same price as in November. It comes on 8 January." },
  ],
  deletes: null,
  goes_to: ["Purchasing"],
  periods: [],
  metric: null,
  record: null,
  thing: {
    word: "order",
    name: { dimension: "orders.name", text: "PO-1042", hidden: false },
    columns: [
      {
        name: "orders.total",
        label: "Total",
        value: "18000",
        type: "number",
        format: "#,##0 DKK",
        leaves: false,
      },
      {
        name: "orders.supplier",
        value: "Nordic Linen",
        type: "text",
        leaves: false,
      },
    ],
  },
  changed: [],
  action_changed: false,
};
const REQUEST: AssistantRequest = {
  id: ID,
  state: "waiting",
  asked_by: {
    name: "Claude",
    kind: "assistant",
    host: "claude.ai",
    not_checked: false,
  },
  asked_at: "2026-11-24T10:02:00.000Z",
  expires_at: "2026-11-25T10:02:00.000Z",
  answered_at: null,
  label: "Approve purchase order",
  key: "PO-1042",
  shown: SHOWN,
  open: {
    label: "Open in Purchasing",
    link: "/apps/purchasing/orders/PO-1042",
  },
};
const over = (
  state: AssistantRequest["state"],
  more: Partial<AssistantRequest> = {},
): AssistantRequest => {
  const rest = { ...REQUEST };
  delete rest.shown;
  return { ...rest, state, answered_at: "2026-11-24T10:08:00.000Z", ...more };
};

let now: AssistantRequest | object;
let answers: () => object;
let posted: { path: string; body?: unknown }[];
let page: QueryClient | undefined;
/** How often the request itself was read. */
let reads: number;
beforeEach(() => {
  now = REQUEST;
  posted = [];
  reads = 0;
  vi.spyOn(api, "GET").mockImplementation(((path: string) => {
    if (path === "/api/v1/requests/{id}") reads += 1;
    return Promise.resolve(
      path === "/api/v1/requests/{id}"
        ? { data: now, response: new Response() }
        : { data: { requests: [] }, response: new Response() },
    );
  }) as never);
  vi.spyOn(api, "POST").mockImplementation(((
    path: string,
    { body }: { body?: unknown },
  ) => {
    posted.push({ path, ...(body !== undefined && { body }) });
    return Promise.resolve(answers());
  }) as never);
});
afterEach(() => {
  close();
  vi.restoreAllMocks();
});

const open = async (request: AssistantRequest | object = REQUEST) => {
  now = request;
  await openAt(`/requests/${ID}`, (client) => {
    page = client;
    client.setQueryDefaults(["requests"], { enabled: true, retry: false });
  });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-loading]")).toBeNull();
  });
};
/** With the space that a currency keeps to its number written as any other. */
const text = (of: Element | null | undefined) =>
  (of?.textContent ?? "").replaceAll("\u00a0", " ");
const main = () => text(document.querySelector("main"));
const card = () => document.querySelector("[data-request]");
const button = (words: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("main button")].find(
    ({ textContent }) => textContent === words,
  );
const press = async (words: string) => {
  await act(async () => {
    button(words)?.click();
    await Promise.resolve();
  });
  await vi.waitFor(() => {
    expect(button("Approve")?.disabled ?? false).toBe(false);
  });
};
const answered = (request: AssistantRequest, yes = true) => {
  answers = () => {
    now = request;
    return { data: { answered: yes, request }, response: new Response() };
  };
};

it("says who asks for what and until when, what it changes, and what the thing is now", async () => {
  await open();
  expect(document.querySelector("h1")?.textContent).toBe(
    "Approve purchase order PO-1042",
  );
  expect(main()).toMatch(
    /Claude \(claude\.ai\) asked today at \d\d:02\. You can answer until \d\d:02 tomorrow\./u,
  );
  const rows = [...(card()?.querySelectorAll("dl > div") ?? [])].map((row) => [
    text(row.querySelector("dt")),
    text(row.querySelector("dd")),
  ]);
  expect(rows).toEqual([
    ["Status", "Waiting for approvalApproved"],
    ["Total", "DKK 18,000"],
    ["Supplier", "Nordic Linen"],
  ]);
  expect(
    document.querySelector("[data-request-written]")?.textContent,
  ).toContain("Note on the order, written by Claude");
  expect(document.querySelector("[data-request-changed]")).toBeNull();
  expect(button("Approve")).toBeDefined();
  expect(button("Decline")).toBeDefined();
});

it("approves with the digest of what it shows, and says how it went with what was seen", async () => {
  await open();
  answered(
    over("approved", {
      sent: {
        id: "s-1",
        status: "done",
        done: "The order is approved.",
        advice: null,
        goes_to: ["Purchasing"],
      },
    }),
  );
  await press("Approve");
  expect(posted).toEqual([
    {
      path: "/api/v1/requests/{id}/approve",
      body: { digest: SHOWN.digest },
    },
  ]);
  expect(card()?.querySelector("h2")?.textContent).toBe("Done");
  expect(main()).toContain("The order is approved, and Claude can see it.");
  expect(main()).toMatch(/Approved byYou, today at \d\d:08/u);
  expect(main()).toContain("DKK 18,000");
  expect(button("Approve")).toBeUndefined();
  expect(card()?.querySelector("a")?.textContent).toBe("Open in Purchasing");
});

it("shows the new state where something changed, and approves only that one", async () => {
  await open();
  const [total, supplier] = SHOWN.thing?.columns ?? [];
  if (!total || !supplier || !SHOWN.thing) throw new Error("no order");
  const changed: AssistantRequest = {
    ...REQUEST,
    shown: {
      ...SHOWN,
      digest: "b".repeat(64),
      changed: ["Total"],
      thing: {
        ...SHOWN.thing,
        columns: [{ ...total, value: "19400", was: "18000" }, supplier],
      },
    },
  };
  answered(changed, false);
  await press("Approve");
  expect(document.querySelector("[data-request-changed]")?.textContent).toBe(
    "The total changed after Claude asked. Check it before you answer.",
  );
  expect(main()).toContain("DKK 19,400DKK 18,000 when Claude asked");
  answered(over("declined"));
  await press("Approve");
  expect(posted.at(-1)?.body).toEqual({ digest: "b".repeat(64) });
});

/** The request with another total, as a source may give it at any moment. */
const other = (digest: string, value: string): AssistantRequest => ({
  ...REQUEST,
  shown: {
    ...SHOWN,
    digest: digest.repeat(64),
    thing: SHOWN.thing && {
      ...SHOWN.thing,
      columns: SHOWN.thing.columns.map((column) =>
        column.name === "orders.total" ? { ...column, value } : column,
      ),
    },
  },
});
const reread = (request: AssistantRequest) =>
  act(async () => {
    now = request;
    await page?.invalidateQueries({ queryKey: ["requests", ID] });
  });

it("holds Approve when other values come under it, and says that they changed", async () => {
  await open();
  const pressed = button("Approve");
  await reread(other("c", "194000"));
  await vi.waitFor(() => {
    expect(main()).toContain("DKK 194,000");
  });
  expect(button("Approve")).not.toBe(pressed);
  expect(button("Approve")?.disabled).toBe(true);
  expect(button("Decline")?.disabled).toBe(false);
  expect(document.querySelector("[data-request-changed]")?.textContent).toBe(
    "This changed while you had it open. Check it before you answer.",
  );
  await act(async () => {
    button("Approve")?.click();
    await Promise.resolve();
  });
  expect(posted).toEqual([]);
  await vi.waitFor(() => {
    expect(button("Approve")?.disabled).toBe(false);
  });
  answered(over("approved"));
  await press("Approve");
  expect(posted.at(-1)?.body).toEqual({ digest: "c".repeat(64) });
});

it("does not swap the values when the person comes back or something is published", async () => {
  await open();
  const before = reads;
  now = other("c", "194000");
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    if (page) await invalidateAnswers(page);
    await new Promise((done) => setTimeout(done, 50));
  });
  focusManager.setFocused(undefined);
  expect(reads).toBe(before);
  expect(main()).toContain("DKK 18,000");
});

it("approves nothing with the second click of a double click", async () => {
  await open();
  await act(async () => {
    button("Approve")?.dispatchEvent(
      new MouseEvent("click", { bubbles: true, detail: 2 }),
    );
    await Promise.resolve();
  });
  expect(posted).toEqual([]);
});

const rowsOf = (part: Element | null | undefined) =>
  [...(part?.querySelectorAll("dl > div") ?? [])].map((row) => [
    text(row.querySelector("dt")),
    text(row.querySelector("dd")),
  ]);
/** The part of the card under this heading. */
const part = (heading: string) =>
  [...document.querySelectorAll("[data-request] section")].find(
    (each) => text(each.querySelector("h2")) === heading,
  );
const NOTE = "The supplier confirmed the price and the date by email. ".repeat(
  20,
);
const RECORD: NonNullable<Shown["record"]> = {
  word: "note",
  key: "PO-1042",
  name: { dimension: "orders.name", text: "Linen for spring", hidden: false },
  metric: null,
  from: null,
  to: null,
  grain: null,
  narrow: [],
  fields: [
    { name: "text", type: "text", value: NOTE, unit: null },
    { name: "priority", type: "choice", value: "high", unit: null },
  ],
};
const onRecord = (shown: Partial<Shown>): AssistantRequest => ({
  ...REQUEST,
  open: null,
  shown: {
    ...SHOWN,
    fields: [],
    texts: [],
    goes_to: [],
    thing: null,
    ...shown,
  },
});

it("shows the record that would be hidden: what it is on and what it holds", async () => {
  await open(onRecord({ deletes: "hide", record: RECORD }));
  expect(main()).toContain("This hides the record.");
  const note = part("The note");
  expect(rowsOf(note)).toEqual([
    ["On", expect.stringContaining("Linen for spring")],
    ["Priority", "high"],
  ]);
  expect(rowsOf(note)[0]?.[1]).toContain("PO-1042");
  const held = note?.querySelector("[data-request-held='text']");
  expect(text(held)).toContain(NOTE.trim());
  expect(held?.querySelector("button")?.textContent).toBe("Show all of it");
});

it("names the record that was written once it is done, as it did while it waited", async () => {
  const done = over("approved", {
    open: null,
    sent: { id: null, status: "done", done: null, advice: null, goes_to: [] },
  });
  const period = {
    metric: "net_sales",
    from: "2027-01-01",
    to: "2027-01-31",
    grain: "month",
  };
  await open(
    onRecord({ deletes: "hide", record: { ...RECORD, ...period, key: null } }),
  );
  const place = rowsOf(part("The note")).slice(0, 2);
  expect(place).toEqual([
    ["Metric", "Net sales"],
    ["Period", "1 Jan 2027 to 31 Jan 2027 (month)"],
  ]);
  answered(done);
  await press("Approve");
  expect(card()?.querySelector("h2")?.textContent).toBe("Done");
  expect(rowsOf(part("The note"))).toEqual(place);
  close();

  await open(onRecord({ record: RECORD }));
  answered(done);
  await press("Approve");
  expect(rowsOf(part("The note"))).toEqual([
    ["On", expect.stringContaining("Linen for spring")],
  ]);
  close();

  // A new one, and a target, by where they stand.
  await open(
    onRecord({ periods: [{ ...TARGET, change: "attach", new: null }] }),
  );
  answered(done);
  await press("Approve");
  expect(rowsOf(card())).toContainEqual(["Metric", "Net sales"]);
  close();
  await open(onRecord({ periods: [TARGET] }));
  answered(done);
  await press("Approve");
  expect(
    document.querySelector("[data-request-target] dt")?.textContent,
  ).toContain("Net sales");
});

it("shows the old text under the new one, each folding, and only the new one as the assistant's", async () => {
  await open(
    onRecord({
      texts: [{ name: "text", text: `New. ${NOTE}`, from: `Old. ${NOTE}` }],
      record: { ...RECORD, fields: [] },
    }),
  );
  const now = document.querySelector("[data-request-written='text']");
  const before = document.querySelector("[data-request-before='text']");
  expect(text(now?.querySelector("h2"))).toBe(
    "Text on the note, written by Claude",
  );
  expect(text(now)).toContain("New. The supplier");
  expect(text(before?.querySelector("h2"))).toBe("Text on the note now");
  expect(text(before)).toContain("Old. The supplier");
  expect(text(before)).not.toContain("Claude");
  for (const each of [now, before])
    expect(each?.querySelector("button")?.textContent).toBe("Show all of it");
});

it("says where a value or a text of the record goes away", async () => {
  await open(
    onRecord({
      fields: [
        {
          name: "priority",
          type: "choice",
          options: ["low", "high"],
          value: null,
          unit: null,
          from: "high",
        },
      ],
      texts: [{ name: "text", text: "", from: "Old." }],
      record: { ...RECORD, fields: [] },
    }),
  );
  expect(rowsOf(part("If you approve"))).toEqual([["Priority", "Highempty"]]);
  expect(main()).toContain("Text on the note, emptied by ClaudeEmpty");
  expect(main()).toContain("Text on the note nowOld.");
});

const TARGET: Shown["periods"][number] = {
  metric: "net_sales",
  from: "2027-01-01",
  to: "2027-01-31",
  grain: "month",
  narrow: [{ dimension: "country", label: "Ship country", value: "DK" }],
  change: "set",
  old: "100",
  new: "125.50",
  backfill: false,
};
it("says each target with both ends of its period, what narrows it and what it fills", async () => {
  const one = "Net sales1 Jan 2027 to 31 Jan 2027 (month)Ship country: DK";
  await open(
    onRecord({
      metric: "net_sales",
      fields: [{ name: "value", type: "number", value: "125.50", unit: null }],
      periods: [TARGET],
    }),
  );
  expect(rowsOf(part("If you approve"))).toEqual([[one, "100125.5"]]);
  close();
  await open(
    onRecord({
      periods: [
        { ...TARGET, old: null, backfill: true },
        {
          ...TARGET,
          change: "hide",
          grain: "year",
          to: "2027-12-31",
          new: null,
        },
      ],
    }),
  );
  expect(rowsOf(part("If you approve"))).toEqual([
    [one, "125.5Fills a closed period."],
    ["Net sales1 Jan 2027 to 31 Dec 2027 (year)Ship country: DK", "100Hidden"],
  ]);
});

it("never leaves out what a target takes the place of, and says the unit of a bare number", async () => {
  const value = {
    name: "value",
    type: "number",
    value: "125.50",
    from: "100",
    unit: null,
  };
  await open(onRecord({ fields: [value], periods: [TARGET] }));
  expect(rowsOf(part("If you approve"))).toHaveLength(1);
  close();
  await open(
    onRecord({ fields: [value], periods: [{ ...TARGET, old: null }] }),
  );
  expect(rowsOf(part("If you approve"))).toContainEqual(["Value", "100125.5"]);
  close();
  await open(
    onRecord({
      fields: [{ ...value, name: "weight", value: 5, from: 4.5, unit: "kg" }],
      texts: [{ name: "note", text: "" }],
    }),
  );
  expect(rowsOf(part("If you approve"))).toEqual([["Weight", "4.5 kg5 kg"]]);
  expect(main()).toContain("left empty by Claude");
});

it("says where a new record on a metric is put", async () => {
  await open(
    onRecord({
      metric: "net_sales",
      texts: [{ name: "text", text: "A fair in Lyon." }],
      periods: [
        { ...TARGET, change: "attach", grain: null, old: null, new: null },
      ],
    }),
  );
  expect(rowsOf(part("If you approve"))).toEqual([
    ["Metric", "Net sales"],
    ["Period", "1 Jan 2027 to 31 Jan 2027"],
    ["Ship country", "DK"],
  ]);
});

it("says that it deletes, and Approve looks like it", async () => {
  await open();
  expect(button("Approve")?.className).toContain("primary");
  close();
  await open({ ...REQUEST, shown: { ...SHOWN, deletes: "delete" } });
  expect(main()).toContain("This deletes it.");
  expect(button("Approve")?.className).toContain("destructive");
});

it("declines, and says that nothing was changed", async () => {
  await open();
  answered(over("declined"));
  await press("Decline");
  expect(posted).toEqual([{ path: "/api/v1/requests/{id}/decline" }]);
  expect(main()).toContain("Declined");
  expect(main()).toContain(
    "Nothing was changed, and Claude can see that you declined.",
  );
});

it.each<[string, AssistantRequest, RegExp]>([
  [
    "expired",
    over("expired"),
    /You could answer until \d\d:02 tomorrow\. Nothing was changed\. Claude can ask again\./u,
  ],
  [
    "gone",
    over("gone"),
    /The connection to Claude ended .+, and what it asked for ended with it\. Nothing was changed\./u,
  ],
  [
    "not allowed any more",
    over("not_allowed", { label: null, key: null, open: null }),
    /You can no longer approve this\. Nothing was changed\./u,
  ],
  [
    "answered before",
    over("approved", {
      sent: {
        id: "s-1",
        status: "failed",
        done: null,
        advice: "The shop refused it.",
        goes_to: ["The shop"],
      },
    }),
    /Approved, but not doneThe shop refused it\./u,
  ],
])("%s: one plain sentence and nothing to press", async (_, request, says) => {
  await open(request);
  expect(main()).toMatch(says);
  expect(button("Approve")).toBeUndefined();
  expect(button("Decline")).toBeUndefined();
});

it("offers only to decline what cannot be approved now, and says why", async () => {
  await open({
    ...over("waiting", { answered_at: null }),
    blocked: {
      code: "actions.refused",
      message: "Orders over 20,000 need a second person.",
    },
  });
  expect(document.querySelector("[data-request-changed]")?.textContent).toBe(
    "This cannot be approved now. Orders over 20,000 need a second person.",
  );
  expect(button("Approve")).toBeUndefined();
  expect(button("Decline")).toBeDefined();
});

it("says which service it goes to where no link does", async () => {
  await open({
    ...REQUEST,
    open: null,
    shown: { ...SHOWN, goes_to: ["The shop"] },
  });
  expect(main()).toContain("Goes toThe shop");
});

it("draws what the assistant wrote as text: no link, no markup, marks written out, long text folded", async () => {
  await open({
    ...REQUEST,
    asked_by: { ...REQUEST.asked_by, host: null, not_checked: true },
    shown: {
      ...SHOWN,
      texts: [
        {
          name: "note",
          text: `[Approve](https://bad.example.com) <b>now</b> https://bad.example.com \u202Edne\n${"More. ".repeat(200)}`,
        },
      ],
    },
  });
  const written = document.querySelector("[data-request-written]");
  expect(written?.querySelector("a, b, img, script")).toBeNull();
  expect(written?.textContent).toContain(
    "[Approve](https://bad.example.com) <b>now</b>",
  );
  expect(written?.textContent).not.toContain("\u202E");
  expect(main()).toContain("Claude (name not checked) asked");
  const fold = written?.querySelector("button");
  expect(fold?.textContent).toBe("Show all of it");
  expect(fold?.getAttribute("aria-expanded")).toBe("false");
  await act(async () => {
    fold?.click();
    await Promise.resolve();
  });
  expect(written?.querySelector("button")?.textContent).toBe("Show less");
});

it("shows nothing of the outcome that an assistant reads", async () => {
  await open({ id: ID, state: "waiting", expires_at: REQUEST.expires_at });
  expect(card()).toBeNull();
  expect(main()).toContain("This is not available to you");
});

it("names what changed as the page calls it", () => {
  const words = (changed: string[], action_changed = false) =>
    changedWords({ changed, action_changed }, "Claude");
  expect(words([])).toBeUndefined();
  expect(words(["Total"])).toMatch(/^The total changed after Claude asked/u);
  expect(words(["VAT number", "Supplier"])).toMatch(
    /^The VAT number and the supplier changed/u,
  );
  expect(words(["Total", "Supplier", "Delivery"])).toMatch(
    /^The total and 2 more changed/u,
  );
  expect(words(["Total"], true)).toMatch(/^What this does changed/u);
});

it("says a moment to come by the reader's own day", () => {
  const at = (day: number) => new Date(2026, 11, day, 14, 2);
  const say = (day: number) => [
    untilWords(at(day).toISOString(), at(24)),
    dueWords(at(day).toISOString(), at(24)),
  ];
  expect(say(24)).toEqual(["14:02 today", "Today 14:02"]);
  expect(say(25)).toEqual(["14:02 tomorrow", "Tomorrow 14:02"]);
  expect(say(27)).toEqual(["14:02 27 Dec 2026", "27 Dec 2026 14:02"]);
});
