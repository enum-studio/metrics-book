import "./wasm-tiering.js";
import { parse, scan } from "libpg-query";
import { beforeEach, expect, it, vi } from "vitest";
import { tagPolicy } from "../services/masking.js";
import {
  type PlanTags,
  planFunctionOffList,
  planNames,
  verifyMaskedPlan,
} from "./masked-plan.js";
import {
  forgetPlanSyntax,
  PLAN_SYNTAX_BUDGET_BYTES,
  PLAN_SYNTAX_BYTES_PER_NODE,
  PLAN_SYNTAX_BYTES_PER_PLAN,
  planSyntaxKept,
  planTree,
} from "./plan-syntax.js";
import { dequote, PlanShape, prePass } from "./row-plan.js";

vi.mock("libpg-query", { spy: true });

beforeEach(() => {
  forgetPlanSyntax();
  vi.mocked(parse).mockClear();
  vi.mocked(scan).mockClear();
});

const PLAN = `select "o"."customer_id" as "c", count("o"."order_id") as "n"
from marts.fct_orders "o" group by 1 order by 1`;

const calls = (read: "parses" | "scans", sql: string) =>
  vi
    .mocked(read === "parses" ? parse : scan)
    .mock.calls.filter(([text]) => text === sql).length;

it("parses and scans a plan once for every checker of every query", async () => {
  for (let query = 0; query < 3; query++) {
    await planNames(PLAN);
    await prePass(PLAN, false);
    await prePass(PLAN, true);
    expect(await planFunctionOffList(PLAN)).toBeUndefined();
  }
  expect(calls("parses", PLAN)).toBe(1);
  expect(calls("scans", PLAN)).toBe(1);
  // Another text is another plan, however small the difference.
  await planNames(`${PLAN} `);
  expect(calls("parses", `${PLAN} `)).toBe(1);
});

it("counts a kept plan by its tree and its own records, not only its text", async () => {
  await planTree(PLAN);
  expect(planSyntaxKept().bytes).toBeGreaterThan(
    Buffer.byteLength(PLAN) +
      PLAN_SYNTAX_BYTES_PER_PLAN +
      10 * PLAN_SYNTAX_BYTES_PER_NODE,
  );
});

it("shares a deep-frozen tree that no checker can change", async () => {
  const tree = await planTree(PLAN);
  expect(await planTree(PLAN)).toBe(tree);
  const names = await planNames(PLAN);
  expect(names.tree).toBe(tree);
  const stack: unknown[] = [tree, names, names.relations, names.references];
  while (stack.length > 0) {
    const next = stack.pop();
    if (next === null || typeof next !== "object" || next instanceof Set)
      continue;
    expect(Object.isFrozen(next)).toBe(true);
    stack.push(...(Object.values(next) as unknown[]));
  }
  expect(() => {
    (tree as { stmts: unknown[] }).stmts.push({});
  }).toThrow(TypeError);
  // planNames' sets are shared by every reader of the plan: none may change them.
  expect(() => (names.columns as Set<string>).add("email")).toThrow(TypeError);
  expect(() => (names.ctes as Set<string>).delete("x")).toThrow(TypeError);
  expect(() => {
    (names.outputs as Set<string>).clear();
  }).toThrow(TypeError);
  expect(names.columns.has("customer_id")).toBe(true);
});

// The refusals prePass gave before it shared a scan, read token by token.
async function ownScan(sql: string, strict: boolean) {
  for (const token of (await scan(sql)).tokens) {
    if (["UIDENT", "USCONST", "C_COMMENT"].includes(token.tokenName))
      return "Use plain field names, without comments.";
    if (token.tokenName === "IDENT") {
      if (Buffer.byteLength(dequote(token.text)) > 63)
        return "Use names of at most 63 bytes.";
      if (
        strict &&
        !/^(?:[A-Za-z_][A-Za-z_0-9]{0,62}|"[A-Za-z0-9_.:> -]{1,63}")$/u.test(
          token.text,
        )
      )
        return "Use plain field names.";
    }
    if (
      strict &&
      token.tokenName === "SCONST" &&
      !/^'(?:[^'\\]|'')*'$/su.test(token.text)
    )
      return "Use plain values.";
  }
  return undefined;
}

