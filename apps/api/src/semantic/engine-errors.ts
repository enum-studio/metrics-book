import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { aqlEscaped } from "@metrics-book/charts/page-queries";

/** EngineDetail as the REST schema and MCP output name it. */
export const engineDetailShape = z
  .object({
    code: z.string().nullable(),
    message: z.string(),
    diagnostics: z
      .array(
        z.object({
          message: z.string(),
          severity: z.string().nullable(),
          line: z.number().nullable(),
          column: z.number().nullable(),
        }),
      )
      .optional(),
    violations: z
      .array(z.object({ field: z.string().nullable(), message: z.string() }))
      .optional(),
  })
  .meta({ id: "EngineDetail" });

/**
 * What a caller reads of anfra's refusal: its message, code and diagnostics,
 * so an agent can fix its query. Infrastructure is redacted, never the
 * substance (docs/decisions/anfra.md, "anfra's errors reach the caller").
 */
export type EngineDetail = {
  /** anfra's own code, such as query_invalid or query_failed. */
  code: string | null;
  message: string;
  /** Where the AQL is wrong, for a compile or typecheck error. */
  diagnostics?: {
    message: string;
    severity: string | null;
    line: number | null;
    column: number | null;
  }[];
  /** Which input anfra refused, for a validation error. */
  violations?: { field: string | null; message: string }[];
};

export type RedactionContext = {
  /** The request body anfra received: what a quoted value may echo. */
  sent: string;
  /** Values the api added that the caller did not send: row-rule values. */
  withheld: readonly string[];
  /** Whether the text came from the data source, which can quote stored values. */
  dataSource: boolean;
  /**
   * Whether row rules bound the request. A data source error then echoes no
   * literal the caller sent: a list of guesses would be an oracle for a value
   * of a row outside the caller's rules.
   */
  rowScoped?: boolean;
};

const MAX_DETAIL_CHARS = 4096;
const SECRET_SUFFIX = /(?:SECRET|PASSWORD|TOKEN|_KEY|_URL|_DSN|CREDENTIALS?)$/u;
const MIN_SECRET_CHARS = 6;

let secretCache: readonly string[] | undefined;

/**
 * Names in the project's secrets.yml and the values the process holds for
 * them, plus every variable whose name says it is a credential. Read once.
 */
