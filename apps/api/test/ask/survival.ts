// How often the right block or metric survives the narrowing, on a made-up
// project five times the sample shop's size. It asks no model. It needs the
// test Postgres, for search's own ranking:
//
//   pnpm exec tsx test/ask/survival.ts

import { join, resolve as path } from "node:path";
import pg from "pg";
import {
  LIST_MOST,
  type ListBlock,
  type ListMetric,
  metricKey,
  renderList,
} from "../../src/ask/list.js";
import { narrowList } from "../../src/ask/narrow.js";
import { startDatabase, superuserUrl } from "../database.js";
import { readProject } from "./project.js";
import { keyedQuestions } from "./questions.js";

const root = path(import.meta.dirname, "../../../..");
const { pages, metrics, blocks } = await readProject(
  join(root, "templates/ecommerce"),
);
const questions = keyedQuestions(pages);

/** The same shop again for another line of business: the hardest neighbours. */
function line(name: string) {
  const dataset = (each: string) => `${name.toLowerCase()}_${each}`;
  return {
    metrics: metrics.map((metric) => ({
      ...metric,
      dataset: dataset(metric.dataset),
      label: `${name} ${metric.label.toLowerCase()}`,
      shortName:
        metric.shortName && `${name} ${metric.shortName.toLowerCase()}`,
      alsoCalled: metric.alsoCalled.map((each) => `${name} ${each}`),
    })),
    blocks: blocks.map((block) => ({
      ...block,
      page: {
        path: `${name.toLowerCase()}/${block.page.path}`,
        title: `${name} ${block.page.title.toLowerCase()}`,
      },
      name: `${name} ${block.name.toLowerCase()}`,
      questions: block.questions.map((each) => `${name}: ${each}`),
      metrics: block.metrics.map(dataset),
    })),
  };
}

/** Other parts of a business, made from words: they share few with the shop's. */
function other(domain: string, things: readonly string[]) {
  const measures = [
    ["count", "How many"],
    ["rate", "The share of"],
    ["total cost", "What we pay for"],
    ["average time", "How long it takes to handle"],
    ["backlog", "The open"],
    ["overdue share", "The late part of"],
  ] as const;
  const made: ListMetric[] = things.flatMap((thing) =>
    measures.map(([measure, start]) => ({
      dataset: domain,
      name: `${thing}_${measure}`.replaceAll(" ", "_"),
      label: `${thing} ${measure}`,
      shortName: null,
      alsoCalled: [],
      definition: `${start} ${thing}s in the period.`,
      splits: [
        { field: `${domain}.team`, label: "Team" },
        { field: `${domain}.site`, label: "Site" },
      ],
    })),
  );
  const shown: ListBlock[] = things.flatMap((thing, at) =>
    ["this period", "over time", "by team"].map((view, v) => ({
      page: { path: `${domain}/${String(at)}`, title: `${domain} ${thing}s` },
      place: `0.${String(v)}`,
      key: "0123456789ab",
      section: `${thing}s ${view}`,
      name: `${thing}s ${view}`,
      kind: ["kpi_tiles", "trend", "table"][v] ?? "table",
      questions: [`How are our ${thing}s ${view}?`],
      metrics: made.slice(at * 6, at * 6 + 4).map(metricKey),
      splitBy: ["Team"],
      choices: [],
      buttons: [],
      filters: [],
    })),
  );
  return { metrics: made, blocks: shown };
}

