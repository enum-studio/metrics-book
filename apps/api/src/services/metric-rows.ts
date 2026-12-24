import type { Principal } from "../access/principal.js";
import type { CatalogService, RowSchema } from "./catalog.js";
import type { PolicyTagNote } from "./catalog-shapes.js";
import type { RowsChoice } from "./metric-rows-choice.js";
import {
  NO_CHOICE,
  type Column,
  describeParts,
  exposes,
  type Field,
  hiddenFilter,
  labelOf,
  type Layout,
  layOut,
  maskOf,
  namesRows,
  type Taken,
} from "./metric-rows-layout.js";
import { countOf, planRows, type RowList } from "./metric-rows-plan.js";
import type {
  RowsAnswer,
  RowsFilter,
  rowsInput,
} from "./metric-rows-shapes.js";
import {
  isNumber,
  judge,
  leavesOut,
  NO_LIST,
  type Reason,
  reason,
  shareOf,
} from "./metric-rows-verdict.js";
import { LINEAGE_UNTAGGED } from "./lineage-untagged.js";
import type { QueryResultLinks } from "./query-result-links.js";
import type { ResultTally } from "./query-results-store.js";
import type { LeftOut } from "./row-sieve.js";
import type { PrepaidRead, QueryAnswer, QueryService } from "./query.js";
import { literalOf } from "./filter-literal.js";
import { ServiceError } from "./service-error.js";
import type { z } from "zod";

/**
 * The rows behind a number (docs/specs/2026-12-16-rows-behind-a-number.md).
 *
 * Every list and every number here is a query of the reader's own, sent
 * through the query service as `POST /query` sends one: Cerbos decides it, row
 * rules narrow it, tags mask it and `audit_event` records it, with the metric
 * and its filters. Nothing is read in a way the reader could not read it, so a
 * list they could not query themselves is refused here too. Where a query may
 * show a total over a masked column, a list may not: no row shows one, none is
 * named by one, and no filter picks rows by one.
 */

/** One answer holds as many rows as one query does. */
export const ROWS_MAX = 50_000;
/** The longest AQL one request may send, as POST /query takes. */
const AQL_MAX = 100_000;
/** Values an audit row keeps of one filter and of all of them, and their length. */
const AUDIT_VALUES = 20;
const AUDIT_ROW_VALUES = 100;
const AUDIT_LENGTH = 200;

type Input = z.output<typeof rowsInput>;
const invalid = (field: string, value: string, rule: string, next: string) =>
  new ServiceError(
    400,
    "metric_rows.invalid",
    "These rows cannot be listed as asked.",
    undefined,
    { field, value, rule, suggestion: next },
  );

