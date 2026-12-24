import type { CatalogPage } from "../access/page-catalog.js";
import type { Opens } from "../services/block-opens.js";
import {
  type AskList,
  type ListBlock,
  type ListMetric,
  metricKey,
} from "./list.js";
import type { Code, Kind, Reply } from "./reply.js";
import { type FieldValues, isTyped, matchValue, valuesOf } from "./values.js";

// Turns a model's reply into what the person sees: a block a page has, a new
// block in the form the built catalog holds one, or no answer
// (docs/specs/2026-12-23-ask-in-search.md, decisions 3, 5 and 6). Nothing is
// guessed: a reference that is not on the list, a split a metric does not
// declare or a combination no block can hold is no answer.

export type Block = CatalogPage["sections"][number]["blocks"][number];

/** The most lines a trend split by a field draws; with more it is a table. */
export const LINES_MOST = 6;
const TILES_MOST = 4;
const METRICS_MOST = 6;
/** The longest heading a figure may carry, as `mb check` holds it. */
const HEADING_MOST = 60;

/** Why an answer is a part or none. The app writes each sentence. */
export type Gap = {
  code: Code | "not_narrowed" | "not_over_time";
  /** A metric's label. */
  metric?: string;
  /** A field's label. */
  field?: string;
  /** The person's own word. */
  typed?: string;
};

export type Filter = { field: string; label: string; values: string[] };

/** A new block by names: what the read route is sent, and builds again. */
export type Selection = {
  kind: Kind;
  /** `dataset.metric`. */
  metrics: string[];
  rows: string | null;
  columns: string | null;
  values: Filter[];
};

type Read = {
  /** What the answer splits by, by label: what the person asked to see it by. */
  by: string[];
  period: Reply["period"];
  compare: Reply["compare"];
  values: Typed[];
};

/** A value the person typed, what it was matched to and whether it narrows. */
export type Typed = {
  typed: string;
  field: string;
  value: string | null;
  applied: boolean;
};

export type Answer = { gaps: Gap[]; open: string[] } & (
  | ({
      outcome: "found";
      page: string;
      place: string;
      key: string;
      /** The field a reader's split button is set to. */
      choice: string | null;
      /** The press that sets it, where the block offers one. */
      opens?: Opens;
      /** Page filters set to what was typed. */
      filters: Filter[];
    } & Read)
  | ({ outcome: "made"; selection: Selection; block: Block } & Read)
  | { outcome: "none" }
);

export type Project = {
  /** What is known of a field's values, or undefined. */
  values: (field: string) => FieldValues | undefined;
  /** The fields a page filter narrows: what a pivot can be narrowed by. */
  filterable: ReadonlySet<string>;
};

const clip = (text: string) =>
  Array.from(text).slice(0, HEADING_MOST).join("").trim();

/**
 * The block a selection is, or null when no block holds it: more metrics than
 * the kind takes, several datasets, or a field a metric does not declare.
 */
