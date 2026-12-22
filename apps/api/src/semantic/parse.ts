import { isObject } from "./object.js";
import { type ColumnTransform, TRANSFORM_GRAINS } from "./types.js";
import type {
  CompileError,
  DiagramNode,
  EngineSearchHit,
  LineageResult,
  QueryResult,
  QueryColumn,
  QueryValue,
  ShowField,
  ShowResult,
  StatusResult,
  ValidateResult,
} from "./types.js";
import type { CompiledColumn } from "./runnable-sql.js";

// anfra's answers arrive as unknown and leave as the types in types.ts, or
// not at all: a shape types.ts does not describe fails loudly here, naming
// where, rather than reaching a caller as a wrong answer. Each parser keeps
// only the keys types.ts names.

export type Parser<T> = (value: unknown, at: string) => T;

function refuse(at: string, expected: string): never {
  throw new Error(`anfra answered ${at} that is not ${expected}`);
}

export { isObject };

const string: Parser<string> = (value, at) =>
  typeof value === "string" ? value : refuse(at, "a string");
const number: Parser<number> = (value, at) =>
  typeof value === "number" ? value : refuse(at, "a number");
const numberOrString: Parser<number | string> = (value, at) =>
  typeof value === "number" || typeof value === "string"
    ? value
    : refuse(at, "a number or a string");
const boolean: Parser<boolean> = (value, at) =>
  typeof value === "boolean" ? value : refuse(at, "a boolean");
const anything: Parser<unknown> = (value) => value;

function literal<const L extends string | number>(...allowed: L[]): Parser<L> {
  return (value, at) =>
    allowed.find((each) => each === value) ?? refuse(at, allowed.join(" or "));
}

function array<T>(item: Parser<T>): Parser<T[]> {
  return (value, at) =>
    Array.isArray(value)
      ? value.map((each, index) => item(each, `${at}[${String(index)}]`))
      : refuse(at, "a list");
}

function record<T>(item: Parser<T>): Parser<Record<string, T>> {
  return (value, at) =>
    isObject(value)
      ? Object.fromEntries(
          Object.entries(value).map(([key, each]) => [
            key,
            item(each, `${at}.${key}`),
          ]),
        )
      : refuse(at, "an object");
}

type Shape = Record<string, Parser<unknown>>;
type Parsed<S extends Shape> = { [K in keyof S]: ReturnType<S[K]> };
type ParsedOptional<S extends Shape> = {
  [K in keyof S]?: Exclude<ReturnType<S[K]>, undefined>;
};

/**
 * An object with the keys of required, and those of optional when present. An
 * optional key whose parser answers undefined is left out.
 */
function object<R extends Shape>(required: R): Parser<Parsed<R>>;
function object<R extends Shape, O extends Shape>(
  required: R,
  optional: O,
): Parser<Parsed<R> & ParsedOptional<O>>;
function object(
  required: Shape,
  optional: Shape = {},
): Parser<Record<string, unknown>> {
  return (value, at) => {
    if (!isObject(value)) return refuse(at, "an object");
    const parsed: Record<string, unknown> = {};
    for (const [key, parse] of Object.entries(required)) {
      parsed[key] = parse(value[key], `${at}.${key}`);
    }
    for (const [key, parse] of Object.entries(optional)) {
      if (value[key] === undefined) continue;
      const read = parse(value[key], `${at}.${key}`);
      if (read !== undefined) parsed[key] = read;
    }
    return parsed;
  };
}

const compileError: Parser<CompileError> = object(
  { message: string },
  { filePath: string, row: number, col: number },
);

const showField: Parser<ShowField> = object(
  {
    fqn: string,
    name: string,
    role: literal("dimension", "measure", "param", "metric"),
    type: string,
    hidden: boolean,
  },
  {
    label: string,
    description: string,
    aggregation: string,
    definition: string,
    definedInDataset: boolean,
    format: anything,
  },
);

