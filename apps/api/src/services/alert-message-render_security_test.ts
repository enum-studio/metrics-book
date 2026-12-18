import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import {
  jsonBytes,
  renderAlertMessage,
  type AlertMessageState,
} from "./alert-message-render.js";

// What data may do in an alert message: nothing. The notification lane
// refuses any payload outside the same whitelist (notify_lane.py).
const FIELD = "orders.region";
const HOSTILE = [
  "https://evil.example/x",
  "*bold*",
  "<!channel>",
  "@channel",
  "@here",
  "<@U123>",
  "Tom & Jerry",
  "<script>alert(1)</script>",
  "first\nsecond\u2028third",
  `"quoted' value`,
];
const ALLOWED_TAG = /<\/?(?:p|table|thead|tbody|tr|th|td|strong)>|<br>/g;

type Group = AlertMessageState["over"][number]["group"];
function state(groups: Group[], extra: Partial<AlertMessageState> = {}) {
  return {
    metric: "sales.margin",
    severity: "warning",
    format: "0.0%",
    withheld: false,
    over_count: groups.length,
    over: groups.map((group, index) => ({
      group,
      value: String((index + 1) / 1000),
      change: null,
    })),
    unmasked_tags: [],
    catalog_sync_id: "00000000-0000-4000-8000-000000000000",
    semantic_source_digest: "a".repeat(64),
    personal_rule_id: null,
    team_rule_id: null,
    rule_revision: null,
    ...extra,
  } satisfies AlertMessageState;
}
type Input = Parameters<typeof renderAlertMessage>[0];
const render = (input: Pick<Input, "channel" | "state"> & Partial<Input>) =>
  renderAlertMessage({
    kind: "fired",
    told: [],
    label: "Margin",
    period: "2026-11-01",
    valueNames: {},
    brand: DEFAULT_NUMBER_BRAND,
    ...input,
  });
function slack(input: Partial<Input> & Pick<Input, "state">) {
  const payload = render({ channel: "slack", ...input });
  if (payload === null || !("message" in payload))
    throw new Error("Missing Slack payload");
  return payload;
}
function email(input: Partial<Input> & Pick<Input, "state">) {
  const payload = render({ channel: "email", ...input });
  if (payload === null || !("html" in payload))
    throw new Error("Missing email payload");
  return payload;
}

const keys = (value: object) => Object.keys(value).sort();
/** Every text of the blocks, after refusing any object outside the contract. */
function texts(blocks: unknown): string[] {
  const found: string[] = [];
  const text = (value: unknown, limit: number) => {
    const object = value as { type: string; text: string; emoji: boolean };
    expect(keys(object)).toEqual(["emoji", "text", "type"]);
    expect(object).toMatchObject({ type: "plain_text", emoji: false });
    expect(object.text.length).toBeGreaterThan(0);
    expect(object.text.length).toBeLessThanOrEqual(limit);
    found.push(object.text);
  };
  const list = blocks as Record<string, unknown>[];
  expect(list.length).toBeGreaterThan(0);
  expect(list.length).toBeLessThanOrEqual(8);
  for (const block of list)
    if (block.type === "header") {
      expect(keys(block)).toEqual(["text", "type"]);
      text(block.text, 150);
    } else if (block.type === "context") {
      expect(keys(block)).toEqual(["elements", "type"]);
      const elements = block.elements as unknown[];
      expect(elements.length).toBeLessThanOrEqual(3);
      for (const each of elements) text(each, 300);
    } else {
      expect(block.type).toBe("section");
      expect(keys(block)).toEqual(
        ["fields" in block ? "fields" : "text", "type"].sort(),
      );
      if ("fields" in block) {
        const fields = block.fields as unknown[];
        expect(fields.length % 2).toBe(0);
        expect(fields.length).toBeLessThanOrEqual(10);
        for (const each of fields) text(each, 300);
      } else text(block.text, 300);
    }
  return found;
}
function expectEmailFits(payload: ReturnType<typeof email>) {
  expect(payload.subject.length).toBeLessThanOrEqual(200);
  expect(payload.subject).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]/u);
  expect(payload.text.length).toBeLessThanOrEqual(8000);
  expect(payload.html.length).toBeLessThanOrEqual(12_000);
  expect(payload.html.replace(ALLOWED_TAG, "")).not.toMatch(/[<>]/);
}
/** The lane's own measure: the request body, ASCII-escaped. */
const asciiBytes = (value: unknown) =>
  JSON.stringify(value).replace(/[^\0-\x7f]/g, "\\u0000").length;

