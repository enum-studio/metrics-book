// Grades the answers test/ask/measure.ts wrote. Stricter than the first
// measurement: the period and comparison must be the accepted ones, the
// "only part" banner must show where it should and nowhere else, a typed value
// must have been matched, and a block a page has must be one that was recorded
// as answering.
//
//   pnpm exec tsx test/ask/grade.ts --out DIR

import { readFileSync } from "node:fs";
import { join, resolve as path } from "node:path";
import { parseArgs } from "node:util";
import type { Answer } from "../../src/ask/build.js";
import { unshown } from "../../src/ask/build.js";
import { readProject } from "./project.js";
import { type Expected, keyedQuestions } from "./questions.js";

const { values: options } = parseArgs({
  options: {
    out: { type: "string" },
    project: { type: "string", default: "templates/ecommerce" },
  },
});
if (!options.out) throw new Error("--out is needed");
const root = path(import.meta.dirname, "../../../..");
const { pages, blocks, shown } = await readProject(path(root, options.project));
const questions = keyedQuestions(pages);

type Row = {
  id: string;
  run: number;
  seconds: number;
  usd: number | null;
  why: string | null;
  commit: string;
  changed: boolean;
  answer: Answer | null;
};
const rows = readFileSync(join(options.out, "results.jsonl"), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Row);

const name = (field: string) => field.slice(field.indexOf(".") + 1);
const placeOf = (page: string, place: string) => {
  const [section = 0, block = 0] = place.split(".").map(Number);
  return `${page} ${String(section + 1)}.${String(block + 1)}`;
};

/** What the person would see, and the parts a key is held against. */
function seen(answer: Answer) {
  if (answer.outcome === "none")
    return { metrics: [], splits: [], words: "no answer" };
  if (answer.outcome === "found") {
    const block = blocks.find(
      (each) => each.page.path === answer.page && each.place === answer.place,
    );
    const hidden = new Set(
      (block ? unshown(block, answer.choice) : []).map(({ field }) => field),
    );
    const fields = [
      ...(shown.get(`${answer.page} ${answer.place}`) ?? []).filter(
        (field) => !hidden.has(field),
      ),
      ...(answer.choice ? [answer.choice] : []),
      ...answer.filters.map(({ field }) => field),
    ];
    return {
      metrics: (block?.metrics ?? []).map(name),
      splits: fields.map(name),
      words: `block ${placeOf(answer.page, answer.place)} "${block?.name ?? "?"}"`,
    };
  }
  const { kind, metrics, rows: by, columns, values } = answer.selection;
  const splits = [by, columns].flatMap((field) =>
    field === null ? [] : [field],
  );
  return {
    metrics: metrics.map(name),
    splits: [...splits, ...values.map(({ field }) => field)].map(name),
    words: `new ${kind} of ${metrics.map(name).join(", ")}${splits.length ? ` by ${splits.map(name).join(" and ")}` : ""}${values.length ? ` for ${values.flatMap((each) => each.values).join(", ")}` : ""}`,
  };
}

function judge(key: Expected, row: Row) {
  const { answer } = row;
  if (!answer)
    return {
      right: false,
      whole: false,
      words: `failed: ${row.why ?? "?"}`,
      notes: ["failed"],
    };
  const view = seen(answer);
  const part = answer.outcome !== "none" && answer.gaps.length > 0;
  const notes: string[] = [];
  if (!key.outcomes.includes(answer.outcome))
    notes.push(`${answer.outcome}, wanted ${key.outcomes.join(" or ")}`);
  if (answer.outcome !== "none") {
    if (answer.outcome === "found") {
      const place = placeOf(answer.page, answer.place);
      if (key.places?.length && !key.places.includes(place))
        notes.push("not a recorded block");
      if (key.pages && !key.pages.includes(answer.page))
        notes.push("another page");
    }
    if (key.metrics && !key.metrics.some((each) => view.metrics.includes(each)))
      notes.push("metric");
    for (const group of key.splits ?? [])
      if (!group.some((each) => view.splits.includes(each)))
        notes.push(`not split by ${group[0] ?? ""}`);
    if (key.period && !key.period.includes(answer.period))
      notes.push(`period ${String(answer.period)}`);
    if (key.compare && !key.compare.includes(answer.compare))
      notes.push(`compare ${String(answer.compare)}`);
    if (key.banner === true && !part) notes.push("banner missing");
    if (key.banner === false && part) notes.push("banner not needed");
  }
  if (key.values) {
    const found = new Set(
      answer.outcome === "none" ? [] : answer.values.map(({ value }) => value),
    );
    if (
      !key.values.every((each) => found.has(each)) ||
      answer.gaps.some(({ code }) => code === "value_not_found")
    )
      notes.push("typed value not found");
  }
  const banner = part
    ? ` [part: ${answer.gaps.map((gap) => [gap.code, gap.metric, gap.field, gap.typed].filter(Boolean).join(" ")).join("; ")}]`
    : "";
  const when =
    answer.outcome === "none"
      ? ` (${answer.gaps.map(({ code }) => code).join(", ")})`
      : ` <${answer.period ?? "-"}/${answer.compare ?? "-"}>`;
  return {
    right: notes.length === 0,
    whole: answer.outcome !== "none" && !part,
    words: `${view.words}${when}${banner}`,
    notes,
  };
}