const named = { fqn: string, name: string };
const labelled = { label: string, description: string };
const showDataset = object(
  { kind: literal("dataset"), ...named },
  {
    ...labelled,
    models: array(object({ ...named, fields: array(showField) }, labelled)),
    metrics: array(showField),
  },
);
const showRepo = object({
  kind: literal("repo"),
  datasets: array(showDataset),
});

export const parseShowResult: Parser<ShowResult> = object({
  object: (value, at) =>
    isObject(value) && value.kind === "repo"
      ? showRepo(value, at)
      : showDataset(value, at),
  diagnostics: array(compileError),
});

const queryValue: Parser<QueryValue> = (value, at) => {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return array(queryValue)(value, at);
  return record(queryValue)(value, at);
};

/**
 * A column's date grain. A kind or a grain this api does not know is left out,
 * never refused: the rows are right without it. A report then reads the column
 * as the field itself, so a picked bucket filters on its first value.
 */
const columnTransform: Parser<ColumnTransform | undefined> = (value) => {
  if (!isObject(value) || value.kind !== "date_trunc") return undefined;
  const grain = TRANSFORM_GRAINS.find((known) => known === value.grain);
  return grain && { kind: "date_trunc", grain };
};

const describedColumn = {
  name: string,
  fieldName: string,
  label: string,
  adhoc: boolean,
  isMeasure: boolean,
};
const describedOptional = {
  modelId: string,
  aggregation: string,
  semantic_type: literal(
    "bit",
    "date",
    "datetime",
    "json",
    "number",
    "text",
    "truefalse",
    "unknown",
  ),
  transform: columnTransform,
};
/**
 * The version of the keys kept above. Add one when a compile's column keeps
 * more: stored columns outlive an upgrade (compiled-sql-store.ts), and older
 * ones would lack the new key for as long as their SQL holds. 2: `transform`.
 */
export const COLUMNS_VERSION = 2;
/** A compile's columns, which say what each output is but not yet its types. */
export const parseCompiledColumns: Parser<CompiledColumn[]> = array(
  object(describedColumn, describedOptional),
);

const queryResult = object(
  {
    sql: string,
    columns: array(
      object(describedColumn, {
        ...describedOptional,
        arrow_type: object(
          { type: string, label: string },
          {
            unit: string,
            timezone: string,
            precision: numberOrString,
            scale: number,
            bit_width: number,
          },
        ),
        db_type: string,
      }),
    ),
    result: object({
      fields: array(string),
      records: array(array(queryValue)),
    }),
    has_more: boolean,
    timings: object({
      steps: array(object({ step: string, start_ms: number })),
      end_ms: number,
    }),
  },
  { aql: string },
);

export function parseQueryResult(value: unknown, at: string): QueryResult {
  const parsed = queryResult(value, at);
  validateQueryRows(parsed.columns, parsed.result, at);
  return parsed;
}

export function validateQueryRows(
  metadata: readonly Pick<QueryColumn, "name" | "semantic_type">[],
  result: QueryResult["result"],
  at: string,
  rowOffset = 0,
): void {
  const columns = new Map(metadata.map((column) => [column.name, column]));
  if (columns.size !== metadata.length)
    throw new Error(`anfra answered ${at}.columns with duplicate names`);
  if (result.fields.some((field) => !columns.has(field)))
    throw new Error(
      `anfra answered ${at}.result.fields without column metadata`,
    );
  for (const [rowIndex, row] of result.records.entries()) {
    if (row.length !== result.fields.length)
      throw new Error(
        `anfra answered ${at}.result.records[${String(rowOffset + rowIndex)}] with the wrong width`,
      );
    for (const [columnIndex, cell] of row.entries()) {
      if (
        columns.get(result.fields[columnIndex] ?? "")?.semantic_type !==
          "date" ||
        cell === null
      )
        continue;
      // Match the SDK annotations example, retaining the row's physical shape.
      if (
        typeof cell !== "string" ||
        !/^(\d{4})-(\d{2})-(\d{2})(T00:00:00(?:\.0+)?Z?)?$/.test(cell) ||
        new Date(`${cell.slice(0, 10)}T00:00:00Z`).toJSON() !==
          `${cell.slice(0, 10)}T00:00:00.000Z`
      ) {
        throw new Error(
          `anfra answered ${at}.result.records[${String(rowOffset + rowIndex)}][${String(columnIndex)}] that is not a date at its day's start`,
        );
      }
    }
  }
}

