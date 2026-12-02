import { execFileSync } from "node:child_process";
import { Ajv2020 } from "ajv/dist/2020.js";
import { z } from "zod";
import { afterEach, expect, it } from "vitest";
import { Hono } from "hono";
import type { AppEnv } from "../app.js";
import { answer } from "../admin/routes.js";
import { SERVICE_CODES } from "../services/codes.js";
import { notFound, ServiceError } from "../services/query.js";
import {
  opsScalar,
  opsItem,
  opsCheck,
  opsReport,
  opsTopReport,
  opsRequest,
  opsEnqueueBody,
  opsJobBodies,
} from "./components.js";

// One Ajv per schema: schemas that nest another carry its id as well.
const compiled = new Map<z.ZodType, (value: unknown) => unknown>();
// Every report the cases validate also goes to Python, in one process per case.
const reports: { value: unknown; accepted: unknown }[] = [];
const validate = (schema: z.ZodType, value: unknown) => {
  const check =
    compiled.get(schema) ??
    new Ajv2020({ strict: false, validateFormats: false }).compile(
      z.toJSONSchema(schema),
    );
  compiled.set(schema, check);
  const accepted = check(value);
  if (schema === opsReport) reports.push({ value, accepted });
  return accepted;
};
afterEach(() => {
  const checked = reports.splice(0);
  if (checked.length === 0) return;
  const output = execFileSync(
    "uv",
    [
      "run",
      "python",
      "-c",
      `
import json
import sys
from metrics_book_runner.ops.contracts import validate_result
answers = []
for report in json.load(sys.stdin):
    try:
        validate_result(report["items"], report["checks"])
        answers.append(True)
    except ValueError:
        answers.append(False)
print(json.dumps(answers))
`,
    ],
    {
      cwd: new URL("../../../../", import.meta.url),
      input: JSON.stringify(checked.map(({ value }) => value)),
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  expect(
    JSON.parse(output),
    "Python and Ajv must agree on the same reports",
  ).toEqual(checked.map(({ accepted }) => accepted));
});
const item = (value: unknown) => ({
  kind: "budget",
  name: "spend",
  values: { value },
});
const report = (value: unknown) => ({
  as_of: "2026-10-28T12:00:00Z",
  git_sha: "d7d0494",
  items: [item(value)],
  checks: [],
  next_cursor: null,
});

it("rejects a report with a nested non-scalar value", () => {
  expect(validate(opsReport, report({ nested: 1 }))).toBe(false);
  expect(validate(opsReport, report(null))).toBe(true);
  expect(validate(opsReport, report("9007199254740993"))).toBe(true);
  expect(
    validate(opsRequest, {
      request_id: "50f0d235-7495-4000-8000-000000000002",
      run_id: null,
      status: "passed",
      result: report({ nested: 1 }),
    }),
  ).toBe(false);
  for (const [schema, name] of [
    [opsScalar, "OpsScalar"],
    [opsItem, "OpsItem"],
    [opsCheck, "OpsCheck"],
    [opsReport, "OpsReport"],
    [opsRequest, "OpsRequest"],
    [opsEnqueueBody, "OpsEnqueueBody"],
  ] as const)
    expect(schema.meta()?.id).toBe(name);
});

it("bounds report tables and JSON numbers", () => {
  const table = {
    ...report(1),
    items: Array.from({ length: 101 }, () => item(1)),
  };
  expect(validate(opsReport, table)).toBe(false);
  expect(
    validate(opsReport, { ...table, items: table.items.slice(0, 100) }),
  ).toBe(true);
  expect(validate(opsReport, report(9007199254740992))).toBe(false);
  expect(opsReport.safeParse(report(Infinity)).success).toBe(false);
});

it("bounds top separately from worker result tables", () => {
  const table = {
    ...report(1),
    items: Array.from({ length: 200 }, () => item(1)),
  };
  expect(validate(opsTopReport, table)).toBe(true);
  expect(validate(opsReport, table)).toBe(false);
  expect(
    validate(opsTopReport, { ...table, items: [...table.items, item(1)] }),
  ).toBe(false);
});

it("preserves quiet and required evidence semantics", () => {
  const check = {
    code: "query",
    field: "p95",
    value: null,
    rule: "<=800",
    passed: true,
    suggestion: "Run a query.",
    evidence: "no_evidence",
  };
  const checked = (changes: object) => ({
    ...report(null),
    checks: [{ ...check, ...changes }],
  });
  expect(validate(opsReport, checked({}))).toBe(true);
  expect(validate(opsReport, checked({ value: 0 }))).toBe(false);
  expect(validate(opsReport, checked({ evidence: "stale" }))).toBe(false);
  expect(
    validate(opsReport, checked({ evidence: "failed", passed: false })),
  ).toBe(true);
});

it("agrees with Python on closed tables and every evidence state", () => {
  const check = {
    code: "limit",
    field: "value",
    value: null,
    rule: "<=1",
    passed: true,
    suggestion: "Measure it.",
    evidence: "measured",
  };
  const checked = (changes: object) => ({
    ...report(null),
    checks: [{ ...check, ...changes }],
  });
  for (const evidence of [
    "measured",
    "no_evidence",
    "missing",
    "stale",
    "failed",
  ]) {
    for (const passed of [true, false]) {
      for (const value of [null, 1, { nested: 1 }]) {
        const expected = typeof value !== "object" || value === null;
        const semantics =
          evidence === "measured" ||
          (evidence === "no_evidence" ? passed && value === null : !passed);
        expect(validate(opsReport, checked({ evidence, passed, value }))).toBe(
          expected && semantics,
        );
      }
    }
  }
  for (const changes of [
    { evidence: "unknown" },
    { passed: 1 },
    { field: true },
    { sql: "select 1" },
  ])
    expect(validate(opsReport, checked(changes))).toBe(false);
  for (const missing of Object.keys(check))
    expect(
      validate(opsReport, {
        ...report(null),
        checks: [
          Object.fromEntries(
            Object.entries(check).filter(([key]) => key !== missing),
          ),
        ],
      }),
    ).toBe(false);
  for (const missing of ["kind", "name", "values"])
    expect(
      validate(opsReport, {
        ...report(null),
        items: [
          Object.fromEntries(
            Object.entries(item(null)).filter(([key]) => key !== missing),
          ),
        ],
      }),
    ).toBe(false);
  expect(
    validate(opsReport, {
      ...report(null),
      items: [{ ...item(null), sql: "select 1" }],
    }),
  ).toBe(false);
  for (const value of [
    true,
    false,
    0.5,
    Number.MAX_SAFE_INTEGER,
    -Number.MAX_SAFE_INTEGER,
  ])
    expect(validate(opsReport, report(value))).toBe(true);
  expect(validate(opsReport, report(-9007199254740992))).toBe(false);
});

it("closes enqueue bodies and bounds target, scale and backup identifiers", () => {
  const accepts = (body: unknown) => validate(opsEnqueueBody, body);
  for (const body of [
    {},
    { target: "model:model.project.orders" },
    { target: `model:model.project.${"a".repeat(236)}` },
    { target: "query:50f0d235-7495-4000-8000-000000000002" },
    { scale: 0.1 },
    { scale: 10 },
    { backup_id: "latest" },
    { backup_id: "20240229T120000Z-50f0d235-7495-4000-8000-000000000002" },
    { backup_id: "20261028T120000Z-50f0d235-7495-4000-8000-000000000002" },
  ]) {
    expect(accepts(body)).toBe(true);
  }
  for (const body of [
    { sql: "select 1" },
    { target: "model:../orders" },
    { target: "model:model.project.orders", dataset: "sales" },
    { target: `model:model.project.${"a".repeat(237)}` },
    { target: "query:50F0D235-7495-4000-8000-000000000002" },
    { scale: true },
    { scale: 0 },
    { scale: 10.1 },
    { scale: "1" },
    { target: "query:50f0d235-7495-4000-8000-000000000002\n" },
    { target: "model:model.project.orders\r\n" },
    { backup_id: "latest\n" },
    { backup_id: "../backup" },
    { backup_id: "19000229T120000Z-50f0d235-7495-4000-8000-000000000002" },
    { backup_id: "20260230T120000Z-50f0d235-7495-4000-8000-000000000002" },
    { backup_id: "20261028T250000Z-50f0d235-7495-4000-8000-000000000002" },
    { backup_id: "2026-10-28T12:00:00+01:00-x" },
  ]) {
    expect(accepts(body), JSON.stringify(body)).toBe(false);
  }
  expect(opsEnqueueBody.safeParse({ scale: NaN }).success).toBe(false);
  expect(opsEnqueueBody.safeParse({ scale: Infinity }).success).toBe(false);
  expect(opsJobBodies.bench.safeParse({}).success).toBe(false);
  expect(opsJobBodies.ops_disk.safeParse({ scale: 1 }).success).toBe(false);
});

it("translates each ops service refusal with all metadata", async () => {
  const codes = [
    "ops_invalid_input",
    "ops_not_found",
    "ops_pending",
    "ops_no_evidence",
    "ops_budget_exceeded",
    "ops_stale_plan",
    "ops_unsupported",
    "ops_request_failed",
    "ops_busy",
    "ops_write_uncertain",
  ] as const;
  for (const code of codes) {
    expect(SERVICE_CODES).toContain(code);
    if (code === "ops_not_found") {
      expect(
        () =>
          new ServiceError(404, code, "requested resource", undefined, {
            value: 20,
          }),
      ).toThrow(/notFound/u);
    }
    const app = new Hono<AppEnv>();
    app.get("/", (context) =>
      answer(context, () => {
        if (code === "ops_not_found") throw notFound(code);
        throw new ServiceError(409, code, "Refused.", undefined, {
          field: "request",
          value: 20,
          rule: "At most 20.",
          suggestion: "Inspect requests.",
        });
      }),
    );
    const response = await app.request("/");
    if (code === "ops_not_found") {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: code,
        message:
          "No operational resource is available to you. Use an authorized request id.",
        field: "request",
        value: null,
        rule: "Operational evidence must exist and be visible to this caller.",
        suggestion:
          "Use the request id returned by an authorized mb ops command.",
      });
      continue;
    }
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: code,
      message: "Refused.",
      field: "request",
      value: 20,
      rule: "At most 20.",
      suggestion: "Inspect requests.",
    });
  }
});
