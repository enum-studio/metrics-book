import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { metricQuery } from "../../catalog/values/queries";
import { pageQuery, type Page } from "../../pages/data";
import { close, openAt, OVER, PAGE } from "../../pages/test-open";
import { meQuery } from "../../shell/theme";
import type { AskAnswer, AskUse } from "./data";
import { readAs } from "./words";

// Ask AI on the search page (docs/specs/2026-12-23-ask-in-search.md,
// decisions 2, 3 and 7), in the app's own router against an api that answers
// by route.

const served = vi.hoisted(() => ({
  answer: undefined as ((request: Request) => Promise<Response>) | undefined,
}));
vi.mock("../../api/client", async (importOriginal) => {
  type ClientModule = typeof import("../../api/client");
  const original = await importOriginal<ClientModule>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => {
        if (served.answer === undefined) throw new Error("no answer set");
        return served.answer(request);
      },
    }),
  };
});
afterEach(() => {
  close();
  served.answer = undefined;
});

const ASK = "/api/v1/ask-in-search";
const QUESTION = "net sales in denmark this year?";
const SALES = { dataset: "shop", metric: "net_sales" };
const USE: AskUse = {
  provider: "anthropic",
  limit_micro_usd: 2_000_000,
  spent_micro_usd: 420_000,
  questions: 9,
  resets_at: "2026-12-01T00:00:00Z",
};
const ID = "7e6a1c52-0c1e-4a51-9f0e-3b1a55d0a001";
const read = {
  id: ID,
  read_as: {
    metrics: ["Net sales excl VAT"],
    by: [] as string[],
    dated: "all",
  },
  period: "year_to_date",
  compare: null,
  values: [],
  banner: null,
  open: [],
} satisfies Partial<AskAnswer>;
const MADE: AskAnswer = {
  ...read,
  outcome: "made",
  selection: {
    kind: "kpi_tiles",
    metrics: ["shop.net_sales"],
    rows: null,
    columns: null,
    values: [{ field: "shops.market", label: "Market", values: ["DK"] }],
  },
  // The api's own days: every day of the period is over.
  days: OVER,
  block: { kpi_tiles: { title: "Net sales", metrics: [SALES] } },
  page_block: "- kpi_tiles:\n    metrics:\n      - shop.net_sales\n",
};
const FOUND: AskAnswer = {
  ...read,
  outcome: "found",
  page: PAGE.path,
  place: "0.0",
  key: "0123456789ab",
  choice: null,
  filters: [],
};
const PART = {
  heading: "This answers only part of your question.",
  lines: ["There is no forecast."],
};

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const number = (value: number) => ({
  columns: [
    {
      name: "value",
      adhoc: true,
      fieldName: "value",
      isMeasure: true,
      label: "value",
    },
  ],
  result: { fields: ["value"], records: [[value]] },
  result_id: "result",
  next_cursor: null,
  has_more: false,
  total_rows: 1,
});
const TILE = [
  line({ block: "0.0", part: "tile:0:current", answer: number(4100) }),
  line({ block: "0.0", part: "tile:0:comparison", answer: number(80) }),
  line({ done: true, queries: 2 }),
].join("");
const WHY = "Net sales carries the policy tag confidential.";
const REFUSED = [
  ...["current", "comparison"].map((part) =>
    line({
      block: "0.0",
      part: `tile:0:${part}`,
      error: { status: 403, code: "masked_field_use", message: WHY },
    }),
  ),
  line({ done: true, queries: 0 }),
].join("");