export function createMetricRows(deps: {
  catalog: Pick<CatalogService, "getMetric" | "rowSchema" | "definitionHidden">;
  queries: Pick<QueryService, "queryDataset" | "definitionOf">;
  links: Pick<QueryResultLinks, "mint">;
  /** The columns the project chose. Left out, it chose none. */
  choice?: RowsChoice;
  /** Takes the reader's one token for a click (openPrepaidRead). */
  openRead: (principal: Principal) => Promise<PrepaidRead>;
}) {
  const { catalog, queries, links, openRead, choice = NO_CHOICE } = deps;

  return {
    async read(
      principal: Principal,
      name: string,
      input: Input,
      responseSignal?: AbortSignal,
      requestId?: string,
    ): Promise<RowsAnswer> {
      const metric = await catalog.getMetric(principal, { name });
      const { dataset } = metric;
      if (dataset === null)
        throw invalid(
          "name",
          metric.name,
          "A list of rows needs a metric of a dataset.",
          "Use the name of a metric get_metric shows with a dataset.",
        );
      const answer = (
        rest: Pick<RowsAnswer, "status" | "reason"> & Partial<RowsAnswer>,
      ): RowsAnswer => {
        const own = {
          name: metric.name,
          label: metric.label ?? metric.name,
        };
        return {
          metric: {
            id: metric.id,
            name: metric.name,
            label: metric.label,
            dataset,
            format: metric.format,
          },
          value: null,
          parts: [{ ...own, listed: false }],
          part: { ...own, format: metric.format, value: null, how: null },
          held_to: null,
          rows: null,
          ...rest,
        };
      };
      // A definition that names what this reader may not see is withheld from
      // them everywhere, and its parts would tell it.
      const withheld = () =>
        answer({
          status: "none",
          reason: reason(
            "definition_hidden",
            "This number is built on something your role cannot see, so its rows are not shown.",
            "Ask who looks after your access for the data it is built on.",
          ),
        });
      if (metric.definition_hidden) return withheld();

      const schema = await catalog.rowSchema(principal, { name: dataset });
      const signal = AbortSignal.any([
        AbortSignal.timeout(30_000),
        ...(responseSignal ? [responseSignal] : []),
      ]);
      const definition = await queries.definitionOf?.(dataset, signal);
      if (definition === undefined)
        throw new ServiceError(
          503,
          "engine_unavailable",
          "The metric's definition could not be read. Try again shortly.",
          1,
        );
      const fields: ReadonlyMap<string, Field> = new Map(
        schema.models.flatMap((model) =>
          model.fields.map(
            (field) => [`${model.name}.${field.name}`, field] as const,
          ),
        ),
      );
      const keys: ReadonlyMap<string, string> = new Map(
        schema.models.flatMap((model) => {
          const key = model.fields.filter((field) => field.primary_key);
          const [only] = key;
          return only && key.length === 1
            ? [[model.name, only.name] as const]
            : [];
        }),
      );
      const plan = planRows(definition, metric.name, keys);
      // A metric on the way may be built on what this reader may not see while
      // the one asked for names nothing hidden. Its parts would tell it too.
      const through = plan.metrics.filter((name) => name !== metric.name);
      if (
        through.length > 0 &&
        (await catalog.definitionHidden(principal, {
          dataset,
          metrics: through,
        }))
      )
        return withheld();
      const shown = describeParts(
        plan.kind === "whole" ? [plan.part] : plan.parts,
        definition,
        fields,
        metric,
      );
      const chosen =
        input.part === undefined
          ? (shown.find(({ part }) => part.kind === "list") ?? shown[0])
          : shown.find((each) => each.name === input.part);
      if (chosen === undefined)
        throw invalid(
          "part",
          input.part ?? "",
          `The parts of this number are ${shown.map((each) => each.name).join(", ")}.`,
          `Use ${shown[0]?.name ?? "no part"}.`,
        );
      const parts = shown.map(({ name, label, part }) => ({
        name,
        label,
        listed: part.kind === "list",
      }));
      const { part } = chosen;
      const own = {
        name: chosen.name,
        label: chosen.label,
        format: chosen.format,
        value: null,
        how: part.kind === "list" ? part.how : null,
      };
      if (part.kind === "none")
        return answer({
          parts,
          part: own,
          status: "none",
          reason: NO_LIST[part.why],
        });

      const filters = [
        ...input.filters,
        ...ownPeriod(input, metric.values?.date ?? null),
      ];
      const clauses = filters.flatMap((filter) =>
        clausesOf(filter, fields.get(filter.field)),
      );
      const rowsBehind = {
        metric: metric.name,
        part: chosen.name,
        filters: auditedFilters(filters, fields),
      };
      const whole = plan.kind === "whole";
      const adds = part.how === "sum";
      const counts = part.how === "count" || part.how === "distinct";
      const laid = (taken: Taken) =>
        layOut(
          {
            name: chosen.name,
            label: chosen.label,
            format: chosen.format,
            part,
          },
          filters,
          definition,
          schema,
          fields,
          {
            ...choice,
            columns: (model) =>
              choice.columns(model, `${dataset}.${metric.name}`),
            ruled: choice.ruled(dataset),
          },
          taken,
        );
      const layout = laid("all");
      let counting = layout && countFor(part, layout, schema, fields);
      const numbers = [
        `value: ${metric.name}`,
        ...(whole ? [] : [`part: ${part.number}`]),
        ...part.pins.map((pin, index) => `pin_${String(index)}: ${pin.aql}`),
      ];
      const asking = (measures: readonly string[]) =>
        `explore { measures { ${measures.join(", ")} }${filtersOf(clauses)} }`;
      const numberAql = fitting(asking(numbers));
      const countedAql =
        counting && counting !== part.number
          ? asking([...numbers, `rows: ${counting}`])
          : numberAql;
      const firstAql = countedAql.length > AQL_MAX ? numberAql : countedAql;
      // One click is one read, whatever it takes to answer it.
      const prepaid = await openRead(principal);
      const options = {
        responseSignal,
        requestId,
        prepaid,
        rowsBehind,
        fromGit: whole ? [] : [`part: ${part.number}`],
      };
      const shownAs = whole ? "value" : "part";
      let masked: readonly string[] = [];
      let behind: readonly string[] | undefined;
      const numbersOf = (aql: string) =>
        queries.queryDataset(
          principal,
          { dataset, aql, limit: 2, page_size: 2 },
          {
            ...options,
            onMasking: (decision, behindOf) => {
              masked = decision?.masked ?? [];
              behind = behindOf(shownAs);
            },
          },
        );
      let figures: QueryAnswer;
      try {
        figures = await numbersOf(firstAql).catch((error: unknown) => {
          // A tag that denies every total refuses a count of its model too, and
          // anfra may not compile one. The number is then asked for alone, and
          // its rows go uncounted.
          if (
            firstAql === numberAql ||
            (refusedFor(error, filters, fields) === null && !uncompiled(error))
          )
            throw error;
          counting = null;
          return numbersOf(numberAql);
        });
      } catch (error) {
        const refused = refusedFor(error, filters, fields);
        if (refused === null) throw error;
        return answer({ parts, part: own, status: "none", reason: refused });
      }
      const figure = (column: string) =>
        cellOf(figures, column)?.toString() ?? null;
      // The query let these filters pass, and a list is stricter: to be in it
      // would tell the value picked by.
      const picked = hiddenFilter(filters, fields);
      if (picked !== null)
        return answer({
          parts,
          part: own,
          status: "none",
          reason: maskedReason("masked_filter", picked.tag),
        });
      const value = figure("value");
      const partValue = figure(shownAs);
      const none = (why: Reason) =>
        answer({
          value,
          parts,
          part: { ...own, value: partValue },
          status: "none",
          reason: why,
        });

      // A total may be read from a masked column and be allowed, so no list is
      // picked by one, nor by a field the catalog cannot say the tags of.
      const total = filters.find(({ field }) => !fields.has(field));
      if (total !== undefined)
        return none(
          reason(
            "conditional",
            `No rows can be picked by ${total.field}: it is a total, or a field the catalog does not show you.`,
            "Leave that filter out.",
          ),
        );
      // Stricter than a query: one row of a total over a masked column is the
      // masked value itself, and a row listed for a condition on one tells it.
      const exposed = exposes(part, masked, behind, fields);
      if (exposed !== null)
        return none(maskedReason("masked_value", exposed.tag));
      const standIn = maskedTag(figures, shownAs);
      if (standIn !== null) return none(maskedReason("masked_value", standIn));
      const type = figures.columns.find(
        ({ name }) => name === shownAs,
      )?.semantic_type;
      if (!isNumber(partValue, type))
        return none(
          reason(
            "not_modelled",
            "This number is a date or a text and not an amount, so no list of rows can be checked against it.",
            NO_LIST.not_modelled.suggestion,
          ),
        );

      if (layout === null)
        return none(
          reason(
            "no_key",
            "The data behind this number has no key that names one row, so its rows cannot be listed.",
          ),
        );
      if (!namesRows(layout.key))
        return none(
          maskedReason("masked_key", maskOf(layout.key.tags) ?? null),
        );

      const pins: { field: string; value: string; clause: string }[] = [];
      for (const [index, { field }] of part.pins.entries()) {
        const at = figure(`pin_${String(index)}`);
        // No latest value: the number covers no row, and neither does the list.
        if (at === null && Number(partValue ?? 0) === 0) continue;
        const literal = at && literalOf(at, fields.get(field)?.type ?? null);
        if (!at || !literal || maskedTag(figures, `pin_${String(index)}`))
          return none(
            reason(
              "not_modelled",
              "This number is read at one moment, and its rows cannot be held to that moment.",
              NO_LIST.not_modelled.suggestion,
            ),
          );
        pins.push({ field, value: at, clause: `${field} == ${literal}` });
      }
      // A masked column can be neither filtered nor sorted on: either would
      // tell its real values. Where the rows are the masked things counted,
      // each adds 1, so their order says nothing, and the one row that stands
      // for no value adds 0.
      const keyMasked = maskOf(layout.key.tags) !== undefined;
      const keyAt = layout.columns.find(({ role }) => role === "key")?.field;
      const countsMasked = keyMasked && part.of === keyAt;
      const present = part.counted ?? part.present;
      const presentTag = maskOf(fields.get(present ?? "")?.tags ?? []);
      if (presentTag !== undefined && !countsMasked)
        return none(maskedReason("masked_filter", presentTag));
      const rowClauses = [
        ...clauses,
        ...new Set(pins.map((pin) => pin.clause)),
        ...(present === null || countsMasked ? [] : [`${present} is not null`]),
      ];
      type Listed = {
        layout: Layout;
        aql: string;
        listed: QueryAnswer;
        tally: ResultTally;
        left: LeftOut;
      };
      /** The rows with these columns, or why this reader gets none. */
      const list = async (
        layout: Layout,
      ): Promise<Listed | { refused: Reason; query: boolean }> => {
        const { columns } = layout;
        const valueColumn = columns.find((column) => column.role === "value");
        const keyColumn = columns.find((column) => column.role === "key");
        if (valueColumn === undefined || keyColumn === undefined)
          throw new Error("A list of rows has a key and a value");
        const sorts = [
          ...(countsMasked
            ? []
            : [
                `${valueColumn.name} ${part.how === "lowest" ? "asc" : "desc"} nulls last`,
              ]),
          ...(keyMasked ? [] : [`${keyColumn.name} asc`]),
        ];
        const dimensions = columns
          .filter((column) => column.role !== "value")
          .map((column) => `${column.name}: ${column.aql}`);
        const aql = fitting(
          `explore { dimensions { ${dimensions.join(", ")} } measures { ${valueColumn.name}: ${part.aql} }${filtersOf(rowClauses)}${sorts.length === 0 ? "" : ` sorts { ${sorts.join(", ")} }`} }`,
        );
        let read: { tally: ResultTally; left: LeftOut } | undefined;
        let listed: QueryAnswer;
        try {
          listed = await queries.queryDataset(
            principal,
            { dataset, aql, limit: ROWS_MAX, page_size: input.page_size },
            {
              ...options,
              tally: {
                value: valueColumn.name,
                key: keyColumn.name,
                // A 0 counts towards an average and a lowest value.
                leaveOut: adds || counts ? "zero" : "empty",
                read: (tally, left) => {
                  read = { tally, left };
                },
              },
            },
          );
        } catch (error) {
          const refused = refusedFor(error, filters, fields);
          if (refused === null) throw error;
          return { refused, query: true };
        }
        // The proof above read the value alone. Whatever else masked it, a
        // masked value is never shown as one, and is no number to add up.
        const hidden = maskedTag(listed, valueColumn.name);
        if (hidden !== null)
          return {
            refused: maskedReason("masked_value", hidden),
            query: false,
          };
        // Nor is a column whose field is masked for them, and which came in the
        // clear: the query took it for a total its tag allows.
        for (const { name: column, field } of columns) {
          const tag = maskOf(fields.get(field ?? "")?.tags ?? []);
          if (tag !== undefined && maskedTag(listed, column) === null)
            return { refused: maskedReason("masked_value", tag), query: false };
        }
        if (read === undefined) throw new Error("The rows were not added up");
        return { layout, aql, listed, ...read };
      };
      const joinsMore = ({ columns }: Layout) =>
        columns.some(({ joined }) => joined);
      /** The list again, without the joined columns `taken` leaves out. */
      const again = async (taken: Taken) => {
        const fewer = laid(taken);
        if (fewer === null) throw new Error("A list of rows lost its key");
        return list(fewer);
      };
      const first = await list(layout).catch((error: unknown) => {
        if (joinsMore(layout) && uncompiled(error)) return null;
        throw error;
      });
      // A join that anfra does not compile, or that the proof of this reader's
      // query does not accept, is no reason to keep the rows from them: the same
      // rows are asked for without it, and are refused again where they are not
      // theirs.
      const refusedJoins =
        first === null ||
        ("refused" in first && first.query && joinsMore(layout));
      let found = refusedJoins ? await again("own") : first;
      if ("refused" in found) return none(found.refused);
      const lossy = found.layout.columns.some((column) => column.loses);
      const counted =
        counting === part.number ? partValue : counting && figure("rows");
      const before =
        lossy && counted !== null && !found.listed.has_more
          ? Number(counted)
          : null;
      // A count counts no row that adds nothing.
      const rowsOf = ({ tally, left }: Pick<Listed, "tally" | "left">) =>
        counts ? tally.keys : tally.keys + left.keys;
      const judged = ({ listed, tally, left }: Listed) =>
        judge(part.how, partValue, tally, {
          capped: listed.has_more,
          ignores: leavesOut(part, filters),
          called: whole ? null : chosen.label,
          left,
        });
      // A column only describes a row, so one whose join took a row away goes.
      // Where the rows could not be counted, a list that does not come to its
      // number is made again to see. A number that counts a row twice is larger
      // too, and loses none.
      let lost = false;
      let compared = before !== null;
      if (
        before === null
          ? lossy && judged(found).reason?.code === "does_not_add_up"
          : rowsOf(found) < before
      ) {
        const fuller = await again("lossless");
        if ("refused" in fuller) return none(fuller.refused);
        compared = true;
        lost = rowsOf(fuller) > rowsOf(found);
        if (lost) found = fuller;
      }
      const { listed, tally, left, aql } = found;
      const { columns } = found.layout;
      const capped = listed.has_more;
      const verdict = judged(found);
      const [csv, mayOpen] = await Promise.all([
        links.mint(listed.result_id, principal, principal.connection),
        choice.open(
          principal,
          columns.flatMap(({ link }) => (link === null ? [] : [link.page])),
        ),
      ]);
      const stored = new Map(listed.columns.map((each) => [each.name, each]));
      return answer({
        value,
        parts,
        part: { ...own, value: partValue },
        ...verdict,
        held_to:
          pins[0] === undefined
            ? null
            : { field: pins[0].field, value: pins[0].value },
        rows: {
          total: !capped
            ? tally.rows + left.rows
            : counts && partValue !== null
              ? Number(partValue)
              : null,
          listed: tally.rows,
          left_out: left.rows,
          sum: adds || counts ? (tally.sum ?? "0") : null,
          share:
            verdict.status === "capped"
              ? shareOf(part.how, partValue, tally.sum)
              : null,
          columns: columns.map((column) => ({
            name: column.name,
            label: column.label,
            field: column.field,
            role: column.role,
            type:
              stored.get(column.name)?.semantic_type ??
              column.type ??
              (column.role === "value" ? "number" : null),
            format: column.format,
            mask:
              listed.masked_fields?.find(({ field }) => field === column.name)
                ?.mask ?? null,
            shown: column.shown,
            link:
              column.link !== null && mayOpen.has(column.link.page)
                ? column.link
                : null,
          })),
          hidden_columns: [
            ...found.layout.hidden,
            ...(refusedJoins ? named(found.layout.dropped) : []),
          ],
          dropped_columns: lost ? named(found.layout.dropped) : [],
          unchecked_columns:
            lossy && !compared
              ? named(
                  columns.flatMap(({ loses, field }) => {
                    const read = loses && fields.get(field ?? "");
                    return read ? [read] : [];
                  }),
                )
              : [],
          records: inOrder(listed, columns),
          result_id: listed.result_id,
          next_cursor: listed.next_cursor,
          csv_url: csv.url,
          csv_expires_at: csv.expiresAt,
          aql,
        },
      });
    },
  };
}
export type MetricRows = ReturnType<typeof createMetricRows>;

