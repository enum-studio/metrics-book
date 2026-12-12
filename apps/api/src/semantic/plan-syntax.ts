// First: V8 must read its tiering flags before libpg-query compiles.
import "./wasm-tiering.js";
import { parse, scan } from "libpg-query";

/**
 * What libpg-query reads from one compiled plan, kept by the plan's exact
 * text. Every checker of a query reads the same plan: planNames, the masking
 * and row checkers' prePass and the function wall. Before, each parsed and
 * scanned it again, three to five times a query, and a scan costs more than
 * the parse. Both are pure functions of the text, so an entry is never stale
 * and needs no invalidation: a new generation, tag or policy that changes the
 * plan changes its text, and every decision about the reader (tags, row rules,
 * the binder, Cerbos) still reads the shared tree afresh on each call.
 *
 * Trees are deep-frozen: a checker that wrote to one would throw instead of
 * changing what the next reader proves. A failed parse or scan is never kept,
 * so every caller sees its own error, as before.
 */
export type PlanTree = Awaited<ReturnType<typeof parse>>;

/**
 * The token facts the checkers read, from one scan in token order. Each
 * holds the refusal of the first token that fails, as each checker's own
 * loop over the tokens returned it.
 */
export type PlanLexemes = {
  /** planNames: a name the parse tree changes, which bindPlan cannot read. */
  readonly unbindable: string | undefined;
  /** prePass(sql, false): the suggestion of its refusal, if any. */
  readonly loose: string | undefined;
  /** prePass(sql, true): the suggestion of its refusal, if any. */
  readonly strict: string | undefined;
};

/** A plan above this size is read but not kept: every checker refuses one past 120,000 bytes. */
export const PLAN_SYNTAX_MAX_KEPT_BYTES = 120_000;
/**
 * What one node of a kept tree is counted as. A node of libpg-query's tree
 * took 23 to 38 bytes of heap on Node 24 (IN lists, OR chains, dense select
 * lists, wide expressions), and planNames' record of a plan adds at most a
 * name per node, so a kept plan is counted as its text plus 64 bytes a node.
 */
export const PLAN_SYNTAX_BYTES_PER_NODE = 64;
/**
 * What each kept plan costs beyond its text and tree: its entry, its map
 * slot, its lexemes and its planNames record with three sets. 4,000 kept
 * plans of 60 bytes held about 870 bytes each beyond their count on Node 24
 * (security review L5), so each plan is counted 2 KiB more.
 */
export const PLAN_SYNTAX_BYTES_PER_PLAN = 2048;
/**
 * The kept plans, in total, counted as above: about the plans of several
 * hundred report queries. A tree counted past it alone is never kept.
 */
export const PLAN_SYNTAX_BUDGET_BYTES = 16 * 1024 * 1024;

type Entry = {
  /** The text, then the text and the tree once it is read. */
  bytes: number;
  tree?: Promise<PlanTree>;
  lexemes?: Promise<PlanLexemes>;
  derived: Map<symbol, Promise<unknown>>;
};
const entries = new Map<string, Entry>();
let keptBytes = 0;

/** Drops the plans read longest ago until the kept plans fit, never `keep`. */
const fit = (keep: Entry) => {
  for (const [oldest, old] of entries) {
    if (keptBytes <= PLAN_SYNTAX_BUDGET_BYTES) return;
    if (old === keep) continue;
    entries.delete(oldest);
    keptBytes -= old.bytes;
  }
};

const entryOf = (sql: string): Entry | undefined => {
  const kept = entries.get(sql);
  if (kept) {
    // Most recently read last: the oldest is dropped first.
    entries.delete(sql);
    entries.set(sql, kept);
    return kept;
  }
  const text = Buffer.byteLength(sql);
  if (text > PLAN_SYNTAX_MAX_KEPT_BYTES) return undefined;
  const bytes = text + PLAN_SYNTAX_BYTES_PER_PLAN;
  const entry: Entry = { bytes, derived: new Map() };
  entries.set(sql, entry);
  keptBytes += bytes;
  fit(entry);
  return entry;
};