const graded = rows.map((row) => {
  const key = questions.find((each) => each.id === row.id);
  if (!key) throw new Error(`no key for ${row.id}`);
  return { key, row, ...judge(key, row) };
});
const runs = [...new Set(rows.map((row) => row.run))].sort();
const sets = [...new Set(graded.map(({ key }) => key.set ?? ""))];
const out: string[] = [];
out.push(
  `commit ${rows[0]?.commit ?? "?"}${rows.some((row) => row.changed) ? " with changes not committed" : ""}`,
);
for (const set of sets) {
  const of = graded.filter((each) => each.key.set === set);
  for (const run of runs) {
    const here = of.filter((each) => each.row.run === run);
    const count = (yes: (each: (typeof here)[number]) => boolean) =>
      here.filter(yes).length;
    const none = here.filter((each) => each.key.outcomes.join() === "none");
    const other = here.filter((each) => each.key.outcomes.join() !== "none");
    out.push(
      `${set}, run ${String(run)}: right ${String(count((each) => each.right))}/${String(here.length)}` +
        (none.length && other.length
          ? ` (with an answer ${String(other.filter((each) => each.right).length)}/${String(other.length)}, "cannot answer" ${String(none.filter((each) => each.right).length)}/${String(none.length)})`
          : "") +
        `; wrong and shown as whole ${String(count((each) => !each.right && each.whole))}; banner not needed ${String(count((each) => each.notes.includes("banner not needed")))}, missing ${String(count((each) => each.notes.includes("banner missing")))}`,
    );
  }
}
const wrongWhole = new Set(
  graded.filter((each) => !each.right && each.whole).map(({ key }) => key.id),
);
out.push(
  `wrong and shown as whole in any run: ${String(wrongWhole.size)} of ${String(questions.length)} questions (${((100 * wrongWhole.size) / questions.length).toFixed(1)}%)`,
);
const times = rows.map((row) => row.seconds).sort((a, b) => a - b);
const at = (share: number) =>
  (times[Math.ceil(times.length * share) - 1] ?? 0).toFixed(1);
out.push(
  `${String(rows.length)} calls, ${String(rows.filter((row) => row.why).length)} failed; seconds median ${at(0.5)}, p95 ${at(0.95)}, most ${at(1)}; ${rows.reduce((sum, row) => sum + (row.usd ?? 0), 0).toFixed(3)} USD at list prices`,
);
out.push("", "Every answer that was not right:");
for (const { key } of new Map(
  graded.map((each) => [each.key.id, each]),
).values()) {
  const wrong = graded.filter((each) => each.key.id === key.id && !each.right);
  if (wrong.length === 0) continue;
  out.push(`${key.id}: ${key.question}`);
  const same = new Map<string, number>();
  for (const each of wrong) {
    const line = `${each.words} -- ${each.notes.join(", ")}${each.whole ? " (shown as whole)" : ""}`;
    same.set(line, (same.get(line) ?? 0) + 1);
  }
  for (const [line, count] of same)
    out.push(`   ${String(count)} of ${String(runs.length)}: ${line}`);
}
process.stdout.write(`${out.join("\n")}\n`);