/**
 * How many rows the list has before any column is joined to it, asked beside
 * the number where a chosen column's join can lose one. Null where none can, or
 * where this reader's query may not count them. The row rule proof refuses a
 * second measure under conditions of its own, so there it is not asked.
 */
function countFor(
  part: RowList,
  { key, columns }: Layout,
  { row_scoped }: Pick<RowSchema, "row_scoped">,
  fields: ReadonlyMap<string, Field>,
): string | null {
  const at = columns.find(({ role }) => role === "key")?.field;
  const masked = [key, fields.get(part.present ?? "")].some(
    (field) => field !== undefined && maskOf(field.tags) !== undefined,
  );
  return row_scoped || !at || !columns.some(({ loses }) => loses)
    ? null
    : // A distinct count's own value counts its rows, masked or not.
      part.how === "count" || part.how === "distinct" || !masked
      ? countOf(part, at)
      : null;
}

/** The answer's rows with their cells in the order the columns are listed. */
function inOrder(
  listed: QueryAnswer,
  columns: readonly Column[],
): (string | boolean | null)[][] {
  const at = columns.map(({ name }) => listed.result.fields.indexOf(name));
  return listed.result.records.map((record) =>
    at.map((index) => {
      const cell = record[index];
      return cell === undefined || cell === null
        ? null
        : typeof cell === "object"
          ? JSON.stringify(cell)
          : cell;
    }),
  );
}