/** The search page with this question typed, for a person who may ask. */
async function open({
  answer = MADE,
  use = USE,
  asks = true,
  demo = false,
  name,
  data = TILE,
  days = OVER,
  undated = false,
}: {
  answer?: AskAnswer | Response | Promise<Response>;
  use?: AskUse | Response;
  asks?: boolean;
  /** An open demo's visitor, who has no sign-in. */
  demo?: boolean;
  name?: string;
  data?: string;
  /** The days of the page a found block stands on. */
  days?: Page["days"];
  /** The found block leaves the page's period out. */
  undated?: boolean;
} = {}) {
  const sent: { path: string; body: unknown }[] = [];
  served.answer = async (request) => {
    const path = decodeURIComponent(new URL(request.url).pathname);
    if (path === `${ASK}/prepared`) {
      sent.push({ path, body: null });
      return Response.json({
        name: "Mira",
        questions: [
          { question: "Which chart?", answer: { ...FOUND, id: undefined } },
          {
            question: "What comes next?",
            answer: {
              outcome: "none",
              banner: {
                heading: "Your data cannot answer this.",
                lines: ["There is no forecast."],
              },
              open: [],
            },
          },
        ],
      });
    }
    if (path === `${ASK}/use`) {
      sent.push({ path, body: null });
      return use instanceof Response ? use : Response.json(use);
    }
    const body: unknown = await request.json();
    sent.push({ path, body });
    if (path === `${ASK}/ask`)
      return answer instanceof Response || answer instanceof Promise
        ? answer
        : Response.json(answer);
    if (path === `${ASK}/${ID}/rating`) return Response.json({ rated: true });
    if (
      path === `${ASK}/ask/read` ||
      path === `/api/v1/pages/${PAGE.path}/read`
    )
      return new Response(data, {
        headers: { "content-type": "application/x-ndjson" },
      });
    throw new Error(`The page asked for ${path}`);
  };
  const { router } = await openAt(
    `/search?q=${encodeURIComponent(QUESTION)}`,
    (client: QueryClient) => {
      client.setQueryData(meQuery.queryKey, (me) =>
        me === undefined || me.kind !== "person"
          ? me
          : demo
            ? { ...me, kind: "anonymous" as const }
            : {
                ...me,
                ...(asks && { ask_in_search: true as const }),
                ...(name !== undefined && { ask_in_search_name: name }),
              },
      );
      client.setQueryData(metricQuery("shop.net_sales").queryKey, {
        label: "Net sales",
        format: "#,##0",
        tags: [],
        values: { date: "orders.ordered_at" },
      } as never);
      client.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        title: "Merchandising",
        days,
        filter_definitions: [
          { name: "period", kind: "period", default: "month_to_date" },
        ],
        filters: ["period"],
        sections: [
          {
            blocks: [
              {
                kpi_tiles: {
                  title: "Sales",
                  metrics: [SALES],
                  ...(undated && { period: false }),
                },
              },
            ],
          },
        ],
      } as Page);
      client.setQueryDefaults(["ask-use"], { enabled: true });
      if (demo) client.setQueryDefaults(["ask-prepared"], { enabled: true });
      client.setQueryDefaults(["pages", "read"], { enabled: true });
      client.setQueryDefaults(["pages", "tile"], { enabled: true });
    },
  );
  return { router, sent };
}

const panel = () =>
  document.querySelector<HTMLElement>('section[aria-label^="Ask "]');
