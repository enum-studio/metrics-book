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
  /** The call takes its receiver from a pipe, which becomes its first argument. */
  piped?: true;
};

/**
 * The text with string literals and `//` and `/* *\/` comments blanked, the
 * same length, so an index into one is an index into the other.
 */
function codeOnly(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i] ?? "";
    if (c === "'" || c === '"') {
      let j = i + 1;
      for (; j < text.length && text[j] !== c; j++) if (text[j] === "\\") j++;
      j = Math.min(j + 1, text.length);
      out += c + " ".repeat(Math.max(0, j - i - 1));
      i = j;
      continue;
    }
    if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      const end =
        text[i + 1] === "/"
          ? text.indexOf("\n", i)
          : text.indexOf("*/", i + 2) + 2;
      const j = end <= i + 1 ? text.length : end;
      out += " ".repeat(j - i);
      i = j;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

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
 * as an allowed call, which fails closed. A passthrough that takes its
 * receiver from a pipe (`'read_csv' | sql_text('date')`, whose receiver
 * becomes its first argument) is refused whatever it names.
 */
export function passthroughOffList(
  aql: string,
  input: unknown,
  allowed: ReadonlySet<string>,
): OffListCall | undefined {
  const found = (field: string, text: string): OffListCall | undefined => {
    const code = codeOnly(text);
    for (const match of text.matchAll(new RegExp(PASSTHROUGH.source, "gi"))) {
      const name = match[0].toLowerCase();
      if (name.startsWith("ai_")) return { field, name, native: name };
      // `'read_csv' | sql_text('x')` compiles to read_csv('x'): the pipe's
      // receiver is the native function, so a piped passthrough is refused.
      if (code.slice(0, match.index).trimEnd().endsWith("|"))
        return { field, name, native: null, piped: true };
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

/**
 * The native functions a dataset's own definitions in git name through a
 * passthrough, folded: the plan wall accepts them in that dataset's plans
 * (planFunctionOffList). Definitions are reviewed (rule 6) and may call what
 * they need; caller AQL still gets only the allowlist. A name read from
 * anything but a plain quoted first argument is not added, which fails
 * closed: the plan wall then refuses the plan that calls it.
 */
export function governedPassthroughNatives(
  definitions: Iterable<string>,
): ReadonlySet<string> {
  const natives = new Set<string>();
  for (const text of definitions)
    for (const match of text.matchAll(new RegExp(PASSTHROUGH.source, "gi"))) {
      if (match[0].toLowerCase().startsWith("ai_")) continue;
      const native = NATIVE_NAME.exec(
        text.slice(match.index + match[0].length),
      )?.[1]?.toLowerCase();
      if (native !== undefined) natives.add(native);
    }
  return natives;
}