const diagramFields = { id: string, type: string, label: string };
const diagramOptional = {
  ref: string,
  tags: array(string),
  props: record(anything),
  links: array(
    object({ type: string, to: string }, { props: record(anything) }),
  ),
  sections: array(
    object({
      type: string,
      nodes: array((value, at) => diagramNode(value, at)),
    }),
  ),
};
const diagramNode: Parser<DiagramNode> = object(diagramFields, diagramOptional);

/** core.query.compile: the SQL the query compiles to. */
/**
 * A compile's SQL and its columns. anfra describes the columns of an explore
 * query only, so another query has none and its SQL never runs as SQL.
 */
export const parseCompiledSql: Parser<{
  sql: string;
  columns?: CompiledColumn[];
}> = (value, at) =>
  object({ sql: string }, { columns: parseCompiledColumns })(value, at);

export const parseLineageResult: Parser<LineageResult> = object({
  results: array(
    object(
      { target: object({ parent: string, child: string }), query: string },
      {
        error: string,
        diagram: object({
          version: literal(2),
          query: string,
          total: number,
          matched: array(string),
          schema: object({
            edges: record(string),
            types: record(
              object({ top_level: boolean, edges: record(array(string)) }),
            ),
          }),
          cards: array(
            object(
              { ...diagramFields, layer: number },
              { ...diagramOptional, detached: boolean },
            ),
          ),
          layers: array(
            object({
              index: number,
              card_ids: array(string),
              types: array(string),
            }),
          ),
        }),
      },
    ),
  ),
});

/**
 * core.search's hits a caller may see: a hidden field's left out, and of the
 * properties only those types.ts names, so no definition (a SQL fragment).
 * anfra answers hidden as the text "False"; any other value counts as hidden.
 */
export const parseSearchHits: Parser<EngineSearchHit[]> = (value, at) =>
  object({
    entities: array(
      object({
        entity_id: string,
        type: string,
        source: string,
        display_name: string,
        properties: object(named, { hidden: anything }),
      }),
    ),
  })(value, at)
    .entities.filter(({ properties: { hidden } }) =>
      [undefined, "False", false].some((shown) => shown === hidden),
    )
    .map(({ properties: { fqn, name }, ...hit }) => ({
      ...hit,
      properties: { fqn, name },
    }));

export const parseValidateResult: Parser<ValidateResult> = object({
  valid: boolean,
  diagnostics: array(compileError),
  reports: array(
    object(
      {
        type: string,
        validator: string,
        severity: string,
        message: string,
        fqn: string,
        filePath: string,
      },
      {
        code: anything,
        trace: array(
          object(
            { kind: string, name: string },
            {
              loc: object(
                { filePath: string },
                { line: number, column: number },
              ),
            },
          ),
        ),
      },
    ),
  ),
});

export const parseStatusResult: Parser<StatusResult> = object({
  repo: object({ id: string }, { logs: string }),
  server: object(
    { state: literal("healthy", "degraded", "not_running") },
    {
      url: string,
      instance_id: string,
      version: string,
      // Each sidecar is an object since anfra 0.28.0: its health is "ok" or
      // why it is not. anfra-node's worker pool is left out: nothing reads it.
      sidecars: object({
        node: object({ health: string }),
        "canal-query": object({ health: string }),
      }),
    },
  ),
});

export const parseVersion: Parser<string> = (value, at) =>
  object({ version: string })(value, at).version;