const others = [
  other("people", [
    "employee",
    "hire",
    "leaver",
    "absence",
    "shift",
    "course",
    "payslip",
    "vacancy",
    "review",
    "contract",
    "benefit",
    "timesheet",
    "interview",
    "onboarding",
    "grievance",
    "bonus",
    "secondment",
    "apprentice",
    "pension",
  ]),
  other("helpdesk", [
    "ticket",
    "agent",
    "call",
    "chat",
    "escalation",
    "article",
    "survey",
    "handover",
    "queue",
    "script",
    "macro",
    "callback",
    "outage",
    "incident",
    "problem",
    "change",
    "release",
    "asset",
    "licence",
  ]),
  other("fleet", [
    "truck",
    "route",
    "pallet",
    "driver",
    "depot",
    "trailer",
    "inspection",
    "fuel card",
    "toll",
    "breakdown",
    "tyre",
    "service",
    "permit",
    "fine",
    "load",
    "docking",
    "manifest",
    "container",
    "seal",
  ]),
  other("accounts", [
    "invoice",
    "supplier",
    "payment run",
    "journal",
    "accrual",
    "claim",
    "expense",
    "budget line",
    "cost centre",
    "audit finding",
    "bank account",
    "loan",
    "lease",
    "tax filing",
    "credit note",
    "dunning letter",
    "write off",
    "asset tag",
    "covenant",
  ]),
];
const lines = ["Wholesale", "Marketplace", "Outlet", "Franchise"].map(line);

/** Mixed evenly, so neither the shop nor its neighbours come first. */
function mixed<T>(groups: readonly (readonly T[])[]): T[] {
  const out: T[] = [];
  const most = Math.max(...groups.map((each) => each.length));
  for (let at = 0; at < most; at += 1)
    for (let g = 0; g < groups.length; g += 1) {
      const each = groups[(g + at) % groups.length]?.[at];
      if (each !== undefined) out.push(each);
    }
  return out;
}

startDatabase();
const db = new pg.Client({ connectionString: superuserUrl() });
await db.connect();
const shop = renderList(blocks, metrics).text.length;
for (const [title, added] of [
  ["four other parts of a business", others],
  ["the same shop in four other lines of business", lines],
] as const) {
  const allBlocks = mixed([blocks, ...added.map((each) => each.blocks)]);
  const allMetrics = [metrics, ...added.map((each) => each.metrics)].flat();
  const whole = renderList(allBlocks, allMetrics).text.length;
  process.stdout.write(
    `\n${title}: ${String(allBlocks.length)} blocks, ${String(allMetrics.length)} metrics, ${String(whole)} characters (${(whole / shop).toFixed(1)} times the shop's ${String(shop)}; the cap is ${String(LIST_MOST)})\n`,
  );
  const counts = new Map<
    string,
    [number, number, number, number, number, number]
  >();
  const lost: string[] = [];
  let longest = 0;
  const times: number[] = [];
  for (const key of questions) {
    const places = key.places ?? [];
    const onPage = key.pages ?? [];
    const wanted = key.metrics ?? [];
    if (!places.length && !onPage.length && !wanted.length) continue;
    const started = performance.now();
    const list = await narrowList(db, key.question, allBlocks, allMetrics);
    times.push(performance.now() - started);
    longest = Math.max(longest, list.text.length);
    const block = [...list.refs.blocks.values()].some((each) => {
      const [section = 0, at = 0] = each.place.split(".").map(Number);
      return (
        places.includes(
          `${each.page.path} ${String(section + 1)}.${String(at + 1)}`,
        ) || onPage.includes(each.page.path)
      );
    });
    const metric = [...list.refs.metrics.values()].some(
      (each) => wanted.includes(each.name) && metrics.includes(each),
    );
    const set = key.set === "page question" ? "page questions" : "trial";
    const held = counts.get(set) ?? [0, 0, 0, 0, 0, 0];
    const hasBlock = places.length > 0 || onPage.length > 0;
    held[0] += hasBlock && block ? 1 : 0;
    held[1] += hasBlock ? 1 : 0;
    held[2] += wanted.length > 0 && metric ? 1 : 0;
    held[3] += wanted.length > 0 ? 1 : 0;
    held[4] += block || metric ? 1 : 0;
    held[5] += 1;
    counts.set(set, held);
    if (!block && !metric) lost.push(key.question);
  }
  for (const [set, [b, bs, m, ms, e, es]] of counts)
    process.stdout.write(
      `  ${set}: a right block kept ${String(b)}/${String(bs)}, a right metric kept ${String(m)}/${String(ms)}, one of the two ${String(e)}/${String(es)}\n`,
    );
  process.stdout.write(
    `  longest list ${String(longest)} characters; narrowing took ${Math.max(...times).toFixed(0)} ms at most\n  lost: ${lost.join(" | ") || "none"}\n`,
  );
}
await db.end();
