import type { Queryable } from "../services/freshness.js";
import { BLOCK_SEARCH_SQL } from "../services/search-blocks.js";
import {
  type AskList,
  LIST_MOST,
  type ListBlock,
  type ListMetric,
  metricKey,
  renderList,
} from "./list.js";

// A project whose list is over the cap sends what search finds for the
// question: its best blocks and metrics with their fields
// (docs/specs/2026-12-23-ask-in-search.md, decision 4). The ranking is search's
// own, over the same kind of words. Only the reader's own items are ranked, so
// a hidden one changes nothing.

/** The share of the list that blocks and their metrics may fill. */
const BLOCK_SHARE = 0.5;
/** Characters kept for the field lines. */
const FIELD_ROOM = 1000;

type Words = {
  n: number;
  head: string;
  questions: string;
  about: string;
  names: string;
  page: string;
};

/** The items' positions, those search finds best first and the rest after. */
async function ranked(
  db: Queryable,
  question: string,
  items: readonly Omit<Words, "n">[],
): Promise<number[]> {
  const { rows } = await db.query<{ n: number }>(BLOCK_SEARCH_SQL, [
    JSON.stringify(items.map((each, n) => ({ n, ...each }))),
    question,
  ]);
  const found = rows.map(({ n }) => n);
  const has = new Set(found);
  return [...found, ...items.keys()].filter(
    (n, at) => at < found.length || !has.has(n),
  );
}

export async function narrowList(
  db: Queryable,
  question: string,
  blocks: readonly ListBlock[],
  metrics: readonly ListMetric[],
  most = LIST_MOST,
): Promise<AskList> {
  const whole = renderList(blocks, metrics);
  if (whole.text.length <= most) return whole;
  const byKey = new Map(metrics.map((each) => [metricKey(each), each]));
  const [blockOrder, metricOrder] = await Promise.all([
    ranked(
      db,
      question,
      blocks.map((block) => {
        const measured = block.metrics.flatMap((key) => byKey.get(key) ?? []);
        return {
          head: [block.name, block.section ?? ""].join("\n"),
          questions: block.questions.join("\n"),
          about: "",
          names: [
            ...measured.flatMap((each) => [
              each.label,
              each.shortName ?? "",
              ...each.alsoCalled,
            ]),
            ...block.splitBy,
          ].join("\n"),
          page: block.page.title,
        };
      }),
    ),
    ranked(
      db,
      question,
      metrics.map((metric) => ({
        head: [metric.label, metric.shortName ?? ""].join("\n"),
        questions: "",
        about: metric.definition,
        names: [
          ...metric.alsoCalled,
          ...metric.splits.map(({ label }) => label),
        ].join("\n"),
        page: metric.dataset.replaceAll("_", " "),
      })),
    ),
  ]);

  // What one item adds to the text: its own line. The field lines are few and
  // shared, so room is left for them once.
  const lineLength = (list: AskList, ref: string) =>
    (list.text.split("\n").find((line) => line.startsWith(`${ref} | `))
      ?.length ?? 0) + 1;
  const costOfMetric = (metric: ListMetric) =>
    lineLength(renderList([], [metric]), "m1") + metric.splits.length * 4;
  const costOfBlock = (block: ListBlock) =>
    lineLength(renderList([block], []), "b1") + block.metrics.length * 5;
  const takenBlocks = new Set<number>();
  const takenMetrics = new Map<string, ListMetric>();
  let used = renderList([], []).text.length + FIELD_ROOM;
  for (const at of blockOrder) {
    const block = blocks[at];
    if (block === undefined) continue;
    const added = block.metrics.flatMap((key) => {
      const metric = byKey.get(key);
      return metric && !takenMetrics.has(key) ? [metric] : [];
    });
    const cost =
      costOfBlock(block) +
      added.reduce((sum, each) => sum + costOfMetric(each), 0);
    // One wide block must not shut out the smaller ones ranked after it.
    if (used + cost > most * BLOCK_SHARE) continue;
    used += cost;
    takenBlocks.add(at);
    for (const each of added) takenMetrics.set(metricKey(each), each);
  }
  const order = metricOrder.flatMap((at) => metrics[at] ?? []);
  for (const metric of order) {
    if (takenMetrics.has(metricKey(metric))) continue;
    const cost = costOfMetric(metric);
    if (used + cost > most) break;
    used += cost;
    takenMetrics.set(metricKey(metric), metric);
  }
  const render = () =>
    renderList(
      blocks.filter((_, at) => takenBlocks.has(at)),
      [...takenMetrics.values()],
    );
  // Field lines and longer references can add a little: drop the last taken.
  let list = render();
  while (list.text.length > most && takenMetrics.size > 0) {
    takenMetrics.delete([...takenMetrics.keys()].at(-1) ?? "");
    list = render();
  }
  return list;
}