const forget = (sql: string, entry: Entry) => {
  if (entries.get(sql) !== entry) return;
  entries.delete(sql);
  keptBytes -= entry.bytes;
};

/** Counts a read tree against the budget, or forgets a plan whose tree alone exceeds it. */
const weigh = (sql: string, entry: Entry, nodes: number) => {
  const tree = nodes * PLAN_SYNTAX_BYTES_PER_NODE;
  if (entries.get(sql) !== entry) return;
  if (entry.bytes + tree > PLAN_SYNTAX_BUDGET_BYTES) {
    forget(sql, entry);
    return;
  }
  entry.bytes += tree;
  keptBytes += tree;
  fit(entry);
};

/** Keeps a settled value, or drops the entry when it failed, so no error is kept. */
function keep<T>(
  sql: string,
  entry: Entry,
  read: () => Promise<T>,
): Promise<T> {
  const pending = read();
  pending.catch(() => {
    forget(sql, entry);
  });
  return pending;
}

/** Freezes a tree and every node in it; returns how many nodes it holds. */
function deepFreeze(value: unknown): number {
  let nodes = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const next = stack.pop();
    if (next === null || typeof next !== "object" || Object.isFrozen(next))
      continue;
    nodes += 1;
    Object.freeze(next);
    for (const inner of Object.values(next)) stack.push(inner);
  }
  return nodes;
}

/** A name token as the parser reads it: without its quotes. */
export const dequote = (text: string) =>
  text.startsWith('"') ? text.slice(1, -1).replaceAll('""', '"') : text;

/**
 * A name as libpg-query and Postgres keep it: cut to at most 63 bytes, on a
 * character boundary. DuckDB keeps the whole name.
 */
export function clipName(name: string): string {
  let bytes = 0;
  let kept = "";
  for (const character of name) {
    bytes += Buffer.byteLength(character);
    if (bytes > 63) break;
    kept += character;
  }
  return kept;
}

type Token = Awaited<ReturnType<typeof scan>>["tokens"][number];

/**
 * The tokens of names over 63 bytes that only label an output of the plan's
 * outermost select, such as a metric named with 69 bytes. libpg-query reads
 * such a label cut to 63 bytes and DuckDB reads it whole, but nothing in the
 * plan binds to a label of the outermost select except a name that repeats
 * it, so the cut changes no binding when no other token of the plan starts
 * with the cut name. The answer's header carries the whole name, which the
 * masking reads through clipName. Every other name over 63 bytes refuses
 * (binder round 4 L1).
 */