export function secretTerms(
  environment: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  if (environment === process.env && secretCache !== undefined)
    return secretCache;
  const names = new Set<string>();
  const root = environment.PROJECT_ROOT;
  if (root !== undefined) {
    try {
      const manifest: unknown = parse(
        readFileSync(join(root, "secrets.yml"), "utf8"),
      );
      if (Array.isArray(manifest))
        for (const entry of manifest)
          if (
            typeof entry === "object" &&
            entry !== null &&
            typeof (entry as { name?: unknown }).name === "string"
          )
            names.add((entry as { name: string }).name);
    } catch {
      // A project without secrets.yml has only the suffix rule.
    }
  }
  for (const name of Object.keys(environment))
    if (SECRET_SUFFIX.test(name)) names.add(name);
  const terms = new Set<string>();
  for (const name of names) {
    if (name.length >= MIN_SECRET_CHARS) terms.add(name);
    const value = environment[name];
    if (value !== undefined && value.length >= MIN_SECRET_CHARS)
      terms.add(value);
  }
  const found = [...terms].sort((a, b) => b.length - a.length);
  if (environment === process.env) secretCache = found;
  return found;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

function replaceTerm(text: string, term: string, mark: string): string {
  if (term === "") return text;
  return text.replace(
    new RegExp(`(?<![A-Za-z0-9_])${escape(term)}(?![A-Za-z0-9_])`, "gu"),
    mark,
  );
}

/** A word that names the double-quoted identifier after it. */
const IDENTIFIER_LEAD =
  /\b(?:column|columns|relation|table|schema|database|view|index|constraint|function|type|catalog|alias|field|name|model|dataset|operator|sequence|role|user|extension|referenced column)\s+$/iu;

const SQL_TYPES =
  "TINYINT|SMALLINT|INTEGER|INT|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|DOUBLE|REAL|DECIMAL|NUMERIC|VARCHAR|TEXT|BOOLEAN|DATE|TIME|TIMESTAMP|TIMESTAMPTZ|TIMESTAMP WITH TIME ZONE|INTERVAL|BLOB|UUID|JSON|NULL|ANY|INT32|INT64|integer|bigint|smallint|numeric|text|boolean|date|timestamp|double precision|character varying|jsonb|json";
/** A quoted argument type list, such as DuckDB's '(BIGINT, DOUBLE)'. */
const SQL_TYPE_LIST = new RegExp(
  `^\\((?:(?:${SQL_TYPES})(?:\\(\\d+(?:, ?\\d+)?\\))?(?:\\[\\])?(?:, (?=.))?)+\\)$`,
  "u",
);

const IPV6 = /(?<![\w:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![\w:])/gu;

/**
 * anfra's message with infrastructure redacted: secrets, row-rule values,
 * connection strings, absolute paths, addresses, hosts, ports, database
 * users, roles and database names, and on a data source error every quoted
 * value the caller did not send.
 */
export function redactEngineText(
  text: string,
  context: RedactionContext,
  secrets: readonly string[] = secretTerms(),
): string {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join("[secret]");
  // Each row-rule value as written, as a SQL literal doubles its quotes, as
  // JSON escapes it and as an AQL literal escapes it with backslashes.
  const withheld = new Set(
    context.withheld.flatMap((value) => [
      value,
      value.replaceAll("'", "''"),
      JSON.stringify(value).slice(1, -1),
      aqlEscaped(value),
      // anfra may print a `$` without its escape.
      aqlEscaped(value).replaceAll("\\$", "$"),
    ]),
  );
  for (const value of [...withheld].sort((a, b) => b.length - a.length))
    out = replaceTerm(out, value, "[withheld]");
  out = out
    // postgres://user:pass@host:5432/db and every other URI.
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`]+/giu, "[connection]")
    // libpq and pgx key=value: `user=x database=y`, host=, password=.
    .replace(
      /\b(user|username|password|host|hostaddr|port|dbname|database|role|sslcert|sslkey|sslrootcert)=("[^"]*"|'[^']*'|[^\s`'",;)]+)/giu,
      "$1=[redacted]",
    )
    // Postgres names its user, role, database and server in double quotes.
    .replace(
      /\b(user|role|database|server at|host|schema owner)\s+"[^"]*"/giu,
      '$1 "[redacted]"',
    )
    // Absolute paths: a file, a directory, a socket. Two segments at least,
    // so AQL's `/` and `//` and a regex such as /\s/ stay.
    .replace(
      /(?<![\w.:/])(?:~|[A-Za-z]:)?(?:\/|\\)(?:[\w.@+-]+(?:\/|\\))+[\w.@+-]*/gu,
      "[path]",
    )
    // IPv4 with an optional port, then IPv6.
    .replace(
      /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?![\w.])/gu,
      "[address]",
    )
    .replace(IPV6, (match) =>
      match.includes("::") || match.split(":").length >= 6
        ? "[address]"
        : match,
    )
    // host:port and the host pgx names after an address: "[address] (postgres)".
    .replace(/\b([A-Za-z][\w.-]*):(\d{2,5})\b/gu, "[address]")
    .replace(/\[?\[address\]\]?(?::\d{1,5})?/gu, "[address]")
    .replace(/\[address\]\s*\([^)\s]+\)/gu, "[address]")
    .replace(/\bport\s+\d{1,5}\b/giu, "port [redacted]");
  if (context.dataSource)
    out = redactStoredValues(out, callerTerms(context.sent, context.rowScoped));
  return out.length > MAX_DETAIL_CHARS
    ? `${out.slice(0, MAX_DETAIL_CHARS)} [truncated]`
    : out;
}

/**
 * Words of a data source error's own text: PostgreSQL's and DuckDB's error
 * classes and the words of their messages. Any other word after the error
 * class is a stored value unless the caller sent it as a field or function
 * name, or, outside row rules, as a literal of its own.
 */
const ENGINE_WORDS = new Set(
  `run query get connection connect open database databases driver sql could
  not cannot can failed fail error errors fatal detail hint context warning
  invalid input syntax for type types value values out of range field fields
  division by zero overflow underflow in multiplication addition subtraction
  conversion convert string to from when casting cast source column columns
  table tables relation schema function functions operator operators does
  exist exists no matches the given name names and argument arguments you
  might need add explicit casts candidate binder catalog parser constraint
  parse according format specifier expected a an number numbers malformed
  json at byte bytes position character characters line lines literal is or
  with without unimplemented internal io file directory such permission
  denied password authentication auth user role tls ssl server refused sasl
  timeout canceled cancelled statement due memory limit disk space full
  sqlstate unknown unsupported unexpected end near only must be digit digits
  month day year hour minute second timezone zone time date timestamp
  interval precision scale double integer bigint numeric decimal text
  varchar boolean this that it its on as are was were has have used use
  while reading read write writing select where group order offset join left
  right inner outer case then else null true false like ilike between
  distinct over partition filter having union all any some count sum avg min
  max check result results too large many few key keys violates violation
  duplicate unique foreign primary reference referenced path address
  redacted secret withheld truncated xml bytea jsonb int2 int4 int8 float4
  float8 bpchar regclass tsvector tsquery money inet cidr oid struct
  expected enum`
    .split(/\s+/u)
    .filter(Boolean),
);
for (const type of SQL_TYPES.split("|")) ENGINE_WORDS.add(type.toLowerCase());