export function blockOf(
  selection: Selection,
  metrics: ReadonlyMap<string, ListMetric>,
  project: Project,
): { block: Block; selection: Selection } | null {
  const held = selection.metrics.map((key) => metrics.get(key));
  const [first] = held;
  if (first === undefined || held.some((each) => each === undefined))
    return null;
  const chosen = held as ListMetric[];
  const { dataset } = first;
  const label = (field: string) =>
    chosen.flatMap((each) => each.splits).find((each) => each.field === field)
      ?.label;
  const declared = (field: string) => {
    const wanted = label(field)?.toLowerCase();
    return (
      wanted !== undefined &&
      chosen.every((each) =>
        each.splits.some((split) => split.label.toLowerCase() === wanted),
      )
    );
  };
  const { rows, columns, values } = selection;
  let { kind } = selection;
  const fields = [rows, columns, ...values.map(({ field }) => field)];
  if (
    chosen.some((each) => each.dataset !== dataset) ||
    new Set(selection.metrics).size !== chosen.length ||
    chosen.length > (kind === "kpi_tiles" ? TILES_MOST : METRICS_MOST) ||
    !fields.every((field) => field === null || declared(field))
  )
    return null;
  if (
    (kind === "kpi_tiles" && (rows !== null || columns !== null)) ||
    (kind === "trend" &&
      (columns !== null || chosen.some(({ undated }) => undated))) ||
    (kind === "table" && (rows === null || columns !== null)) ||
    (kind === "pivot" &&
      (rows === null || columns === null || rows === columns))
  )
    return null;

  /** One figure, limited to the values asked, under a heading that says so. */
  const figure = (metric: ListMetric, where: readonly Filter[]) => {
    const named = where.flatMap((filter) =>
      filter.values.map(
        (value) => project.values(filter.field)?.names?.[value] ?? value,
      ),
    );
    return {
      metric: metric.name,
      dataset: metric.dataset,
      ...(where.length > 0 && {
        where: where.map((filter) => ({ ...filter })),
        label: clip(`${metric.shortName ?? metric.label}, ${named.join(", ")}`),
      }),
    };
  };
  const figures = chosen.map((metric) => figure(metric, values));
  const by = [rows, columns].flatMap((field) =>
    field === null ? [] : [label(field) ?? ""],
  );
  const title = clip(
    `${chosen.map((each) => each.shortName ?? each.label).join(", ")}${
      by.length > 0 ? ` by ${by.join(" and ")}` : ""
    }`,
  );
  const inputs = (): Record<string, unknown> => {
    if (kind === "kpi_tiles" || (kind === "trend" && rows === null))
      return { title, metrics: figures };
    if (kind === "trend" && rows !== null) {
      // One line a value, as a page writes it; asked values narrow the lines.
      const asked = values.find(({ field }) => field === rows)?.values;
      const held = project.values(rows);
      // Only a list that was read names every line: the names a project gives
      // some values would draw those alone, as if they were all.
      const lines =
        asked ?? (held?.listed && valuesOf(held).map(({ value }) => value));
      const others = values.filter(({ field }) => field !== rows);
      if (
        chosen.length === 1 &&
        lines !== undefined &&
        lines.length > 0 &&
        lines.length <= LINES_MOST
      )
        return {
          title,
          metrics: lines.map((value) =>
            figure(first, [
              ...others,
              { field: rows, label: label(rows) ?? "", values: [value] },
            ]),
          ),
        };
      kind = "table";
    }
    if (kind === "table")
      return {
        title,
        rows,
        columns: figures,
        // As `mb build` marks a table no period narrows.
        ...(chosen.every(({ undated }) => undated) && { dates: "all" }),
      };
    return {
      title,
      rows,
      columns,
      dataset,
      metrics: chosen.map((each) => ({
        metric: each.name,
        dataset: each.dataset,
      })),
    };
  };
  // A pivot takes no where: what narrows it is a filter the project declares.
  if (
    kind === "pivot" &&
    !values.every(({ field }) => project.filterable.has(field))
  )
    return null;
  const built = inputs();
  return {
    block: { [kind]: built } as Block,
    selection: { ...selection, kind },
  };
}

/**
 * The fields of a table's split buttons that are not in view: all but the
 * chosen one, or but the first, which it opens on, offered on the list or not.
 */
export function unshown(block: ListBlock, choice: string | null): string[] {
  const shown = choice ?? block.buttons[0];
  return block.buttons.filter((field) => field !== shown);
}

