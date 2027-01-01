import { dequote, planLexemes, planTree } from "./plan-syntax.js";
import type { RowJoin, RowRule } from "../services/row-scope.js";
import { ServiceError } from "../services/service-error.js";

const refused = () =>
  new ServiceError(
    403,
    "forbidden",
    "The semantic query could not prove every row restriction.",
    undefined,
    {
      // Tells this refusal from any other `forbidden`.
      field: "row_rules",
      rule: "While a row rule applies to you on a dataset, a query answers only where its SQL proves the rule on every row it reads, which holds over many-to-one joins.",
      suggestion:
        "Group and filter by fields that each row has one value of, such as a field of the metric's own model.",
    },
  );
export type Obj = Record<string, unknown>;
export const object = (value: unknown): Obj => {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw refused();
  return value as Obj;
};
export const list = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw refused();
  return value;
};
export const word = (value: unknown): string => {
  if (typeof value !== "string") throw refused();
  return value;
};
export const strings = (names: unknown) =>
  list(names).map((n) => word(object(object(n).String).sval));
const only = (o: Obj, keys: string[]) => {
  if (Object.keys(o).some((key) => key !== "location" && !keys.includes(key)))
    throw refused();
};
const oneOp = (o: Obj): string => {
  const operators = strings(o.name);
  if (operators.length !== 1) throw refused();
  return word(operators[0]);
};
const column = (node: unknown): [string, string] => {
  const names = strings(object(object(node).ColumnRef).fields);
  if (names.length !== 2) throw refused();
  return [word(names[0]), word(names[1])];
};
const constants = (node: unknown): string[] => {
  const v = object(node);
  if (v.List)
    return list(object(v.List).items).flatMap((entry) => constants(entry));
  const atom = object(v.A_Const);
  if (atom.sval) return [word(object(atom.sval).sval ?? "")];
  if (atom.ival) {
    const value = object(atom.ival).ival ?? 0;
    if (typeof value === "number" && Number.isSafeInteger(value))
      return [String(value)];
  }
  if (atom.boolval) {
    const value = object(atom.boolval).boolval ?? false;
    if (typeof value === "boolean") return [String(value)];
  }
  throw refused();
};
const functions = new Set([
  "sum",
  "count",
  "min",
  "max",
  "avg",
  "round",
  "abs",
  "floor",
  "ceil",
  "lower",
  "upper",
  "length",
  "date_trunc",
  "mod",
  "nullif",
  "greatest",
  "least",
]);
const operators = new Set([
  "=",
  "<>",
  "<",
  ">",
  "<=",
  ">=",
  "+",
  "-",
  "/",
  "*",
  "%",
]);
const castTypes = new Set([
  "text",
  "varchar",
  "numeric",
  "int2",
  "int4",
  "int8",
  "float4",
  "float8",
  "date",
  "timestamp",
  "timestamptz",
  "bool",
  "interval",
]);

/** EXTRACT(DOW FROM day), which anfra's week grain reads: a number of its one argument. */
function isDayOfWeek(call: Obj, name: string[]): boolean {
  if (
    name.join(".") !== "pg_catalog.extract" ||
    call.funcformat !== "COERCE_SQL_SYNTAX"
  )
    return false;
  const args = list(call.args);
  return args.length === 2 && constants(args[0]).join() === "dow";
}

function projectedSelect(select: Obj): Obj {
  if (!select.withClause) return select;
  only(select, ["withClause", "targetList", "fromClause", "limitOption", "op"]);
  if (
    select.op !== "SETOP_NONE" ||
    select.limitOption !== "LIMIT_OPTION_DEFAULT"
  )
    throw refused();
  const withClause = object(select.withClause);
  only(withClause, ["ctes"]);
  const ctes = list(withClause.ctes),
    from = list(select.fromClause);
  if (ctes.length !== 1 || from.length !== 1) throw refused();
  const cte = object(object(ctes[0]).CommonTableExpr);
  only(cte, ["ctename", "ctematerialized", "ctequery"]);
  if (cte.ctematerialized !== "CTEMaterializeDefault") throw refused();
  const relation = object(object(from[0]).RangeVar);
  only(relation, ["relname", "inh", "relpersistence"]);
  if (relation.relname !== word(cte.ctename)) throw refused();
  const inner = object(object(cte.ctequery).SelectStmt);
  const outputs = new Set(
    list(inner.targetList).map((e) => word(object(object(e).ResTarget).name)),
  );
  for (const item of list(select.targetList)) {
    const target = object(object(item).ResTarget);
    only(target, ["name", "val"]);
    if (object(target.val).A_Const) continue;
    const [alias, field] = column(target.val);
    if (alias !== cte.ctename || !outputs.has(field)) throw refused();
  }
  return inner;
}