const text = () => panel()?.textContent ?? "";
const press = async (name: string) => {
  const found = [...(panel()?.querySelectorAll("button") ?? [])].find((each) =>
    each.textContent.startsWith(name),
  );
  if (found === undefined) throw new Error(`No button ${name}: ${text()}`);
  await act(async () => {
    found.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};
/**
 * Waits for these words, one act() at a time. vi.waitFor() gives up while its
 * callback's act() still runs, and every later test then fails on that act().
 * The first answer drawn loads the blocks, which takes over a second on a busy
 * machine.
 */
const says = async (words: string) => {
  const end = Date.now() + 20_000;
  do await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
  while (!text().includes(words) && Date.now() < end);
  expect(text()).toContain(words);
};
async function asked(options?: Parameters<typeof open>[0]) {
  const opened = await open(options);
  await says("Ask AI");
  await press("Ask AI");
  return opened;
}

it("goes by the project's name for it, and says that it is an AI", async () => {
  await open({ name: "Mira", answer: Response.error() });
  await says(`Ask Mira ${QUESTION}`);
  expect(panel()?.getAttribute("aria-label")).toBe("Ask Mira");
  expect(text()).toContain("Mira is an AI. Your question and the names of");
  await press("Ask Mira");
  await says("Mira did not answer.");
  expect(text()).not.toContain("Ask AI");
});

it("answers a demo's prepared questions, sends nothing typed and says that no AI is asked", async () => {
  const { sent } = await open({ demo: true, asks: false });
  await says("Mira answers these questions in the demo. No AI is asked");
  await press("What comes next?");
  await says("There is no forecast.");
  await press("Which chart?");
  await says("Already on a page · Merchandising");
  expect(text()).not.toContain("Is this what you asked for?");
  // Only a person has a space to add it to.
  expect(text()).toContain("Open on Merchandising");
  expect(text()).not.toContain("Add to Your space");
  await press("Close");
  expect(text()).not.toContain("Already on a page");
  expect(JSON.stringify(sent)).not.toContain(QUESTION);
  expect(
    sent.map(({ path }) => path).filter((path) => path.startsWith(ASK)),
  ).toEqual([`${ASK}/prepared`]);
});

it("asks for nothing where it is off, and draws nothing where nobody can be asked", async () => {
  const { sent } = await open({ asks: false });
  expect(panel()).toBeNull();
  expect(sent).toEqual([]);
  close();
  for (const use of [
    { ...USE, provider: null },
    { ...USE, limit_micro_usd: 0 },
    Response.json({ error: "forbidden", message: "No." }, { status: 403 }),
  ]) {
    const refused = await open({ use });
    await vi.waitFor(() => {
      expect(refused.sent).toHaveLength(1);
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(panel()).toBeNull();
    close();
  }
});

it("says where the question goes and what is used, and sends it only when pressed", async () => {
  const { sent } = await open();
  await says(
    "Your question and the names of pages and metrics go to Anthropic. No figures do. You have used US$0.42 of your US$2.00 this month.",
  );
  expect(text()).toContain(`Ask AI ${QUESTION}`);
  expect(sent.map(({ path }) => path)).toEqual([`${ASK}/use`]);
  await press("Ask AI");
  expect(sent).toContainEqual({
    path: `${ASK}/ask`,
    body: { question: QUESTION },
  });
});

it("waits with an empty shape, and nothing to stop", async () => {
  await asked({ answer: new Promise<Response>(() => undefined) });
  await says("Looking for a chart that answers this · up to 20 seconds");
  expect(panel()?.querySelectorAll("button")).toHaveLength(0);
  expect(document.activeElement).toBe(panel());
});

it("draws a new block by name, says nobody reviewed it and how it was read", async () => {
  const { sent } = await asked({ answer: { ...MADE, banner: PART } });
  await says("4,100");
  expect(text()).toContain("Made for this question. Nobody has reviewed it.");
  const readAs = panel()?.querySelector("[data-read-as]");
  expect(readAs?.textContent).toBe(
    "Read as: Net sales excl VAT, Market: DK, year to date",
  );
  // Never folded and never cut: it is all a person has against a swap.
  expect(readAs?.closest("details")).toBeNull();
  expect(readAs?.className).not.toMatch(/truncate|line-clamp|hidden/u);
  expect(panel()?.querySelector(".mb-notice")?.textContent).toBe(
    PART.heading + PART.lines.join(""),
  );
  expect(sent.find(({ path }) => path === `${ASK}/ask/read`)?.body).toEqual({
    kind: "kpi_tiles",
    metrics: ["shop.net_sales"],
    rows: null,
    columns: null,
    values: [{ field: "shops.market", values: ["DK"] }],
    period: "year_to_date",
    compare: null,
  });
  // No export, no file (decision 7).
  expect(panel()?.querySelector("[data-download]")).toBeNull();
});

it("claims no period for a metric that has no date", () => {
  const words = (dated: "all" | "some" | "none") =>
    readAs(
      { ...MADE, read_as: { ...read.read_as, dated } },
      "last_month",
      (value) => value,
    );
  expect(words("all")).toMatch(/, last month$/u);
  expect(words("some")).toMatch(/, last month where a metric has a date$/u);
  expect(words("none")).toMatch(/, all dates$/u);
});

it.each([
  ["a new block", MADE],
  ["a page's own block", FOUND],
])(
  "says why the Month to date of %s is the month before",
  async (_, answer) => {
    const days = { today: "2027-01-01", through: "2026-12-31" };
    await asked({
      answer: {
        ...answer,
        period: "month_to_date",
        ...(answer.outcome === "made" && { days }),
      },
      days,
    });
    await says("January has no complete day yet, so this is December.");
    const why = panel()?.querySelector("[data-stepped-back]");
    expect(why?.closest("details")).toBeNull();
    expect(why?.className).not.toMatch(/truncate|line-clamp|hidden/u);
  },
);

it("says nothing of the month before over a found block that leaves the period out", async () => {
  await asked({
    answer: { ...FOUND, period: "month_to_date" },
    days: { today: "2027-01-01", through: "2026-12-31" },
    undated: true,
  });
  await says("Already on a page");
  expect(panel()?.querySelector("[data-block=kpi_tiles]")).not.toBeNull();
  expect(panel()?.querySelector("[data-stepped-back]")).toBeNull();
});

it("copies a new block for a page file", async () => {
  const write = vi.fn(() => Promise.resolve());
  vi.stubGlobal("navigator", { clipboard: { writeText: write } });
  try {
    await asked();
    await says("Copy as page block");
    await press("Copy as page block");
    expect(write).toHaveBeenCalledWith(MADE.page_block);
    await says("Copied");
  } finally {
    vi.unstubAllGlobals();
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
  }
});

it("draws the page's own block, read as its link opens it", async () => {
  const { sent } = await asked({ answer: FOUND });
  await says("4,100");
  expect(text()).toContain("Already on a page · Merchandising");
  expect(text()).toContain("Read as: Net sales excl VAT, year to date");
  const link = [...(panel()?.querySelectorAll("a") ?? [])].find(
    (each) => each.textContent === "Open on Merchandising",
  );
  expect(link?.getAttribute("href")).toBe(
    `/pages/${PAGE.path}?period=year_to_date#block=0.0-0123456789ab`,
  );
  expect(
    sent.find(({ path }) => path.endsWith(`${PAGE.path}/read`))?.body,
  ).toMatchObject({ filters: { period: "year_to_date" }, blocks: ["0.0"] });
  expect(text()).toContain("Add to Your space");
  expect(text()).not.toContain("Copy as page block");
});

it("keeps a rating, once, and says the question is not kept", async () => {
  const { sent } = await asked();
  await says("Is this what you asked for?");
  await press("No");
  await says("Noted. Your question's text is not kept.");
  expect(sent).toContainEqual({
    path: `${ASK}/${ID}/rating`,
    body: { right: false },
  });
  expect(text()).not.toContain("Is this what you asked for?");
});

it("draws no block for a figure that is limited for this person", async () => {
  await asked({ data: REFUSED });
  await says("This figure is limited for you.");
  expect(text()).not.toContain("Made for this question");
  expect(panel()?.querySelector("[data-block]")).toBeNull();
  const why = panel()?.querySelector("details");
  expect(why?.open).toBe(false);
  expect(why?.textContent).toBe(`Why?${WHY}`);
  expect(text()).toContain("Open Net sales");
});

it.each<[string, AskAnswer | Response, string[], boolean]>([
  [
    "no answer",
    {
      outcome: "none",
      id: ID,
      banner: {
        heading: "Your data cannot answer this.",
        lines: ["What you asked for is not measured."],
      },
      open: ["shop.repeat_rate"],
    },
    [
      "Your data cannot answer this.",
      "What you asked for is not measured.",
      "Worth openingRepeat rate",
    ],
    false,
  ],
  [
    "a person's own limit",
    {
      outcome: "limit",
      limit: "person_month",
      resets_at: "2026-12-01T12:00:00Z",
    },
    [
      "You have used your questions for this month.",
      "They start again on 1 December. Search still works.",
    ],
    false,
  ],
  [
    "the day's limit",
    {
      outcome: "limit",
      limit: "project_day",
      resets_at: "2026-11-25T00:00:00Z",
    },
    ["Everybody's questions for today are used.", "They start again at"],
    false,
  ],
  [
    "an earlier question",
    { outcome: "in_flight" },
    ["Your earlier question is still being answered."],
    true,
  ],
  [
    "no reply",
    { outcome: "unreadable" },
    ["The assistant did not answer.", "Search still works."],
    true,
  ],
  [
    "too many questions",
    Response.json(
      { error: "rate_limited", message: "Rate limited." },
      { status: 429 },
    ),
    ["You have asked several questions in a minute."],
    true,
  ],
])("says %s in words", async (_what, answer, sentences, again) => {
  await asked({ answer });
  for (const sentence of sentences) await says(sentence);
  expect(panel()?.querySelector("button.ask-row") !== null).toBe(again);
});

it("drops the answer on Close, and when the question changes", async () => {
  const { router } = await asked();
  await says("Nobody has reviewed it.");
  await press("Close");
  await says(`Ask AI ${QUESTION}`);
  await press("Ask AI");
  await says("Nobody has reviewed it.");
  await act(async () => {
    await router.navigate({ to: "/search", search: { q: "returns" } });
  });
  await says("Ask AI returns");
  expect(text()).not.toContain("Nobody has reviewed it.");
});

it("takes no question longer than the api does", async () => {
  const { router } = await open();
  await says("Ask AI");
  await act(async () => {
    await router.navigate({ to: "/search", search: { q: "a".repeat(501) } });
  });
  await says("A question can be at most 500 characters.");
  expect(panel()?.querySelector("button")?.disabled).toBe(true);
});