const LONG = "x".repeat(64);
it.each([
  ["plain", PLAN],
  ["a comment after a strict-only name", 'select 1 as "uses/slash" /* c */'],
  ["a comment before a strict-only name", 'select 1 /* c */ as "uses/slash"'],
  ["a strict-only value then a long name", `select E'a\\nb', "${LONG}"`],
  ["a long name then a strict-only value", `select "${LONG}", E'a\\nb'`],
  ["a Unicode escape name", 'select U&"d\\0061t" from t'],
  ["a Unicode escape string", "select U&'d\\0061t'"],
  ["a line comment", "select 1 -- note"],
  ["an unquoted long name", `select ${LONG} from t`],
  ["a strict-only name", 'select "a/b" from t'],
])("keeps each checker's first refusal: %s", async (_case, sql) => {
  for (const strict of [false, true]) {
    const expected = await ownScan(sql, strict);
    const given = await prePass(sql, strict).then(
      () => undefined,
      (error: unknown) => {
        if (!(error instanceof PlanShape)) throw error;
        return error.suggestion;
      },
    );
    expect(given).toBe(expected);
  }
  // planNames reads the same tokens as before: which names bindPlan skips.
  const names = await planNames(sql);
  let unbindable: string | undefined;
  try {
    await parse(sql);
    for (const token of (await scan(sql)).tokens) {
      if (/^u&"/i.test(token.text)) unbindable ??= "a Unicode escape name";
      if (
        token.tokenName === "IDENT" &&
        Buffer.byteLength(dequote(token.text)) > 63
      )
        unbindable ??= "a name over 63 bytes";
    }
  } catch {
    expect(names.everything).toBe(true);
    return;
  }
  expect(names.unbindable).toBe(unbindable);
});

it("keeps no failed parse, so each caller gets its own error", async () => {
  const broken = "select from where";
  const first = await planTree(broken).catch((error: unknown) => error);
  const second = await planTree(broken).catch((error: unknown) => error);
  expect(first).toBeInstanceOf(Error);
  expect(second).toBeInstanceOf(Error);
  expect(second).not.toBe(first);
  expect(calls("parses", broken)).toBe(2);
  expect(planSyntaxKept().plans).toBe(0);
  expect((await planNames(broken)).everything).toBe(true);
});

it("holds at most its budget, dropping the plan read longest ago", async () => {
  const filler = (index: number) =>
    `select ${String(index)} as n /* ${"x".repeat(100_000)} */`;
  const count = Math.ceil(PLAN_SYNTAX_BUDGET_BYTES / 100_000) + 3;
  await planTree(PLAN);
  for (let index = 0; index < count; index++) {
    await planTree(filler(index));
    // Read the small plan again: it stays the most recently read.
    await planTree(PLAN);
  }
  const kept = planSyntaxKept();
  expect(kept.bytes).toBeLessThanOrEqual(PLAN_SYNTAX_BUDGET_BYTES);
  expect(calls("parses", PLAN)).toBe(1);
  await planTree(filler(0));
  expect(calls("parses", filler(0))).toBe(2);
  // A tree counted past the budget on its own is read for its caller, never kept.
  const dense = `select ${Array.from({ length: 50_000 }, () => "a").join(",")} from t`;
  expect(Buffer.byteLength(dense)).toBeLessThan(120_000);
  await planTree(dense);
  await planTree(dense);
  expect(calls("parses", dense)).toBe(2);
  expect(planSyntaxKept().bytes).toBeLessThanOrEqual(PLAN_SYNTAX_BUDGET_BYTES);
  // A plan past what any checker reads is parsed for its caller, never kept.
  const wide = `select 1 /* ${"x".repeat(130_000)} */`;
  await planTree(wide);
  await planTree(wide);
  expect(calls("parses", wide)).toBe(2);
});

// The shared tree holds no decision about a reader: a tag decided masked or
// clear, or a policy that changes, is proved afresh on the same plan text.
it("proves each reader's tags and policies afresh on a shared plan", async () => {
  const sql = `select "o"."email" as "e" from marts.orders "o" where "o"."email" = 'a@example.com'`;
  const tags = (masked: boolean, mask = "sha256"): PlanTags => ({
    table: () => new Map([["email", ["pii"]]]),
    byName: new Map([["email", ["pii"]]]),
    masked: masked
      ? new Map([
          ["pii", tagPolicy("pii", null, { mask, aggregates: "count_only" })],
        ])
      : new Map(),
    unmasked: masked ? new Set() : new Set(["pii"]),
  });
  await expect(verifyMaskedPlan(sql, tags(false))).resolves.toBeDefined();
  await expect(verifyMaskedPlan(sql, tags(true))).rejects.toMatchObject({
    code: "masked_field_filter",
  });
  await expect(verifyMaskedPlan(sql, tags(true, "deny"))).rejects.toMatchObject(
    { code: "masked_field_denied" },
  );
  await expect(verifyMaskedPlan(sql, tags(false))).resolves.toBeDefined();
  expect(calls("parses", sql)).toBe(1);
});
