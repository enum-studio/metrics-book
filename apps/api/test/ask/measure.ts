// Step 0 of Ask AI (docs/specs/2026-12-23-ask-in-search.md, "Execution"): asks
// a set of questions through the real list, client, reply and builder code and
// writes one line per question and run to results.jsonl: what the model
// replied, what the person would see, what it cost and how long it took. It
// queries no warehouse and reads no data.
//
//   pnpm exec tsx test/ask/measure.ts --relay URL --token-file FILE \
//     --out DIR [--runs 3] [--questions FILE] [--max-usd 0.6]
//
// --questions is a JSON list of {"id", "q"}; without it, the trial's and the
// pages' questions, which test/ask/grade.ts grades. The calls go to a local
// relay that holds the provider's key, so this script never sees it.

import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve as path } from "node:path";
import { parseArgs } from "node:util";
import { stringify } from "yaml";
import { type Answer, resolve, unshown } from "../../src/ask/build.js";
import { createClaude } from "../../src/ask/claude.js";
import { LIST_MOST, renderList } from "../../src/ask/list.js";
import type { Usage } from "../../src/ask/provider.js";
import {
  INSTRUCTIONS,
  messageOf,
  readReply,
  REPLY_SCHEMA,
} from "../../src/ask/reply.js";
import { bannerOf } from "../../src/ask/words.js";
import type { guardedFetch } from "../../src/http/guarded-fetch.js";
import { readProject } from "./project.js";
import { askedQuestions, keyedQuestions, today } from "./questions.js";

const { values: options } = parseArgs({
  options: {
    relay: { type: "string" },
    "token-file": { type: "string" },
    out: { type: "string" },
    runs: { type: "string", default: "3" },
    questions: { type: "string" },
    project: { type: "string", default: "templates/ecommerce" },
    "max-usd": { type: "string", default: "0.6" },
    list: { type: "boolean", default: false },
  },
});
const root = path(import.meta.dirname, "../../../..");
/** The one model the costs below are priced for. */
const MODEL = "claude-sonnet-5-6";
const { pages, metrics, blocks, shown, project } = await readProject(
  path(root, options.project),
);
const list = renderList(blocks, metrics);
process.stderr.write(
  `list: ${String(list.text.length)} characters of ${String(LIST_MOST)}, ${String(blocks.length)} blocks, ${String(metrics.length)} metrics, ${String(list.refs.fields.size)} fields\n`,
);
if (options.list) {
  process.stdout.write(`${list.text}\n`);
  process.exit(0);
}
const { relay, out } = options;
const tokenFile = options["token-file"];
if (!relay || !out || !tokenFile)
  throw new Error("--relay, --token-file and --out are needed");
if (list.text.length > LIST_MOST)
  throw new Error("this list needs narrowing, which this runner does not do");
const runs = Number(options.runs);
const budget = Math.round(Number(options["max-usd"]) * 1_000_000);
if (!Number.isInteger(runs) || runs < 1 || !(budget > 0))
  throw new Error("--runs and --max-usd must be positive numbers");
const token = readFileSync(tokenFile, "utf8").trim();