/** What a data source error may quote back of the caller's own request. */
type CallerTerms = {
  /** Whole literals: strings and numbers outside a list. */
  literals: ReadonlySet<string>;
  /** Field, model and function names, and the words of those literals. */
  words: ReadonlySet<string>;
};

const IDENTIFIER_AT = /[A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)*(?=\s*(\()?)/uy;
const NUMBER_AT = /-?\d+(?:\.\d+)?/uy;
const WORD = /[\p{L}\p{N}_$]+/gu;

/** A string literal of AQL from its opening quote: its value and its end. */
function literalAt(text: string, at: number): { value: string; end: number } {
  const quote = text[at];
  let value = "";
  let end = at + 1;
  while (end < text.length) {
    const next = text[end] ?? "";
    if (next === "\\" && end + 1 < text.length) {
      value += text[end + 1] ?? "";
      end += 2;
    } else if (next === quote && text[end + 1] === quote) {
      value += quote;
      end += 2;
    } else if (next === quote) break;
    else {
      value += next;
      end += 1;
    }
  }
  return { value, end };
}

/**
 * The terms a data source error may echo of the caller's request: the field
 * and function names its AQL and input name, and, without row rules, each
 * literal it passes or compares that is not one of a list. A list such as
 * `in ['Alice', 'Bob', 'Hidden']` is a set of guesses: echoing the one a row
 * holds would confirm it, so a list's items are never echoed, and with row
 * rules no literal is (docs/security/threat_model.md, B3).
 */
function callerTerms(sent: string, rowScoped = false): CallerTerms {
  const literals = new Set<string>();
  const words = new Set<string>();
  const scan = (text: string) => {
    const open: string[] = [];
    let at = 0;
    while (at < text.length) {
      const char = text[at] ?? "";
      const inList = open.includes("[");
      const after = text[at - 1] ?? "";
      // An AQL comment names nothing the query uses: a word there, such as
      // `// Hidden(`, would keep a stored value of that spelling.
      if (char === "/" && text[at + 1] === "/") {
        const end = text.indexOf("\n", at);
        at = end === -1 ? text.length : end;
        continue;
      }
      if (char === "/" && text[at + 1] === "*") {
        const end = text.indexOf("*/", at + 2);
        at = end === -1 ? text.length : end + 2;
        continue;
      }
      if (char === "'" || char === '"') {
        const { value, end } = literalAt(text, at);
        if (!rowScoped && !inList) literals.add(value);
        // The native function a passthrough calls, such as 'strptime', is a
        // name, not a value: a guess there names no function and reads no row.
        if (
          /^[A-Za-z_][\w]*$/u.test(value) &&
          /\b(?:sql|agg)_[a-z]+\(\s*$/iu.test(text.slice(0, at))
        )
          words.add(value);
        at = end + 1;
        continue;
      }
      if ("([{".includes(char)) open.push(char);
      else if (")]}".includes(char)) open.pop();
      if (/[A-Za-z_]/u.test(char) && !/[\w$]/u.test(after)) {
        IDENTIFIER_AT.lastIndex = at;
        const match = IDENTIFIER_AT.exec(text);
        if (match) {
          // A dotted field or a called function: a guess in either place
          // fails to compile and never reaches a row.
          if (match[0].includes(".") || match[1] !== undefined)
            for (const part of match[0].split(".")) words.add(part);
          at += match[0].length;
          continue;
        }
      }
      if (/[\d-]/u.test(char) && !/[\w.$]/u.test(after)) {
        NUMBER_AT.lastIndex = at;
        const match = NUMBER_AT.exec(text);
        if (match) {
          if (!rowScoped && !inList) literals.add(match[0]);
          at += match[0].length;
          continue;
        }
      }
      at += 1;
    }
  };
  // The caller's AQL and every string of its input, but never a filter's
  // values: those are a list.
  const walk = (value: unknown, key?: string) => {
    if (key === "values") return;
    if (typeof value === "string") scan(value);
    else if (Array.isArray(value)) for (const item of value) walk(item);
    else if (isObject(value))
      for (const [name, item] of Object.entries(value)) walk(item, name);
  };
  try {
    walk(JSON.parse(sent));
  } catch {
    scan(sent);
  }
  return { literals, words };
}

const MARK = /^\[[a-z]+\]$/u;
/**
 * A number is a place in the message only in the engines' own phrasing:
 * `at character 15`, `at byte 0`, `at line 3`, `at position 7`, `at offset
 * 2`, and the code after SQLSTATE. A number after `line` alone may be a
 * stored value (`line 4711 invalid date`), so it goes.
 */
const PLACE_WORDS = new Set([
  "line",
  "position",
  "byte",
  "character",
  "offset",
]);
/**
 * DuckDB's own format hints: `expected format is (YYYY-MM-DD)` and
 * `(YYYY-MM-DD HH:MM:SS[.US][±HH:MM| ZONE])`, a chunk at a time.
 */
const FORMAT_HINT =
  /^(?:\(YYYY-MM-DD\)?|HH:MM:SS\[\.US\]\[±HH:MM\||ZONE\]\))[.,;]?$/u;
const TYPE_WIDTH = new RegExp(`^(?:${SQL_TYPES})\\(\\d+(?:, ?\\d+)?\\)$`, "iu");
/**
 * Where a stored value ends inside a double-quoted span the engines write,
 * so a caller's own string after it is checked on its own: DuckDB's
 * `Could not parse string "..." according to format specifier "%Y"`,
 * PostgreSQL's `invalid value "..." for "Month"`.
 */
const SPAN_SEPARATORS = ['" according to format specifier "', '" for "'];
const CARET = /^[ \t]*\^[ \t]*$/u;
const CONTEXT_LINE = /^LINE \d+:/u;

/**
 * A data source error with every stored value it may quote replaced by
 * [value]. What stays: the engine's own words (the error class, the SQLSTATE,
 * the function or cast that failed), quoted identifiers the engine names,
 * DuckDB's argument type lists, the compiled query's context lines, places in
 * the message, the caller's field and function names, and outside row rules
 * the caller's own literals. A double-quoted value runs to the last double
 * quote on its line, so a quote inside a value never ends it early; free
 * text keeps only the words above, so an unquoted value goes too.
 */
function redactStoredValues(text: string, caller: CallerTerms): string {
  const keepWhole = (value: string) =>
    value === "" || MARK.test(value) || caller.literals.has(value);
  let previous = "";
  let beforePrevious = "";
  const place = () =>
    previous.toLowerCase() === "sqlstate" ||
    (PLACE_WORDS.has(previous.toLowerCase()) &&
      beforePrevious.toLowerCase() === "at");
  const keepWord = (word: string) =>
    /^\d/u.test(word)
      ? caller.literals.has(word) || place()
      : ENGINE_WORDS.has(word.toLowerCase()) || caller.words.has(word);
  const plain = (run: string) =>
    run.replace(/\S+/gu, (chunk) => {
      const [, lead = "", core = "", trail = ""] =
        /^([([{"'`]*)(.*?)([)\]}"'`.,;:!?]*)$/su.exec(chunk) ?? [];
      const tokens = core.match(WORD) ?? [];
      let kept =
        MARK.test(chunk) || TYPE_WIDTH.test(core) || FORMAT_HINT.test(chunk);
      if (!kept) {
        kept = true;
        for (const token of tokens) {
          if (!keepWord(token)) kept = false;
          beforePrevious = previous;
          previous = token;
        }
      }
      return kept ? chunk : `${lead}[value]${trail}`;
    });
  // A quoted span's content: a value, then perhaps the caller's own string.
  const span = (content: string, quote: string) => {
    if (quote === '"')
      for (const separator of SPAN_SEPARATORS) {
        const split = content.lastIndexOf(separator);
        if (split !== -1) {
          const value = content.slice(0, split);
          const rest = content.slice(split + separator.length);
          return `${keepWhole(value) ? value : "[value]"}${separator}${keepWhole(rest) ? rest : "[value]"}`;
        }
      }
    return keepWhole(content) ? content : "[value]";
  };
  const lines = text.split("\n");
  // DuckDB repeats the text it could not read on its own line, a caret under
  // the place: `Could not parse string "SE" ...\nSE\n^`.
  for (const [index, line] of lines.entries()) {
    const above = lines[index - 1];
    if (
      above !== undefined &&
      CARET.test(line) &&
      !CONTEXT_LINE.test(above) &&
      !keepWhole(above)
    )
      lines[index - 1] = "[value]";
  }
  let pending: string | undefined;
  const result = lines.map((line) => {
    // The compiled query's context line and DuckDB's caret are not values,
    // unless a quoted value is still open: then the line is its rest.
    if (pending === undefined && (CONTEXT_LINE.test(line) || CARET.test(line)))
      return line;
    let out = "";
    let at = 0;
    previous = "";
    beforePrevious = "";
    if (pending !== undefined) {
      // A value that spans lines: the rest of it, up to its closing quote.
      const close = line.lastIndexOf(pending);
      if (close === -1) return "[value]";
      const content = span(line.slice(0, close), pending);
      out = `${content.startsWith("[value]") ? "" : "[value]"}${content}${pending}`;
      at = close + 1;
      pending = undefined;
    }
    let run = "";
    const letter = (offset: number) => /[\p{L}\p{N}]/u.test(line[offset] ?? "");
    while (at < line.length) {
      const char = line[at] ?? "";
      // An apostrophe inside a word, as in O'Brien, opens no quote.
      const quote =
        char === '"' || (char === "'" && !(letter(at - 1) && letter(at + 1)));
      if (!quote) {
        run += char;
        at += 1;
        continue;
      }
      out += plain(run);
      run = "";
      const next = line.indexOf(char, at + 1);
      const inner = next === -1 ? "" : line.slice(at + 1, next);
      const before = line.slice(Math.max(0, at - 24), at);
      const identifier =
        char === '"' &&
        /^[A-Za-z_][\w$]*$/u.test(inner) &&
        (IDENTIFIER_LEAD.test(before) ||
          before.endsWith(".") ||
          line[next + 1] === ".");
      if (
        next !== -1 &&
        (identifier ||
          MARK.test(inner) ||
          (char === "'" && SQL_TYPE_LIST.test(inner)))
      ) {
        out += line.slice(at, next + 1);
        at = next + 1;
        continue;
      }
      // A single-quoted SQL literal ends at its quote, '' doubled; a double
      // quoted value at the last double quote on the line.
      let close: number;
      if (char === "'") {
        const { end } = literalAt(line.replaceAll("\\", " "), at);
        close = end < line.length ? end : -1;
      } else {
        close = line.lastIndexOf('"');
        if (close === at) close = -1;
      }
      if (close === -1) {
        // Unclosed on this line: the value goes on to the next.
        out += `${char}[value]`;
        pending = char;
        at = line.length;
        continue;
      }
      out += `${char}${span(line.slice(at + 1, close), char)}${char}`;
      at = close + 1;
    }
    return out + plain(run);
  });
  return result
    .join("\n")
    .replace(/\[value\](?:[ \t]+\[value\])+/gu, "[value]");
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const numberOrNull = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/** The detail a caller reads of one anfra error body, redacted. */
export function engineDetail(
  fields: Record<string, unknown>,
  context: RedactionContext,
  secrets?: readonly string[],
): EngineDetail | undefined {
  const message = fields.message;
  if (typeof message !== "string") return undefined;
  const redact = (text: string) => redactEngineText(text, context, secrets);
  const code = typeof fields.code === "string" ? fields.code : null;
  const details = isObject(fields.details) ? fields.details : {};
  const diagnostics = Array.isArray(details.diagnostics)
    ? details.diagnostics.filter(isObject).slice(0, 20)
    : [];
  const violations = Array.isArray(details.violations)
    ? details.violations.filter(isObject).slice(0, 20)
    : [];
  return {
    code,
    message: redact(message.trim()),
    ...(diagnostics.length > 0 && {
      diagnostics: diagnostics.map((each) => ({
        message:
          typeof each.message === "string" ? redact(each.message.trim()) : "",
        severity: typeof each.severity === "string" ? each.severity : null,
        line: numberOrNull(each.line),
        column: numberOrNull(each.column),
      })),
    }),
    ...(violations.length > 0 && {
      violations: violations.map((each) => ({
        field:
          typeof each.field === "string" &&
          /^[\w.[\]-]{1,128}$/u.test(each.field)
            ? each.field
            : null,
        message:
          typeof each.message === "string" ? redact(each.message.trim()) : "",
      })),
    }),
  };
}