const cellOf = ({ result }: QueryAnswer, column: string) => {
  const cell = result.records[0]?.[result.fields.indexOf(column)];
  return typeof cell === "string" || typeof cell === "boolean" ? cell : null;
};

/** The tag an answer's column came masked under, or null when it did not. */
function maskedTag(answer: QueryAnswer, column: string): PolicyTagNote | null {
  const found = answer.masked_fields?.find(({ field }) => field === column);
  return found === undefined
    ? null
    : { name: found.tag, description: null, masked: true, mask: found.mask };
}

/** A query no longer than one a caller may send, which the filters decide. */
function fitting(aql: string): string {
  if (aql.length > AQL_MAX)
    throw invalid(
      "filters",
      `${String(aql.length)} characters`,
      `The filters and the metric make one query of at most ${String(AQL_MAX)} characters.`,
      "Send fewer or shorter filter values.",
    );
  return aql;
}

const filtersOf = (clauses: readonly string[]) =>
  clauses.length === 0 ? "" : ` filters { ${clauses.join(", ")} }`;

/** The period asked for by its days alone, on the date the metric is read by. */
function ownPeriod(
  { from, to }: Pick<Input, "from" | "to">,
  date: string | null,
): RowsFilter[] {
  if (from === undefined && to === undefined) return [];
  if (from === undefined || to === undefined || from > to)
    throw invalid(
      from === undefined ? "from" : "to",
      String(from === undefined ? to : (to ?? from)),
      "A period has a first day and a last day that is not before it.",
      "Send both from and to, as YYYY-MM-DD.",
    );
  if (date === null)
    throw invalid(
      "from",
      from,
      "This metric has no date of its own.",
      "Send the period as a filter with between on a date field.",
    );
  return [{ field: date, operator: "between", values: [from, to] }];
}

