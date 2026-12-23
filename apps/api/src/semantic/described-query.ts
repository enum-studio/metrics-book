/**
 * Whether anfra's description of a query's columns is that of its rows.
 *
 * It counts only where the query is one statement, with nothing but
 * declarations before it: then it can describe only itself (security review,
 * 23 December 2026). For any other text, text this reading does not know
 * included, the columns are read as the query's own, which carry every tag
 * they may hold.
 */

import { aqlStringEnd, withoutLimit } from "./aql-text.js";

const DECLARES = new Set(["dimension", "measure", "metric"]);
const OPENS = new Set(["(", "[", "{"]);
const CLOSES = new Set([")", "]", "}"]);
// A line comment, the only one AQL has, without what could hide a statement;
// then the words, numbers, dates and marks of AQL.
const TOKEN =
  /\s+|\/\/[^\n\r{}()[\];'"`]*(?:[\n\r]|$)|([A-Za-z_]\w*|\d+(?:\.\d+)?|@\d[\w:.-]*|[-+*/%.,:;(){}[\]=!<>|])/uy;

/** The words, marks and strings of a text, without comments, or undefined. */
function tokensOf(text: string): string[] | undefined {
  const tokens: string[] = [];
  for (let at = 0; at < text.length;) {
    if (text[at] === "'" || text[at] === '"') {
      const end = aqlStringEnd(text, at);
      if (end === undefined) return undefined;
      const string = text.slice(at, end);
      // A `$` in a string starts code.
      if (string.replace(/\\./gu, "").includes("$")) return undefined;
      tokens.push(string);
      at = end;
      continue;
    }
    TOKEN.lastIndex = at;
    const found = TOKEN.exec(text);
    if (!found) return undefined;
    if (found[1] !== undefined) tokens.push(found[1]);
    at = TOKEN.lastIndex;
  }
  return tokens;
}

/**
 * The own names, in lower case, that a query declares itself: a column of such
 * a name is the query's, whatever the catalog lists under it. Undefined where
 * the description may be another statement's, so no column is as described.
 */
export function describedQuery(
  aql: string,
  /** The expressions of its structured input, which anfra prints into it. */
  expressions: readonly string[] = [],
): ReadonlySet<string> | undefined {
  if (expressions.some((each) => tokensOf(each)?.includes(";") ?? true))
    return undefined;
  const text = withoutLimit(aql);
  const tokens = text === undefined ? undefined : tokensOf(text);
  if (!tokens) return undefined;
  const declared = new Set<string>();
  let start = 0;
  // `metric <name> = ...;` and `dimension <model>.<name> = ...;`
  while (DECLARES.has(tokens[start] ?? "")) {
    const equals = tokens.indexOf("=", start);
    const end = tokens.indexOf(";", start);
    const name = tokens[equals - 1];
    if (equals < 0 || end < equals || name === undefined) return undefined;
    if (![2, 4].includes(equals - start) || !/^\w+$/u.test(name))
      return undefined;
    declared.add(name.toLowerCase());
    start = end + 1;
  }
  let depth = 0;
  // Whether the explore that starts the statement is still to end.
  let open = tokens[start] === "explore";
  for (const [index, token] of tokens.entries()) {
    if (OPENS.has(token)) depth++;
    if (CLOSES.has(token) && --depth < 0) return undefined;
    if (depth > 0) continue;
    // A second statement, with a semicolon or, were anfra to take it, without.
    if (token.toLowerCase() === "explore" && index !== start) return undefined;
    if (open && index > start) {
      open = false;
      if (token !== "}" || ![undefined, "|", ";"].includes(tokens[index + 1]))
        return undefined;
    }
    if (
      token === ";" &&
      index >= start &&
      tokens.slice(index).some((after) => after !== ";")
    )
      return undefined;
  }
  return depth === 0 && start < tokens.length ? declared : undefined;
}
