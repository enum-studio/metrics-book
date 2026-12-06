/**
 * anfra's SQL passthrough functions paste a native SQL call into the compiled
 * query: `sql_text('COLUMNS', '^email$')` becomes DuckDB's `COLUMNS(...)`,
 * which reads a column no reference names. anfra 0.24.0 documents ten
 * (`sql_text`, `sql_number`, `sql_date`, `sql_datetime`, `sql_truefalse` and
 * the same five as `agg_*`), plus `ai_*` where the warehouse has AI functions. Every
 * other AQL construct compiles to SQL anfra chooses from typed AQL.
 *
 * The match covers the raw text, string literals included, and any case: a
 * literal that only looks like a call is refused too, which fails closed.
 * The `sql_` and `agg_` names carry no leading word boundary, because anfra's
 * `params { }` operators glue to a value (`issql_text(`, `1sql_text(`); a
 * longer identifier that ends in one is refused, which only fails closed.
 * `ai_` needs a call, so a field named `orders.ai_score` passes.
 */
const PASSTHROUGH =
  /(?:sql|agg)_(?:text|number|date|datetime|truefalse)\b|\bai_[a-z0-9_]+(?=\s*\()/i;

/** Where a passthrough call sits in a query request, and its name. */
export type PassthroughCall = { field: string; name: string };

/**
 * The first passthrough function named in caller AQL or anywhere in its
 * structured input (filters, conditions, sorts and drills), with the request
 * field that holds it, such as `aql` or `input.conditions[0].expr`.
 */
export function passthroughCall(
  aql: string,
  input?: unknown,
): PassthroughCall | undefined {
  const found = (field: string, text: string) => {
    const match = PASSTHROUGH.exec(text);
    return match ? { field, name: match[0].toLowerCase() } : undefined;
  };
  const walk = (value: unknown, field: string): PassthroughCall | undefined => {
    if (typeof value === "string") return found(field, value);
    if (value === null || typeof value !== "object") return undefined;
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) {
        const call = walk(item, `${field}[${String(index)}]`);
        if (call) return call;
      }
      return undefined;
    }
    for (const [key, item] of Object.entries(value)) {
      const call =
        found(`${field}.${key}`, key) ?? walk(item, `${field}.${key}`);
      if (call) return call;
    }
    return undefined;
  };
  return found("aql", aql) ?? walk(input, "input");
}

/** A passthrough whose native function is off the allowlist, or unreadable. */
export type OffListCall = PassthroughCall & {
  /** The native function it names, folded; null when no plain name is read. */
  native: string | null;
};

// The native function a passthrough names: its first argument, one plain
// single-quoted name. Anything else (a schema, a quote, an escape, a call, a
// name built from a value) is unreadable and refused.
const NATIVE_NAME = /^\s*\(\s*'([A-Za-z_][A-Za-z0-9_]*)'\s*[,)]/;

/**
 * The first passthrough in caller AQL or its structured input whose native
 * function is not in `allowed`, for every caller (security review, 6
 * December 2026). A passthrough pastes its first argument into the plan as a
 * function name, so `sql_text('query_to_xml', 'select ...')` ran any SQL the
 * warehouse reader could, on any relation it can read, past the per-dataset
 * access decision. `allowed` holds only functions that read nothing but
 * their arguments (BOUND_PLAN_FUNCTIONS). Every `ai_*` call is refused: no
 * AI function is on the list. A match inside a string literal must also read
 * as an allowed call, which fails closed.
 */
export function passthroughOffList(
  aql: string,
  input: unknown,
  allowed: ReadonlySet<string>,
): OffListCall | undefined {
  const found = (field: string, text: string): OffListCall | undefined => {
    for (const match of text.matchAll(new RegExp(PASSTHROUGH.source, "gi"))) {
      const name = match[0].toLowerCase();
      if (name.startsWith("ai_")) return { field, name, native: name };
      const native = NATIVE_NAME.exec(
        text.slice(match.index + match[0].length),
      )?.[1]?.toLowerCase();
      if (native === undefined) return { field, name, native: null };
      if (!allowed.has(native)) return { field, name, native };
    }
    return undefined;
  };
  const walk = (value: unknown, field: string): OffListCall | undefined => {
    if (typeof value === "string") return found(field, value);
    if (value === null || typeof value !== "object") return undefined;
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) {
        const call = walk(item, `${field}[${String(index)}]`);
        if (call) return call;
      }
      return undefined;
    }
    for (const [key, item] of Object.entries(value)) {
      const call =
        found(`${field}.${key}`, key) ?? walk(item, `${field}.${key}`);
      if (call) return call;
    }
    return undefined;
  };
  return found("aql", aql) ?? walk(input, "input");
}
