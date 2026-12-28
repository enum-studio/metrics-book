// What a model is told a person may see, and what each reference on it stands
// for (docs/specs/2026-12-23-ask-in-search.md, decision 4). Everything here is
// given what the reader may see: it decides nothing about access. No number, no
// stored value, no owner, tag or formula goes on the list.
import { cutOutsideLinks, namedReferences } from "@metrics-book/charts";
import type { Opens } from "../services/block-opens.js";

/** The most characters a list holds; a larger project is narrowed to fit. */
export const LIST_MOST = 60_000;

export type ListMetric = {
  dataset: string;
  name: string;
  label: string;
  shortName: string | null;
  alsoCalled: readonly string[];
  definition: string;
  /** The `model.field`s it may be split or filtered by, as splitsOf gives them. */
  splits: readonly Split[];
  /** It has no date, so no period narrows it. */
  undated?: true;
};

export type Split = {
  field: string;
  label: string;
  /** The name a page file limits this metric by, where it offers one. */
  breakdown?: string;
  /** The type of the field's values, as the semantic layer names it. */
  type?: string;
};

export type ListBlock = {
  page: { path: string; title: string };
  /** `<section>.<block>`, counted from 0 in the reader's view of the page. */
  place: string;
  /** What a link and a search hit carry for this block, as the reader has it. */
  key: string;
  section: string | undefined;
  name: string;
  kind: string;
  questions: readonly string[];
  /** Its metrics, as `dataset.metric`. */
  metrics: readonly string[];
  /** The fields it shows, by their labels. */
  splitBy: readonly string[];
  /** The splits a reader switches between, and the field each reads. */
  /** A table's split buttons; `splitLabel` is the label of the field. */
  choices: readonly {
    label: string;
    field: string;
    splitLabel: string;
    /** The press that puts the block on this split. */
    opens?: Opens;
  }[];
  /** Every split button's field, in order: the table opens on the first. */
  buttons: readonly string[];
  /** The fields the page's own filters narrow. */
  filters: readonly string[];
};

export type Refs = {
  blocks: ReadonlyMap<string, ListBlock>;
  choices: ReadonlyMap<string, { block: string; field: string }>;
  metrics: ReadonlyMap<string, ListMetric>;
  /** A field reference stands for one label. */
  fields: ReadonlyMap<string, string>;
  /** For each metric reference: which `model.field` a field reference means. */
  splits: ReadonlyMap<string, ReadonlyMap<string, string>>;
};

export type AskList = { text: string; refs: Refs };

export type FieldNode = {
  label: string;
  /** The datasets whose queries can name it. */
  datasets: readonly string[];
  hidden: boolean;
  /** Its policy tags. A tagged field is never a split. */
  tags: readonly string[];
  type?: string | undefined;
};

const READ_IT_BY = /\*\*Read it by:\*\*[ \t]*(.*)/u;

/**
 * What a metric's definition declares it can be split or filtered by: the
 * dimensions of its `Read it by` line, which `mb check` holds to its dataset,
 * and the breakdowns the built catalog resolved for it, which a metric's own
 * list has already narrowed. The date is the period, not a split.
 */
export function splitsOf(
  metric: {
    dataset: string;
    description: string;
    date?: string | undefined;
    breakdowns?: Readonly<Record<string, string>> | undefined;
  },
  fields: ReadonlyMap<string, FieldNode>,
): Split[] {
  const offered = Object.entries(metric.breakdowns ?? {});
  const breakdowns = offered.map(([, field]) => field);
  const named = (READ_IT_BY.exec(metric.description)?.[1] ?? "")
    .split(",")
    .map((each) => each.trim().replaceAll("`", ""))
    .filter((each) => each !== "");
  const resolve = (name: string): string | undefined => {
    if (name.includes(".")) return name;
    const ends = (field: string) => field.endsWith(`.${name}`);
    return (
      breakdowns.find(ends) ??
      (fields.has(`${metric.dataset}.${name}`)
        ? `${metric.dataset}.${name}`
        : [...fields.keys()]
            .sort()
            .find(
              (field) =>
                ends(field) &&
                fields.get(field)?.datasets.includes(metric.dataset) === true,
            ))
    );
  };
  const splits = new Map<string, Split>();
  for (const name of [...breakdowns, ...named]) {
    const field = resolve(name);
    if (field === undefined || field === metric.date) continue;
    const node = fields.get(field);
    if (node === undefined || node.hidden || node.tags.length > 0) continue;
    // One field a label: a reader could not tell two apart.
    const key = node.label.toLowerCase();
    if (splits.has(key)) continue;
    const breakdown = offered.find(
      ([, each]) => (resolve(each) ?? each) === field,
    )?.[0];
    splits.set(key, {
      field,
      label: node.label,
      ...(breakdown !== undefined && { breakdown }),
      ...(node.type !== undefined && { type: node.type }),
    });
  }
  return [...splits.values()];
}