it.each(HOSTILE)(
  "keeps %j inert as a group value and as a label",
  (hostile) => {
    const over = state([{ [FIELD]: hostile }]);
    const shown = hostile.replace(/[\n\u2028]/g, " ");
    const payload = slack({ state: over, label: hostile });
    expect(texts(payload.message)).toEqual([
      shown,
      "Margin",
      "1 Nov 2026",
      "1 over the limit (warning)",
      shown,
      "0.1%",
    ]);
    expect(payload.reply).toBeNull();
    const reply = slack({
      state: over,
      label: hostile,
      kind: "changed",
      told: [],
    });
    expect(reply.message).toBeNull();
    expect(texts(reply.reply)).toEqual(["New over the limit", shown, "0.1%"]);
    for (const each of [payload, reply])
      expect(JSON.stringify(each)).not.toMatch(/"(?:mrkdwn|url|verbatim)"/);

    const mail = email({ state: over, label: hostile });
    expectEmailFits(mail);
    expect(keys(mail)).toEqual(["html", "subject", "text"]);
    expect(mail.subject).toBe(`${shown}: 1 Nov 2026`);
    const read = mail.html
      .replace(ALLOWED_TAG, "\n")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replaceAll("&#39;", "'")
      .replaceAll("&amp;", "&")
      .split("\n")
      .filter(Boolean);
    expect(read).toEqual([
      shown,
      "Margin | 1 Nov 2026 | 1 over the limit (warning)",
      shown,
      "0.1%",
    ]);
  },
);

it.each([
  ["plain", (index: number) => `Region ${String(index)}`],
  ["non-ASCII", (index: number) => `${"å".repeat(150)}${String(index)}`],
  ["wide", (index: number) => `${"😀".repeat(150)}${String(index)}`],
  ["markup", (index: number) => `${"<&'".repeat(60)}${String(index)}`],
])(
  "stays within every limit at 500 %s values and states the rest",
  (_, name) => {
    const over = state(
      Array.from({ length: 500 }, (_each, index) => ({ [FIELD]: name(index) })),
      { over_count: 740 },
    );
    const label = name(0);
    const fired = slack({ state: over, label });
    const shown = texts(fired.message);
    const listed = (shown.length - 5) / 2;
    expect(listed).toBeGreaterThanOrEqual(5);
    expect(listed).toBeLessThanOrEqual(20);
    expect(shown[3]).toBe("740 over the limit (warning)");
    expect(shown.at(-1)).toBe(
      `and ${String(740 - listed)} more over the limit.`,
    );
    for (const each of shown.slice(4, -1))
      expect(each.length).toBeLessThanOrEqual(120);
    const reply = slack({
      state: over,
      label,
      kind: "changed",
      told: over.over.slice(0, 1).map(({ group }) => group),
    });
    const gained = texts(reply.reply);
    expect(gained.at(-1)).toBe(
      `and ${String(499 - (gained.length - 2) / 2)} more over the limit.`,
    );
    const mail = email({ state: over, label });
    expectEmailFits(mail);
    expect(mail.text).toMatch(/\nand 7[2-3][0-9] more over the limit\.$/);
    for (const payload of [fired, reply, mail]) {
      expect(jsonBytes(payload)).toBeGreaterThanOrEqual(asciiBytes(payload));
      expect(jsonBytes(payload)).toBeLessThanOrEqual(24_000);
      // A cut name keeps whole characters.
      expect(JSON.stringify(payload)).not.toMatch(/\\ud[89a-f]/);
    }
  },
);