/** The provider's call, sent to the relay instead, with its token and no key. */
const send: typeof guardedFetch = async (_, init) =>
  fetch(`${relay}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-relay-token": token,
    },
    body: init?.body ?? "",
    signal: AbortSignal.timeout(120_000),
  });
const provider = createClaude({
  apiKey: "relay",
  model: MODEL,
  fetch: send,
});

/** Micro-dollars at Claude Sonnet 5.6's list prices, rounded up. */
const cost = ({ input, cache_write, cache_read, output }: Usage) =>
  Math.ceil((input * 20 + cache_write * 25 + cache_read + output * 100) / 10);
/** More than one question can cost: a written cache and a long answer. */
const ONE_MOST = 70_000;
const commit = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
}).trim();
const changed = execFileSync(
  "git",
  ["status", "--porcelain", "apps/api/src/ask", "apps/api/src/services"],
  { cwd: root, encoding: "utf8" },
).trim();
const questions = options.questions
  ? askedQuestions(options.questions)
  : keyedQuestions(pages);
const day = today();
mkdirSync(out, { recursive: true });
const results = join(out, "results.jsonl");

/** What the person would see of an answer, in names. */
function seen(answer: Answer) {
  const banner = bannerOf(answer);
  const shared = {
    outcome: answer.outcome,
    banner: banner !== null,
    banner_text: banner && [banner.heading, ...banner.lines].join(" "),
  };
  if (answer.outcome === "none") return shared;
  const read = {
    period: answer.period,
    compare: answer.compare,
    values_found: answer.values.filter(({ value }) => value !== null),
    values_not_found: answer.values.filter(({ value }) => value === null),
  };
  if (answer.outcome === "made") {
    const { metrics: held, rows, columns } = answer.selection;
    return {
      ...shared,
      ...read,
      block_yaml: stringify([answer.block]),
      metrics: held,
      splits: [rows, columns].filter((each) => each !== null),
    };
  }
  const block = blocks.find(
    (each) => each.page.path === answer.page && each.place === answer.place,
  );
  const hidden = new Set(block ? unshown(block, answer.choice) : []);
  const [section = 0, at = 0] = answer.place.split(".").map(Number);
  return {
    ...shared,
    ...read,
    page: answer.page,
    /** `<section>.<block>`, counted from 1 as the page file lists them. */
    block: `${String(section + 1)}.${String(at + 1)}`,
    block_name: block?.name,
    metrics: block?.metrics ?? [],
    choice: answer.choice,
    splits: (shown.get(`${answer.page} ${answer.place}`) ?? []).filter(
      (field) => !hidden.has(field),
    ),
    filters: answer.filters,
  };
}

// A run that stopped goes on where it was: what is written is not asked again.
// A call that got no answer is set aside and asked once more. Both count
// against the budget, and a call with no status may have been charged. So may
// one that a killed run never wrote down: each call is noted before it starts.
type Kept = {
  commit: string;
  run: number;
  id: string;
  question: string;
  why: string | null;
  status?: number;
  usd: number | null;
};
const read = (file: string) =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Kept)
    : [];
const failed = join(out, "failed.jsonl");
const kept = read(results);
const asked = new Map(questions.map((each) => [each.id, each.question]));
if (
  kept.some(
    (row) => row.commit !== commit || asked.get(row.id) !== row.question,
  )
)
  throw new Error(
    `${results} holds another commit or other questions; give a new --out`,
  );
const lines = (rows: readonly Kept[]) =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const unanswered = kept.filter((row) => row.why === "unavailable");
if (unanswered.length > 0) {
  appendFileSync(failed, lines(unanswered));
  writeFileSync(
    results,
    lines(kept.filter((row) => row.why !== "unavailable")),
  );
}
const started = join(out, "started.jsonl");
const unwritten = Math.max(
  0,
  read(started).length - read(results).length - read(failed).length,
);
const done = new Set(
  read(results).map((row) => `${String(row.run)} ${row.id}`),
);
let spent = [...read(results), ...read(failed)].reduce(
  (sum, row) =>
    sum +
    (row.usd === null
      ? row.status === undefined
        ? ONE_MOST
        : 0
      : Math.round(row.usd * 1_000_000)),
  unwritten * ONE_MOST,
);
let skipped = 0;

async function one(run: number, question: (typeof questions)[number]) {
  if (done.has(`${String(run)} ${question.id}`)) return;
  if (spent + ONE_MOST > budget) {
    skipped += 1;
    return;
  }
  spent += ONE_MOST;
  appendFileSync(started, `${JSON.stringify({ run, id: question.id })}\n`);
  const from = performance.now();
  const got = await provider.ask({
    instructions: INSTRUCTIONS,
    list: list.text,
    question: messageOf(day, question.question),
    schema: REPLY_SCHEMA,
    maxOutputTokens: 2000,
  });
  const ms = Math.round(performance.now() - from);
  // A refused call costs nothing. One that just stopped keeps what was held.
  if (got.usage) spent += cost(got.usage) - ONE_MOST;
  else if ("why" in got && got.status !== undefined) spent -= ONE_MOST;
  const reply = "reply" in got ? readReply(got.reply) : null;
  // A fault in the code below must not lose a paid reply.
  let judged: Record<string, unknown> = {};
  try {
    const answer = reply && resolve(reply, list, question.question, project);
    judged = { ...(answer && seen(answer)), answer };
  } catch (fault) {
    judged = { answer: null, fault: String(fault) };
  }
  appendFileSync(
    results,
    `${JSON.stringify({
      commit,
      changed: changed !== "",
      list: list.text.length,
      id: question.id,
      question: question.question,
      run,
      seconds: ms / 1000,
      usd: got.usage ? cost(got.usage) / 1_000_000 : null,
      usage: got.usage ?? null,
      model: got.model ?? null,
      why: "why" in got ? got.why : reply === null ? "unreadable" : null,
      status: "why" in got ? got.status : undefined,
      raw: "reply" in got ? got.reply : null,
      ...judged,
    })}\n`,
  );
}

for (let run = 1; run <= runs; run += 1) {
  const [first, ...rest] = questions;
  if (first === undefined) break;
  // The first call writes the cache before the others read it.
  await one(run, first);
  for (let at = 0; at < rest.length; at += 4)
    await Promise.all(rest.slice(at, at + 4).map((each) => one(run, each)));
  process.stderr.write(
    `run ${String(run)}: ${(spent / 1_000_000).toFixed(3)} USD so far\n`,
  );
}
if (skipped > 0)
  process.stderr.write(
    `stopped at the budget: ${String(skipped)} asks were not made\n`,
  );