function clausesOf(filter: RowsFilter, field: Field | undefined): string[] {
  const at = filter.field;
  switch (filter.operator) {
    case "is_null":
      return [`${at} is null`];
    case "is_not_null":
      return [`${at} is not null`];
    case "between":
      return [`${at} >= @${filter.values[0]}`, `${at} <= @${filter.values[1]}`];
    case "is":
    case "is_not": {
      const literals = filter.values.map((value) => {
        const literal = literalOf(value, field?.type ?? null);
        if (literal === null)
          throw invalid(
            "filters",
            at,
            `A value of ${at} is ${field?.type === "date" ? "a day, as YYYY-MM-DD" : `of type ${field?.type ?? "text"}`}.`,
            "Send a value as the number's own answer shows it.",
          );
        return literal;
      });
      const [only] = literals;
      const is = filter.operator === "is";
      return [
        literals.length === 1 && only !== undefined
          ? `${at} ${is ? "==" : "!="} ${only}`
          : `${at} ${is ? "in" : "not in"} [${literals.join(", ")}]`,
      ];
    }
  }
}

/**
 * The filters as one audit row keeps them. A tagged field's values are left
 * out, and so are those past what a row holds, with how many there were. A
 * value is cut between characters and holds none Postgres cannot store.
 */
export function auditedFilters(
  filters: readonly RowsFilter[],
  fields: ReadonlyMap<string, Pick<Field, "locked" | "tags">>,
) {
  let left = AUDIT_ROW_VALUES;
  return filters.map((filter) => {
    const named = { field: filter.field, operator: filter.operator };
    if (!("values" in filter)) return named;
    const count = filter.values.length;
    const field = fields.get(filter.field);
    if (field === undefined || field.locked || field.tags.length > 0)
      return { ...named, count };
    const values = filter.values
      .slice(0, Math.min(AUDIT_VALUES, left))
      .map((value) =>
        Array.from(String(value).toWellFormed().replaceAll("\0", "\uFFFD"))
          .slice(0, AUDIT_LENGTH)
          .join(""),
      );
    left -= values.length;
    return { ...named, values, ...(count > values.length && { count }) };
  });
}