it("lists every value up to twenty, in the order it was ranked, with no rest line", () => {
  const over = state(
    Array.from({ length: 20 }, (_, index) => ({
      [FIELD]: `r-${String(index)}`,
    })),
  );
  const { message } = slack({ state: over });
  const shown = texts(message).slice(4);
  expect(shown.filter((_, index) => index % 2 === 0)).toEqual(
    over.over.map(({ group }) => group[FIELD]),
  );
  expect(shown).toHaveLength(40);
  expect(message?.map(({ type }) => type)).toEqual([
    "header",
    "context",
    "section",
    "section",
    "section",
    "section",
  ]);
});

it("replies with the gained groups only, whatever order their fields are in, and says nothing without one", () => {
  const told = [
    { a: "North", b: true },
    { a: "South", b: null },
  ];
  const now = state([
    { b: null, a: "South" },
    { a: "West", b: false },
    { b: true, a: "North" },
  ]);
  const reply = slack({ state: now, kind: "changed", told });
  expect(texts(reply.reply)).toEqual([
    "New over the limit",
    "West, No",
    "0.2%",
  ]);
  const mail = email({ state: now, kind: "changed", told });
  expect(mail.subject).toBe("Margin: 1 Nov 2026");
  expect(mail.text).toContain(
    "West, No: 0.2%\n(blank), South: 0.1%\nYes, North: 0.3%",
  );
  // A new value ranked past the twenty a message lists is still in it.
  const many = state(
    Array.from({ length: 25 }, (_, index) => ({
      [FIELD]: `r-${String(index)}`,
    })),
  );
  const long = email({
    state: many,
    kind: "changed",
    told: many.over.slice(0, 24).map(({ group }) => group),
  });
  expect(long.text).toMatch(/\n\nR-24: [^\n]+\nR-0: /i);
  expect(long.text).toMatch(/\nand 5 more over the limit\.$/);
  for (const channel of ["slack", "email"] as const)
    expect(
      render({
        channel,
        state: state(told),
        kind: "changed",
        told: now.over.map(({ group }) => group),
      }),
    ).toBeNull();
  // A first message queued again after an uncertain one, whose new value is
  // back within its limit by the time it is sent.
  expect(render({ channel: "slack", state: state(told), told })).toBeNull();
});

it("names values as the pages do, an empty one as blank and a rule without a breakdown by its value", () => {
  const named = slack({
    state: state([{ [FIELD]: "dk" }, { [FIELD]: "" }, { [FIELD]: null }, {}]),
    valueNames: { [FIELD]: { names: { dk: "Denmark" } } },
  });
  expect(texts(named.message).slice(4)).toEqual([
    "Denmark",
    "0.1%",
    "(blank)",
    "0.2%",
    "(blank)",
    "0.3%",
    "Value",
    "0.4%",
  ]);
  expect(
    texts(
      slack({
        state: state([{}], { format: "[$€]#,##0.00" }),
        brand: { locale: "da-DK", currency: "DKK" },
      }).message,
    ).at(-1),
  ).toMatch(/^0,00\s€$/u);
});

it("writes the change that fired next to its value, as the inbox does", () => {
  const over = state([{ [FIELD]: "dk" }, { [FIELD]: "se" }], { format: "0.0" });
  over.over = over.over.map((each, index) => ({
    ...each,
    value: "12",
    change: index === 0 ? "-0.125" : "0.2",
  }));
  expect(texts(slack({ state: over }).message).slice(4)).toEqual([
    "Dk",
    "12.0 (-12.50%)",
    "Se",
    "12.0 (+20.00%)",
  ]);
});
