import { expect, it } from "vitest";
import {
  expireApprovingSession,
  oauthIdentity,
  revokeIdentityKey,
  startCliStack,
  withAuditBlocked,
} from "../../test/cli/cli-stack.js";
import { opsReport, opsQueriesReport, opsRunReport } from "./components.js";

const textValue: unknown = expect.any(String);
const measuredValues: unknown = expect.objectContaining({
  wall_ms: 123,
  repo_path: "transform/models/marts/orders.sql",
});

it("every ops read leaf uses real ops authorization", async () => {
  const stack = await startCliStack({ ops: true });
  try {
    const evidence = await stack.seedOpsEvidence();
    const person = await stack.opsIdentity(["ops_reader"], "person");
    const account = await stack.opsIdentity(["ops_reader"], "service_account");
    const viewer = await stack.deviceIdentity("viewer");
    const revoked = await stack.opsIdentity(["ops_reader"], "service_account");
    await revokeIdentityKey(stack, revoked);
    const wrongAudience = (await oauthIdentity(stack, "admin")).identity;
    const leaves = [
      ["top"],
      ["run", evidence.run_id],
      ["queries"],
      ["diff", evidence.git_sha],
      ["doctor"],
      ["check"],
    ];
    for (const leaf of leaves) {
      const name = leaf[0];
      for (const identity of [person, account]) {
        const before = (await stack.auditRows()).length;
        const reply = await stack.run(["ops", ...leaf, "--json"], identity);
        const report = (
          name === "queries"
            ? opsQueriesReport
            : name === "run"
              ? opsRunReport
              : opsReport
        ).parse(reply.document?.data);
        const checks = name === "doctor" || name === "check";
        // A container can forge its secrets report, so a failing one is shown
        // and never refused (apps/api/src/services/ops-secrets.ts).
        const failures = checks
          ? report.checks.filter(
              (check) => !check.passed && check.code !== "secret_report",
            )
          : [];
        expect(reply.exitCode).toBe(failures.length ? 1 : 0);
        expect(reply.document).toEqual({
          command: `ops ${String(name)}`,
          ok: failures.length === 0,
          changed: [],
          checks: checks
            ? report.checks.map((check) => ({
                code: check.code,
                field: check.field,
                value: check.value,
                rule: check.rule,
                passed: check.passed,
                suggestion: check.suggestion,
              }))
            : [],
          refusals: failures.map((check) => ({
            code: "ops.check_failed",
            field: check.field,
            value: check.value,
            rule: check.rule,
            suggestion: check.suggestion,
          })),
          data: report,
          http_status: 200,
          tightened_paths: [],
          request_id: textValue,
        });
        expect(report.git_sha).toBe(evidence.git_sha);
        if (name === "top" || name === "run" || name === "diff")
          expect(report.items).toContainEqual(
            expect.objectContaining({
              kind: "dbt_model",
              name: "orders",
              values: measuredValues,
            }),
          );
        if (name === "top" || name === "queries")
          expect(report.checks).toContainEqual(
            expect.objectContaining({
              evidence: "no_evidence",
              value: null,
              passed: true,
            }),
          );
        if (name === "check") {
          expect(report.items).toContainEqual({
            kind: "budgets",
            name: "configuration",
            values: { message: "No limits configured." },
          });
          expect(report.checks).toContainEqual(
            expect.objectContaining({
              field: "transform_freshness",
              passed: true,
            }),
          );
        }
        if (name === "doctor") {
          expect(report.checks).toContainEqual(
            expect.objectContaining({
              field: "postgres",
              value: true,
              passed: true,
            }),
          );
          expect(
            report.checks
              .filter((check) => check.code === "secret_report")
              .map((check) => [check.field, check.passed]),
          ).toEqual([
            ["secret_manifest", false],
            ["secret_rotation", false],
          ]);
        }
        expect((await stack.auditRows()).slice(before)).toEqual([
          expect.objectContaining({
            resource_kind: "ops",
            decision: "allow",
            status: "decided",
          }),
          expect.objectContaining({
            resource_kind: "ops",
            decision: "allow",
            status: "ok",
          }),
        ]);
        const text = await stack.run(["ops", ...leaf], identity);
        expect(text.exitCode).toBe(reply.exitCode);
        const output = text.stdout + text.stderr;
        expect(output.trim().split("\n").length).toBeLessThanOrEqual(40);
        expect(output).toContain("Ops report");
        if (name === "queries") expect(output).toContain("no_evidence");
      }
      for (const [identity, code, status] of [
        [viewer, "remote.forbidden", 403],
        [revoked, "remote.unauthenticated", 401],
        [wrongAudience, "remote.unauthenticated", 401],
      ] as const) {
        const reply = await stack.run(["ops", ...leaf, "--json"], identity);
        expect(reply.exitCode).toBe(1);
        expect(reply.document).toMatchObject({
          command: `ops ${String(name)}`,
          ok: false,
          http_status: status,
          refusals: [
            {
              code,
              field: textValue,
              rule: textValue,
              suggestion: textValue,
            },
          ],
        });
        expect(reply.document).not.toHaveProperty("data");
        expect(reply.document?.refusals).toEqual([
          expect.objectContaining({ value: status === 403 ? "read" : null }),
        ]);
      }
    }
    for (const sort of ["cpu", "memory"])
      expect(
        (
          await stack.run(
            ["ops", "top", "--since", "1h", "--sort", sort, "--json"],
            account,
          )
        ).exitCode,
      ).toBe(0);
    expect(
      (
        await stack.run(
          ["ops", "queries", "--since", "1h", "--slow", "--json"],
          person,
        )
      ).exitCode,
    ).toBe(0);
    const blocked = await withAuditBlocked(stack, () =>
      stack.run(["ops", "top", "--json"], person),
    );
    expect(blocked.exitCode).toBe(1);
    expect(blocked.document).toMatchObject({
      refusals: [{ code: "remote.unavailable" }],
    });
    expect(blocked.document).not.toHaveProperty("data");
    const conflict = await stack.run(
      ["ops", "top", "--url", "https://other.example.invalid", "--json"],
      account,
    );
    expect(conflict.exitCode).toBe(1);
    expect(conflict.document).toMatchObject({
      refusals: [{ code: "auth.config" }],
    });
    await expireApprovingSession(stack, person);
    for (const leaf of leaves) {
      const expired = await stack.run(["ops", ...leaf, "--json"], person);
      expect(expired.exitCode).toBe(1);
      expect(expired.document).toMatchObject({
        refusals: [{ code: "remote.unauthenticated" }],
      });
    }
  } finally {
    await stack.close();
  }
}, 180000);
