import { createHash } from "node:crypto";
import type { QueryTransforms } from "./query-input.js";
import { planTree } from "./plan-syntax.js";
import type { QueryColumn } from "./types.js";

// SQL anfra may run without compiling it again (AGENTS.md rule 4;
// docs/specs/2026-12-13-run-compiled-sql.md). The engine's runCompiled takes
// one of these and nothing else, never a string. One is made in two places
// only: where engine.ts parses anfra's own compile answer, and in
// compiled-sql-store.ts after a stored row's MAC checked
// (run-compiled_security_test.ts pins both).

/** The one data source a served project has, and the only one SQL runs on. */
export const SERVED_DATA_SOURCE = "serve";

/** A column of a compile answer, before the query ran: no Arrow or database type. */
export type CompiledColumn = Omit<
  QueryColumn,
  "arrow_type" | "db_type" | "date_grain"
>;

/** The request a SQL was compiled for, as anfra received it. */
export type CompiledFor = {
  dataset: string;
  aql: string;
  input: QueryTransforms | undefined;
};

/**
 * JSON with every object's keys sorted and no whitespace, so a value reads the
 * same before it is stored as jsonb and after Postgres rewrote it.
 */
export function canonicalJson(value: unknown): string {
  const sorted = (each: unknown): unknown =>
    Array.isArray(each)
      ? each.map(sorted)
      : typeof each === "object" && each !== null
        ? Object.fromEntries(
            Object.entries(each)
              .filter(([, held]) => held !== undefined)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([key, held]) => [key, sorted(held)]),
          )
        : each;
  return JSON.stringify(sorted(value ?? null));
}

const requestOf = ({ dataset, aql, input }: CompiledFor): string =>
  createHash("sha256")
    .update(canonicalJson([dataset, aql, input ?? null]))
    .digest("hex");

// Only an instance the constructor registered is one: a structural copy, a
// spread or a value with the same prototype is not in the set.
const made = new WeakSet<object>();

export class RunnableSql {
  readonly #sql: string;
  readonly #request: string;
  readonly #columns: readonly CompiledColumn[];
  readonly #origin: "compiled" | "stored";

  private constructor(
    compiledFor: CompiledFor,
    sql: string,
    columns: readonly CompiledColumn[],
    origin: "compiled" | "stored",
  ) {
    this.#sql = sql;
    this.#request = requestOf(compiledFor);
    this.#columns = Object.freeze(
      columns.map((column) => Object.freeze({ ...column })),
    );
    this.#origin = origin;
    made.add(this);
    Object.freeze(this);
  }

  /** engine.ts only: the answer of anfra's own /core.query.compile. */
  static fromCompile(
    compiledFor: CompiledFor,
    sql: string,
    columns: readonly CompiledColumn[],
  ): RunnableSql {
    return new RunnableSql(compiledFor, sql, columns, "compiled");
  }

  /** compiled-sql-store.ts only: a stored row whose MAC checked. */
  static fromStore(
    compiledFor: CompiledFor,
    sql: string,
    columns: readonly CompiledColumn[],
  ): RunnableSql {
    return new RunnableSql(compiledFor, sql, columns, "stored");
  }

  /** Whether a value is one of these, and not a copy or a look-alike. */
  static is(value: unknown): value is RunnableSql {
    return typeof value === "object" && value !== null && made.has(value);
  }

  get sql(): string {
    return this.#sql;
  }
  get columns(): readonly CompiledColumn[] {
    return this.#columns;
  }
  /** Compiled by this process, or read back from Postgres under its MAC. */
  get origin(): "compiled" | "stored" {
    return this.#origin;
  }
  get dataSource(): typeof SERVED_DATA_SOURCE {
    return SERVED_DATA_SOURCE;
  }
  /** Whether it was compiled for exactly this dataset, AQL and input. */
  compiledFor(request: CompiledFor): boolean {
    return this.#request === requestOf(request);
  }
  /** What a log or JSON may read of it: never the SQL. */
  toJSON(): Record<string, unknown> {
    return { name: "RunnableSql", origin: this.#origin };
  }
}

/** anfra's own `limit:` directive, which it applies outside the SQL (ExtractLimit). */
const LIMIT_DIRECTIVE = /\}\s+limit:\s*[^\n]*/u;
export const hasLimitDirective = (aql: string): boolean =>
  LIMIT_DIRECTIVE.test(aql);

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** The last name of a plain column reference, or undefined for a `*`. */
function referenceName(value: unknown): string | undefined {
  const fields = asObject(asObject(value)?.ColumnRef)?.fields;
  if (!Array.isArray(fields)) return undefined;
  const name = asObject(asObject(fields.at(-1))?.String)?.sval;
  return typeof name === "string" ? name : undefined;
}

function outputNames(tree: unknown): readonly string[] | undefined {
  const statements = asObject(tree)?.stmts;
  if (!Array.isArray(statements) || statements.length !== 1) return undefined;
  let select = asObject(asObject(asObject(statements[0])?.stmt)?.SelectStmt);
  // A set operation answers under its first branch's names.
  while (select !== undefined && asObject(select.larg) !== undefined)
    select = asObject(select.larg);
  const targets = select?.targetList;
  if (!Array.isArray(targets) || targets.length === 0) return undefined;
  const names: string[] = [];
  for (const target of targets) {
    const result = asObject(asObject(target)?.ResTarget);
    const name =
      typeof result?.name === "string" && result.name !== ""
        ? result.name
        : referenceName(result?.val);
    if (name === undefined) return undefined;
    names.push(name);
  }
  return names;
}

/**
 * The names a plan answers under, in order, from the parse tree its proofs
 * read; undefined when one is unnamed, a `*`, or the plan does not parse.
 */
export async function planOutputNames(
  sql: string,
): Promise<readonly string[] | undefined> {
  try {
    return outputNames(await planTree(sql));
  } catch {
    return undefined;
  }
}

/** Whether two lists of names are the same, in order, byte for byte. */
export const sameNames = (
  a: readonly string[],
  b: readonly string[],
): boolean =>
  a.length === b.length && a.every((name, index) => name === b[index]);