/** A plan neither checker can read, with what would make it readable. */
export class PlanShape extends Error {
  constructor(readonly suggestion: string) {
    super(suggestion);
  }
}

/**
 * The checks verifyRowPlan and verifyMaskedPlan share before they read a
 * plan: its size, one statement, no comment, no Unicode escape and every name
 * at most 63 bytes, since PostgreSQL truncates longer names and would read
 * another column than the warehouse does. `strict` adds the row checker's
 * narrower spelling of names and string literals, which both warehouse
 * dialects read alike.
 */
export async function prePass(sql: string, strict: boolean) {
  if (Buffer.byteLength(sql) > 120_000 || sql.includes("\u0000"))
    throw new PlanShape("Select fewer fields.");
  // One scan per plan text, shared with planNames (plan-syntax.ts).
  const lexemes = await planLexemes(sql);
  const refusal = strict ? lexemes.strict : lexemes.loose;
  if (refusal !== undefined) throw new PlanShape(refusal);
  const tree = await planTree(sql);
  if (tree.stmts?.length !== 1) throw new PlanShape("Send one query.");
  return tree;
}

export async function verifyRowPlan(
  sql: string,
  rules: readonly (RowRule & { values: string[] })[],
  joins: readonly RowJoin[],
): Promise<void> {
  try {
    if (!rules.length) throw refused();
    const tree = await prePass(sql, true);
    const select = projectedSelect(
      object(object(tree.stmts?.[0]?.stmt).SelectStmt),
    );
    only(select, [
      "targetList",
      "distinctClause",
      "fromClause",
      "whereClause",
      "groupClause",
      "havingClause",
      "sortClause",
      "limitCount",
      "limitOffset",
      "limitOption",
      "op",
    ]);
    if (select.op !== "SETOP_NONE" || !select.whereClause) throw refused();
    const aliases = new Map<string, string>();
    const edges = new Map<string, Set<string>>();
    let nodes = 0;
    const bound = (depth: number) => {
      if (++nodes > 8192 || depth > 64) throw refused();
    };
    function relation(raw: unknown, depth: number): string[] {
      bound(depth);
      const item = object(raw);
      if (item.RangeVar) {
        const table = object(item.RangeVar);
        only(table, [
          "schemaname",
          "relname",
          "inh",
          "relpersistence",
          "alias",
        ]);
        const name = word(table.relname);
        const alias = table.alias ? object(table.alias) : undefined;
        if (alias) only(alias, ["aliasname"]);
        const key = alias ? word(alias.aliasname) : name;
        if (aliases.has(key)) throw refused();
        aliases.set(key, word(table.schemaname) + "." + name);
        return [key];
      }
      const join = object(item.JoinExpr);
      only(join, ["jointype", "larg", "rarg", "quals", "rtindex"]);
      if (join.jointype !== "JOIN_INNER" && join.jointype !== "JOIN_LEFT")
        throw refused();
      const left = relation(join.larg, depth + 1),
        right = relation(join.rarg, depth + 1);
      const eq = object(object(join.quals).A_Expr);
      if (eq.kind !== "AEXPR_OP" || oneOp(eq) !== "=") throw refused();
      const a = column(eq.lexpr),
        b = column(eq.rexpr);
      if (!(
        (left.includes(a[0]) && right.includes(b[0])) ||
        (left.includes(b[0]) && right.includes(a[0]))
      ))
        throw refused();
      let matched = false;
      for (const [from, to] of [
        [a, b],
        [b, a],
      ] as const) {
        if (
          !joins.some(
            (j) =>
              j.from_table === aliases.get(from[0]) &&
              j.from_column === from[1] &&
              j.to_table === aliases.get(to[0]) &&
              j.to_column === to[1],
          )
        )
          continue;
        // A null-extended protected side cannot authorize unrelated outer rows.
        if (join.jointype === "JOIN_LEFT" && !left.includes(from[0])) continue;
        const next = edges.get(from[0]) ?? new Set<string>();
        next.add(to[0]);
        edges.set(from[0], next);
        matched = true;
      }
      if (!matched) throw refused();
      return [...left, ...right];
    }
    const from = list(select.fromClause);
    if (from.length !== 1) throw refused();
    relation(from[0], 0);
    function expression(raw: unknown, depth: number): void {
      bound(depth);
      const node = object(raw);
      const children = (value: unknown) => {
        for (const child of list(value)) expression(child, depth + 1);
      };
      if (node.ColumnRef) {
        const [alias] = column(raw);
        if (!aliases.has(alias)) throw refused();
        return;
      }
      if (node.A_Const) return;
      if (node.List) {
        children(object(node.List).items);
        return;
      }
      if (node.BoolExpr) {
        const v = object(node.BoolExpr);
        if (!["AND_EXPR", "OR_EXPR", "NOT_EXPR"].includes(word(v.boolop)))
          throw refused();
        children(v.args);
        return;
      }
      if (node.A_Expr) {
        const v = object(node.A_Expr);
        if (
          !["AEXPR_OP", "AEXPR_IN", "AEXPR_NULLIF"].includes(word(v.kind)) ||
          !operators.has(oneOp(v))
        )
          throw refused();
        if (v.lexpr) expression(v.lexpr, depth + 1);
        expression(v.rexpr, depth + 1);
        return;
      }
      if (node.FuncCall) {
        const v = object(node.FuncCall);
        only(v, ["funcname", "args", "agg_star", "agg_distinct", "funcformat"]);
        const name = strings(v.funcname);
        if (isDayOfWeek(v, name)) {
          expression(list(v.args)[1], depth + 1);
          return;
        }
        if (name.length !== 1 || !functions.has(word(name[0]))) throw refused();
        children(v.args ?? []);
        return;
      }
      if (node.TypeCast) {
        const v = object(node.TypeCast),
          t = object(v.typeName);
        only(t, ["names", "typemod", "typmods"]);
        const names = strings(t.names);
        // INTERVAL '1' day holds its unit here, as a number. No other type may.
        if (t.typmods && names.at(-1) !== "interval") throw refused();
        for (const unit of list(t.typmods ?? [])) constants(unit);
        if (
          names.length > 2 ||
          (names.length === 2 && names[0] !== "pg_catalog") ||
          !castTypes.has(word(names.at(-1)))
        )
          throw refused();
        expression(v.arg, depth + 1);
        return;
      }
      if (node.CoalesceExpr) {
        children(object(node.CoalesceExpr).args);
        return;
      }
      if (node.CaseExpr) {
        const v = object(node.CaseExpr);
        if (v.arg) expression(v.arg, depth + 1);
        children(v.args);
        if (v.defresult) expression(v.defresult, depth + 1);
        return;
      }
      if (node.CaseWhen) {
        const v = object(node.CaseWhen);
        expression(v.expr, depth + 1);
        expression(v.result, depth + 1);
        return;
      }
      if (node.NullTest) {
        expression(object(node.NullTest).arg, depth + 1);
        return;
      }
      throw refused();
    }
    for (const entry of list(select.targetList)) {
      const target = object(object(entry).ResTarget);
      only(target, ["val", "name"]);
      expression(target.val, 0);
    }
    for (const group of list(select.groupClause ?? [])) expression(group, 0);
    if (select.havingClause) expression(select.havingClause, 0);
    if (select.limitCount) expression(select.limitCount, 0);
    if (select.limitOffset) expression(select.limitOffset, 0);
    if (
      list(select.distinctClause ?? []).some(
        (v) => Object.keys(object(v)).length,
      )
    )
      throw refused();
    for (const item of list(select.sortClause ?? [])) {
      const sort = object(object(item).SortBy);
      only(sort, ["node", "sortby_dir", "sortby_nulls"]);
      expression(sort.node, 0);
    }
    expression(select.whereClause, 0);
    function positive(raw: unknown): Obj[] {
      const node = object(raw);
      if (node.BoolExpr && object(node.BoolExpr).boolop === "AND_EXPR")
        return list(object(node.BoolExpr).args).flatMap(positive);
      return node.A_Expr ? [object(node.A_Expr)] : [];
    }
    const predicates = positive(select.whereClause);
    for (const rule of rules) {
      const anchors = new Set<string>();
      for (const comparison of predicates) {
        if (
          !["AEXPR_IN", "AEXPR_OP"].includes(word(comparison.kind)) ||
          oneOp(comparison) !== "=" ||
          !object(comparison.lexpr).ColumnRef
        )
          continue;
        const [alias, name] = column(comparison.lexpr);
        if (
          aliases.get(alias) !== rule.table ||
          name !== rule.column ||
          !comparison.rexpr ||
          !(object(comparison.rexpr).A_Const || object(comparison.rexpr).List)
        )
          continue;
        const values = constants(comparison.rexpr);
        if (values.length && values.every((v) => rule.values.includes(v)))
          anchors.add(alias);
      }
      for (const alias of aliases.keys()) {
        const visited = new Set([alias]);
        for (const source of visited)
          for (const target of edges.get(source) ?? []) visited.add(target);
        if (![...visited].some((source) => anchors.has(source)))
          throw refused();
      }
    }
  } catch {
    throw refused();
  }
}

/** Names compared as the warehouse compares them: without case. */
export const fold = (name: string) => name.toLowerCase();
export { dequote };