const MASKED = {
  masked_value:
    "Not for your role: one row would show a value that is hidden from you.",
  masked_key: "Not for your role: what names each row is hidden from you.",
  masked_filter:
    "Not for your role: the rows are picked by a value that is hidden from you.",
} as const;
const maskedReason = (
  code: keyof typeof MASKED,
  tag: PolicyTagNote | null,
): Reason =>
  reason(
    code,
    MASKED[code],
    tag === null
      ? null
      : `A role that may see ${tag.name} in the clear can open these rows.`,
    tag,
  );

/** The columns an answer may name as left out: the catalog names no hidden field. */
const named = (left: readonly Field[]) =>
  left.filter(({ hidden }) => !hidden).map(labelOf);

/**
 * Whether the query's own AQL was refused: anfra cannot join it, or would
 * answer it wrong (shared-lists.ts). Asking for less may then pass.
 */
const uncompiled = (error: unknown) =>
  error instanceof ServiceError &&
  [
    "invalid_query",
    "unrelated_dimensions",
    "measures_not_together",
    "measure_counts_two_ways",
  ].includes(error.code);

/** A query's refusal as a reason to show, or null when it is another failure. */
function refusedFor(
  error: unknown,
  filters: readonly RowsFilter[],
  fields: ReadonlyMap<string, Field>,
): Reason | null {
  if (!(error instanceof ServiceError)) return null;
  switch (error.code) {
    case "masked_field_filter":
    case "masked_field_use":
    case "masked_field_denied":
    case "masked_field_passthrough":
    case LINEAGE_UNTAGGED: {
      const hidden = hiddenFilter(filters, fields);
      const named = [...fields.values()]
        .flatMap((field) => field.tags)
        .find((tag) => tag.masked && tag.name === error.value);
      return hidden === null
        ? maskedReason("masked_value", named ?? null)
        : maskedReason("masked_filter", hidden.tag);
    }
    case "row_scoped_expression":
    case "row_scoped_passthrough":
    case "forbidden":
      return reason(
        "row_rules",
        "Your role sees only some rows of this data, and these rows could not be proved to be among them.",
      );
    default:
      return null;
  }
}