async function outputLabels(
  sql: string,
  tokens: readonly Token[],
): Promise<ReadonlySet<number>> {
  const long = tokens.flatMap((token, index) =>
    token.tokenName === "IDENT" && Buffer.byteLength(dequote(token.text)) > 63
      ? [index]
      : [],
  );
  if (long.length === 0) return new Set();
  let tree: PlanTree;
  try {
    tree = await planTree(sql);
  } catch {
    return new Set();
  }
  type Node = Record<string, unknown> | undefined;
  const statements = (tree as { stmts?: unknown }).stmts;
  if (!Array.isArray(statements) || statements.length !== 1) return new Set();
  const select = ((statements[0] as Node)?.stmt as Node)?.SelectStmt as Node;
  if (
    select === undefined ||
    (select.op !== undefined && select.op !== "SETOP_NONE") ||
    !Array.isArray(select.targetList)
  )
    return new Set();
  const labels = (select.targetList as Node[]).flatMap((target) => {
    const name = (target?.ResTarget as Node)?.name;
    return typeof name === "string" ? [name.toLowerCase()] : [];
  });
  // Any token read as a name, a string or a keyword, without its quotes.
  const spelled = (token: Token) =>
    token.text
      .replace(/^['"]|['"]$/g, "")
      .replaceAll('""', '"')
      .toLowerCase();
  const kept = new Set<number>();
  for (const index of long) {
    const whole = spelled(tokens[index] as Token);
    const cut = labels.filter(
      (label) => Buffer.byteLength(label) >= 60 && whole.startsWith(label),
    );
    if (cut.length !== 1) continue;
    const label = cut[0] as string;
    if (label !== clipName(whole)) continue;
    const sharing = tokens.filter((token) => spelled(token).startsWith(label));
    if (sharing.length === 1) kept.add(index);
  }
  return kept;
}

async function readLexemes(sql: string): Promise<PlanLexemes> {
  let unbindable: string | undefined;
  let loose: string | undefined;
  let strict: string | undefined;
  const { tokens } = await scan(sql);
  const labels = await outputLabels(sql, tokens);
  for (const [index, token] of tokens.entries()) {
    const label = labels.has(index);
    const long =
      !label &&
      token.tokenName === "IDENT" &&
      Buffer.byteLength(dequote(token.text)) > 63;
    // planNames (binder round 4 L1).
    if (/^u&"/i.test(token.text)) unbindable ??= "a Unicode escape name";
    if (long) unbindable ??= "a name over 63 bytes";
    // prePass, in its own order: a token's first failing rule is its refusal.
    let common: string | undefined;
    if (["UIDENT", "USCONST", "C_COMMENT"].includes(token.tokenName))
      common = "Use plain field names, without comments.";
    else if (long) common = "Use names of at most 63 bytes.";
    loose ??= common;
    if (strict === undefined) {
      if (common !== undefined) strict = common;
      else if (
        token.tokenName === "IDENT" &&
        !(
          label
            ? /^(?:[A-Za-z_][A-Za-z_0-9]*|"[A-Za-z0-9_.:> -]+")$/u
            : /^(?:[A-Za-z_][A-Za-z_0-9]{0,62}|"[A-Za-z0-9_.:> -]{1,63}")$/u
        ).test(token.text)
      )
        strict = "Use plain field names.";
      else if (
        token.tokenName === "SCONST" &&
        !/^'(?:[^'\\]|'')*'$/su.test(token.text)
      )
        strict = "Use plain values.";
    }
  }
  return Object.freeze({ unbindable, loose, strict });
}

/** libpg-query's parse tree of a plan, deep-frozen, read once per plan text. */
export function planTree(sql: string): Promise<PlanTree> {
  const entry = entryOf(sql);
  if (!entry) return parse(sql);
  entry.tree ??= keep(sql, entry, async () => {
    const tree = await parse(sql);
    weigh(sql, entry, deepFreeze(tree));
    return tree;
  });
  return entry.tree;
}

/** The token facts of a plan, read once per plan text. */
export function planLexemes(sql: string): Promise<PlanLexemes> {
  const entry = entryOf(sql);
  if (!entry) return readLexemes(sql);
  entry.lexemes ??= keep(sql, entry, () => readLexemes(sql));
  return entry.lexemes;
}

/**
 * A value derived from the plan's text alone, read once per plan text. The
 * key names the derivation; the value must depend on nothing but `sql` and
 * be treated as read only by every caller.
 */
export function planDerived<T>(
  key: symbol,
  sql: string,
  read: () => Promise<T>,
): Promise<T> {
  const entry = entryOf(sql);
  if (!entry) return read();
  let kept = entry.derived.get(key) as Promise<T> | undefined;
  if (!kept) {
    kept = keep(sql, entry, read);
    entry.derived.set(key, kept);
  }
  return kept;
}

/** What is kept now, for tests. */
export function planSyntaxKept(): { plans: number; bytes: number } {
  return { plans: entries.size, bytes: keptBytes };
}

/** Drops every kept plan, for tests. */
export function forgetPlanSyntax(): void {
  entries.clear();
  keptBytes = 0;
}

/**
 * Loads the parser's WebAssembly before the first query needs it: the first
 * parse of a process compiles the module, about 12 ms on Node 24, which the
 * first masked query of a fresh api otherwise waits for.
 */
export async function warmPlanParser(): Promise<void> {
  await parse("select 1");
  await scan("select 1");
}