/** The reply as the person sees it, checked against the list it was given. */
export function resolve(
  reply: Reply,
  { refs }: AskList,
  question: string,
  project: Project,
): Answer {
  const metrics = new Map(
    [...refs.metrics.values()].map((each) => [metricKey(each), each]),
  );
  const open = reply.open
    .flatMap((ref) => refs.metrics.get(ref) ?? [])
    .slice(0, 3)
    .map(metricKey);
  const none = (...gaps: Gap[]): Answer => ({
    outcome: "none",
    gaps: gaps.length > 0 ? gaps : [{ code: "something_else" }],
    open,
  });
  const gaps: { gap: Gap; key: string | undefined }[] = [];
  for (const { code, metric, field } of reply.missing) {
    const named = metric === null ? undefined : refs.metrics.get(metric);
    const by = field === null ? undefined : refs.fields.get(field);
    if (
      (metric !== null && named === undefined) ||
      (field !== null && by === undefined)
    )
      return none();
    gaps.push({
      gap: {
        code,
        ...(named && { metric: named.label }),
        ...(by !== undefined && { field: by }),
      },
      key: named && metricKey(named),
    });
  }
  /** "This shows X instead" is true only of a metric that is drawn. */
  const said = (
    { gap, key }: (typeof gaps)[number],
    drawn: ReadonlySet<string>,
  ): Gap =>
    gap.code === "not_measured" && (key === undefined || !drawn.has(key))
      ? { code: gap.code }
      : gap;
  if (reply.outcome === "none")
    return none(...gaps.map((each) => said(each, new Set())));

  const typed: { field: string; label: string; typed: string }[] = [];
  for (const each of reply.values) {
    const label = refs.fields.get(each.field);
    if (label === undefined || !isTyped(each.typed, question)) return none();
    typed.push({ field: each.field, label, typed: each.typed });
  }
  /** The model.field a field reference means for these metrics, if any. */
  const fieldOf = (ref: string, metricRefs: readonly string[]) =>
    metricRefs.flatMap((each) => refs.splits.get(each)?.get(ref) ?? [])[0];
  /**
   * What "part of your question" names. A claim that a drawn metric is not
   * split by a field it is split or narrowed by here is dropped; nothing else.
   */
  const stated = (
    narrowedOrSplit: readonly string[],
    drawn: ReadonlySet<string>,
  ): Gap[] => {
    const has = new Set(narrowedOrSplit.map((each) => each.toLowerCase()));
    const kept = gaps
      .filter(
        ({ gap: { code, field }, key }) =>
          !(
            code === "not_split_by" &&
            field !== undefined &&
            has.has(field.toLowerCase()) &&
            (key === undefined || drawn.has(key))
          ),
      )
      .map((each) => said(each, drawn));
    // A reply that says it is a part and names nothing is still a part.
    return reply.whole || reply.missing.length > 0
      ? kept
      : [{ code: "something_else" }];
  };
  const read = { period: reply.period, compare: reply.compare };
  const values: Typed[] = [];
  const filters: Filter[] = [];
  const unmet: Gap[] = [];
  /** Puts a matched value on its field, beside any already there. */
  const narrow = (field: string, label: string, value: string) => {
    const found = filters.find((each) => each.field === field);
    if (found === undefined) filters.push({ field, label, values: [value] });
    else if (!found.values.includes(value)) found.values.push(value);
  };

  if (reply.outcome === "shown") {
    const block = refs.blocks.get(reply.block ?? "");
    if (block === undefined) return none();
    const choice =
      reply.choice === null ? undefined : refs.choices.get(reply.choice);
    if (reply.choice !== null && choice?.block !== reply.block) return none();
    const opens = block.choices.find(
      ({ field }) => field === choice?.field,
    )?.opens;
    const own = [...refs.metrics]
      .filter(([, metric]) => block.metrics.includes(metricKey(metric)))
      .map(([ref]) => ref);
    // Under split buttons, only the split in view splits the block.
    const hidden = new Set(unshown(block, choice?.field ?? null));
    const inView = block.choices.find(({ field }) => !hidden.has(field));
    const away = new Set(
      block.choices
        .filter(({ field }) => hidden.has(field))
        .map(({ splitLabel }) => splitLabel),
    );
    const by = block.splitBy.filter(
      (label) => label === inView?.splitLabel || !away.has(label),
    );
    const splitBy = [...by, ...(choice ? [inView?.label ?? ""] : [])];
    for (const each of typed) {
      const field = fieldOf(each.field, own);
      const value =
        field === undefined
          ? null
          : matchValue(each.typed, project.values(field) ?? {});
      const split = splitBy.some(
        (label) => label.toLowerCase() === each.label.toLowerCase(),
      );
      values.push({
        typed: each.typed,
        field: each.label,
        value: value?.value ?? null,
        applied:
          field !== undefined &&
          value !== null &&
          block.filters.includes(field),
      });
      if (field !== undefined && value === null)
        unmet.push({ code: "value_not_found", typed: each.typed });
      else if (
        field !== undefined &&
        value !== null &&
        block.filters.includes(field)
      )
        narrow(field, each.label, value.value);
      else if (!split) unmet.push({ code: "not_narrowed", typed: each.typed });
    }
    return {
      outcome: "found",
      page: block.page.path,
      place: block.place,
      key: block.key,
      choice: choice?.field ?? null,
      by,
      ...(opens && { opens }),
      filters,
      ...read,
      values,
      gaps: [
        ...stated(
          [...splitBy, ...filters.map(({ label }) => label)],
          new Set(block.metrics),
        ),
        ...unmet,
      ],
      open,
    };
  }

  const { make } = reply;
  if (make === null) return none();
  const chosen = make.metrics.map((ref) => refs.metrics.get(ref));
  if (chosen.length === 0 || chosen.some((each) => each === undefined))
    return none();
  /** The field as the block's metrics name it, or why they cannot. */
  const split = (ref: string): string | Gap => {
    const label = refs.fields.get(ref);
    if (label === undefined) return { code: "something_else" };
    const lacking = make.metrics.find(
      (each) => refs.splits.get(each)?.has(ref) !== true,
    );
    const field = fieldOf(ref, make.metrics);
    return lacking !== undefined || field === undefined
      ? {
          code: "not_split_by",
          metric: refs.metrics.get(lacking ?? "")?.label ?? "",
          field: label,
        }
      : field;
  };
  const rows = make.rows === null ? null : split(make.rows);
  const columns = make.columns === null ? null : split(make.columns);
  for (const each of [rows, columns])
    if (each !== null && typeof each !== "string") return none(each);
  for (const each of typed) {
    const field = split(each.field);
    if (typeof field !== "string") return none(field);
    const value = matchValue(each.typed, project.values(field) ?? {});
    values.push({
      typed: each.typed,
      field: each.label,
      value: value?.value ?? null,
      applied:
        value !== null &&
        (make.kind !== "pivot" || project.filterable.has(field)),
    });
    if (value === null)
      unmet.push({ code: "value_not_found", typed: each.typed });
    else narrow(field, each.label, value.value);
  }
  // A pivot takes no where: without a filter for it, it is not narrowed.
  const applied =
    make.kind === "pivot"
      ? filters.filter((each) => {
          const can = project.filterable.has(each.field);
          if (!can) unmet.push({ code: "not_narrowed", field: each.label });
          return can;
        })
      : filters;
  const built = blockOf(
    {
      kind: make.kind,
      metrics: (chosen as ListMetric[]).map(metricKey),
      rows: rows as string | null,
      columns: columns as string | null,
      values: applied,
    },
    metrics,
    project,
  );
  if (built === null) return none();
  return {
    outcome: "made",
    ...built,
    by: [make.rows, make.columns].flatMap((ref) =>
      ref === null ? [] : [refs.fields.get(ref) ?? ""],
    ),
    ...read,
    values,
    gaps: [
      ...stated(
        [
          ...[make.rows, make.columns].flatMap((ref) =>
            ref === null ? [] : [refs.fields.get(ref) ?? ""],
          ),
          ...applied.map(({ label }) => label),
        ],
        new Set(built.selection.metrics),
      ),
      // A trend no block can hold is a table, and the answer says so.
      ...(built.selection.kind === make.kind
        ? []
        : [{ code: "not_over_time" as const }]),
      ...unmet,
    ],
    open,
  };
}
