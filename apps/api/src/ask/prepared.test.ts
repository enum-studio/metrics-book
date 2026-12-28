import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { parse } from "yaml";
import type { ListBlock, ListMetric } from "./list.js";
import { createPreparedAnswers, PREPARED } from "./prepared.js";

// The questions of an open demo's assistant, over the sample's own page files.

const PAGES = [
  "products/overview",
  "management/overview",
  "operations/performance",
  "management/retention",
];
type Block = Record<string, { about?: { question?: string }[] }>;
type PageFile = { sections: { title?: string; blocks: Block[] }[] };

const blocks: ListBlock[] = PAGES.flatMap((path) => {
  const file = fileURLToPath(
    new URL(
      `../../../../examples/ecommerce/pages/${path}.yml`,
      import.meta.url,
    ),
  );
  const page = parse(readFileSync(file, "utf8")) as PageFile;
  return page.sections.flatMap(({ title, blocks: held }, section) =>
    held.map((block, at) => ({
      page: { path, title: path },
      place: `${String(section)}.${String(at)}`,
      key: "0123456789ab",
      section: title,
      name: title ?? path,
      kind: Object.keys(block)[0] ?? "",
      questions: Object.values(block).flatMap(({ about = [] }) =>
        about.flatMap(({ question }) => question ?? []),
      ),
      metrics: ["ecommerce_sales.number_of_orders"],
      splitBy: [],
      choices: [],
      buttons: [],
      filters: [],
    })),
  );
});
const orders: ListMetric = {
  dataset: "ecommerce_sales",
  name: "number_of_orders",
  label: "Number of orders",
  shortName: null,
  alsoCalled: [],
  definition: "Orders placed.",
  splits: [],
};

async function answers(
  seen: ListBlock[],
  metrics: ListMetric[],
  fails?: { limited?: true; broken?: true },
) {
  const recorded: unknown[] = [];
  const read = createPreparedAnswers({
    view: {
      metricsOf: () =>
        Promise.resolve({
          metrics,
          fields: new Map(),
          datasets: new Set<string>(),
          queryable: new Set<string>(),
        }),
      blocksOf: () =>
        fails?.broken
          ? Promise.reject(new Error("the database said something private"))
          : Promise.resolve({ blocks: seen }),
    },
    audit: {
      record: (event) => {
        recorded.push([event.action, event.decision, event.status]);
        return Promise.resolve();
      },
    },
    limiter: {
      take: () =>
        Promise.resolve(
          fails?.limited
            ? { allowed: false, retryAfter: 7 }
            : { allowed: true },
        ),
    },
  });
  const got = await read(
    {
      kind: "anonymous",
      id: "anonymous",
      roles: ["viewer"],
      attributes: {},
      via: "api",
      client_id: null,
    },
    "request",
  ).catch((error: unknown) => error);
  if (got instanceof Error) return { error: got, recorded, questions: [] };
  return { ...(got as Awaited<ReturnType<typeof read>>), recorded };
}

it("answers every question from the sample's pages, and says what no data can", async () => {
  const { questions, recorded, ...rest } = await answers(blocks, [orders]);
  expect(rest).toEqual({ name: "Mira" });
  expect(questions.map(({ question }) => question)).toEqual(
    PREPARED.map(({ question }) => question),
  );
  expect(questions.map(({ answer }) => [answer.outcome, answer.page])).toEqual([
    ...PAGES.map((page) => ["found", page]),
    ["none", undefined],
  ]);
  expect(questions.map(({ answer }) => answer.banner)).toEqual([
    null,
    null,
    null,
    null,
    {
      heading: "Your data cannot answer this.",
      lines: ["There is no forecast."],
    },
  ]);
  expect(questions.at(-1)?.answer.open).toEqual([
    "ecommerce_sales.number_of_orders",
  ]);
  // No question was asked, so there is nothing to rate.
  expect(questions.every(({ answer }) => answer.id === undefined)).toBe(true);
  expect(recorded).toEqual([["ask_prepared", "allow", "ok"]]);
});

it("leaves out a question whose block or metric the reader may not see", async () => {
  const [first] = PAGES;
  const { questions } = await answers(
    blocks.filter(({ page }) => page.path !== first),
    [],
  );
  expect(questions.map(({ answer }) => answer.page)).toEqual(PAGES.slice(1));
});

it.each([
  ["rate_limited", 429, { limited: true }],
  ["service_unavailable", 503, { broken: true }],
] as const)(
  "puts a read that fails on record as %s",
  async (_, status, fails) => {
    const { error, recorded } = await answers(blocks, [orders], fails);
    expect(error).toMatchObject({ status });
    expect(String(error?.message)).not.toContain("private");
    expect(recorded).toEqual([
      ["ask_prepared", "deny", (error as unknown as { code: string }).code],
    ]);
  },
);