/** A definition's first sentence, its links as words. */
const firstSentence = (definition: string): string =>
  cutOutsideLinks(definition, (words) => {
    const plain = namedReferences(words).replace(/\s+/gu, " ").trim();
    return plain.split(/(?<=\.)\s/u)[0] ?? "";
  });

/** A text on one line of the list: nothing in it can start a line or a column. */
const cell = (text: string) =>
  text
    .replace(/[\p{Cc}\p{Zl}\p{Zp}|]+/gu, " ")
    .replace(/ {2,}/gu, " ")
    .trim()
    .slice(0, 240);

export const metricKey = ({ dataset, name }: ListMetric) =>
  `${dataset}.${name}`;

/**
 * The list as text, and what its references stand for. The same input gives the
 * same bytes, so a provider's cache holds it.
 */
export function renderList(
  blocks: readonly ListBlock[],
  metrics: readonly ListMetric[],
): AskList {
  const metricRefs = new Map<string, ListMetric>();
  const metricRefOf = new Map<string, string>();
  const fieldRefs = new Map<string, string>();
  const fieldRefOf = new Map<string, string>();
  const splits = new Map<string, Map<string, string>>();
  const ordered = [...metrics].sort((a, b) =>
    metricKey(a) < metricKey(b) ? -1 : 1,
  );
  const metricLines = ordered.map((metric, index) => {
    const ref = `m${String(index + 1)}`;
    metricRefs.set(ref, metric);
    metricRefOf.set(metricKey(metric), ref);
    const own = new Map<string, string>();
    for (const { field, label } of metric.splits) {
      const key = cell(label).toLowerCase();
      let fieldRef = fieldRefOf.get(key);
      if (fieldRef === undefined) {
        fieldRef = `f${String(fieldRefOf.size + 1)}`;
        fieldRefOf.set(key, fieldRef);
        fieldRefs.set(fieldRef, cell(label));
      }
      own.set(fieldRef, field);
    }
    splits.set(ref, own);
    return [
      ref,
      cell(metric.label),
      cell(metric.shortName ?? ""),
      cell(metric.alsoCalled.join(", ")),
      metric.dataset,
      cell(firstSentence(metric.definition)),
      [...own.keys()].join(" ") || "by date only",
    ].join(" | ");
  });
  const blockRefs = new Map<string, ListBlock>();
  const choices = new Map<string, { block: string; field: string }>();
  const blockLines = blocks.map((block, index) => {
    const ref = `b${String(index + 1)}`;
    blockRefs.set(ref, block);
    const offered = block.choices.map(({ label, field }) => {
      const choice = `c${String(choices.size + 1)}`;
      choices.set(choice, { block: ref, field });
      return `${choice} ${cell(label)}`;
    });
    const held = block.metrics.flatMap((each) => metricRefOf.get(each) ?? []);
    return [
      ref,
      `page: ${cell(block.page.title)}`,
      `section: ${cell(block.section ?? "")}`,
      `name: ${cell(block.name)}`,
      block.kind,
      `metrics: ${held.join(" ")}`,
      ...(block.splitBy.length > 0
        ? [`split by: ${block.splitBy.map(cell).join(", ")}`]
        : []),
      ...(offered.length > 0 ? [`choices: ${offered.join(", ")}`] : []),
      ...(block.questions.length > 0
        ? [`answers: ${block.questions.map(cell).join(" / ")}`]
        : []),
    ].join(" | ");
  });
  const text = [
    "# BLOCKS people can already open",
    ...blockLines,
    "",
    "# METRICS (ref | name | short name | also called | dataset | what it is | fields it can be split or filtered by)",
    ...metricLines,
    "",
    "# FIELDS (ref | label)",
    ...[...fieldRefs].map(([ref, label]) => `${ref} | ${label}`),
  ].join("\n");
  return {
    text,
    refs: {
      blocks: blockRefs,
      choices,
      metrics: metricRefs,
      fields: fieldRefs,
      splits,
    },
  };
}
