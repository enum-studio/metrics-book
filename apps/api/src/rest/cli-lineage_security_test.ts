import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  startCliStack,
  type CliIdentity,
  type CliRun,
  type CliStack,
} from "../../test/cli/cli-stack.js";
import { lineageAnswer } from "../services/catalog-shapes.js";
import { z } from "zod";

let stack: CliStack;
beforeEach(async () => {
  stack = await startCliStack();
});
afterEach(async () => {
  await stack.close();
});
function graph(result: CliRun) {
  expect(result.exitCode).toBe(0);
  expect(result.document).toMatchObject({ command: "lineage", ok: true });
  return lineageAnswer.parse(result.document?.data);
}
async function principal(identity: CliIdentity): Promise<string> {
  const prefix = stack.sales.replace(/_sales$/, "");
  graph(
    await stack.run(
      [
        "lineage",
        `template:${prefix}_shop@1/metric:${prefix}_lib.revenue`,
        "--json",
      ],
      identity,
    ),
  );
  return z
    .string()
    .min(1)
    .parse((await stack.auditRows()).at(-1)?.principal_id);
}
async function refusedStart(
  node: string,
  identity: CliIdentity,
  principalId: string,
  json = true,
  resourceId = node,
): Promise<CliRun> {
  const before = (await stack.auditRows()).length;
  const result = await stack.run(
    ["lineage", node, ...(json ? ["--json"] : [])],
    identity,
  );
  const rows = await stack.auditRows();
  expect(rows).toHaveLength(before + 1);
  expect(rows.at(-1)).toMatchObject({
    action: "describe",
    resource_kind: "catalog",
    resource_id: resourceId,
    decision: "deny",
    principal_id: principalId,
  });
  return result;
}
it("lineage_cannot_walk_through_hidden_finance_nodes", async () => {
  const identity = await stack.deviceIdentity("sales_viewer");
  const upstream = graph(
    await stack.run(
      ["lineage", stack.node, "--depth", "10", "--json"],
      identity,
    ),
  );
  const raw = upstream.nodes
    .flatMap((node) => (node.kind === "group" ? node.members : [node]))
    .find((node) => node.node_kind === "raw_column");
  if (raw === undefined) throw new Error("fixture has no shared raw column");
  const before = (await stack.auditRows()).length;
  const result = graph(
    await stack.run(
      ["lineage", raw.id, "--direction", "down", "--depth", "10", "--json"],
      identity,
    ),
  );
  expect(result.hidden_count).toBeGreaterThan(0);
  const visible = new Set(result.nodes.map((node) => node.id));
  expect(result.edges.length).toBeGreaterThan(0);
  for (const edge of result.edges) {
    expect(visible.has(edge.child_id)).toBe(true);
    expect(visible.has(edge.parent_id)).toBe(true);
  }
  expect(JSON.stringify(result)).not.toMatch(/finance|_fin_m|_beyond/);
  const rows = await stack.auditRows();
  expect(rows.length - before).toBe(1);
  expect(rows.at(-1)).toMatchObject({
    action: "describe",
    resource_kind: "catalog",
    resource_id: raw.id,
    decision: "allow",
  });
  const text = await stack.run(
    ["lineage", raw.id, "--direction", "down", "--depth", "10"],
    identity,
  );
  expect(text.exitCode).toBe(0);
  expect(text.stdout).not.toMatch(/finance|_fin_m|_beyond/);
});

it.each(["viewer", "admin", "api-key"] as const)(
  "reads lineage with a real %s credential",
  async (role) => {
    const identity =
      role === "api-key"
        ? await stack.apiKey("viewer")
        : await stack.deviceIdentity(role);
    const answer = graph(
      await stack.run(["lineage", stack.node, "--json"], identity),
    );
    expect(answer).toMatchObject({
      node: stack.node,
      direction: "up",
      level: "column",
      depth: 3,
      truncated: false,
    });
    expect(answer.catalog.git_sha.length).toBeGreaterThan(0);
    expect(answer.catalog.synced_at.length).toBeGreaterThan(0);
    expect(answer.edges.length).toBeGreaterThan(0);
    const text = await stack.run(["lineage", stack.node], identity);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain('direction="up" level="column" depth=3');
    expect(text.stdout).toContain(" -> ");
  },
);

it("keeps hidden, missing and relationship starts indistinguishable", async () => {
  const identity = await stack.deviceIdentity("sales_viewer");
  const principalId = await principal(identity);
  const prefix = stack.sales.replace(/_sales$/, "");
  const relationship = `relationship:${stack.sales}/${prefix}_sales_m.customer_key>${prefix}_cust_m.cust_id`;
  const relationshipAuditId = `(invalid name) ${createHash("sha256").update(relationship).digest("hex")}`;
  let refusal: unknown;
  for (const node of [
    `metric:${stack.hiddenMetric}`,
    "node:missing",
    relationship,
  ]) {
    const result = await refusedStart(
      node,
      identity,
      principalId,
      true,
      node === relationship ? relationshipAuditId : node,
    );
    expect(result.exitCode).toBe(1);
    expect(result.document).toMatchObject({
      http_status: 404,
      api_error: "node_not_found",
      refusals: [{ code: "remote.not_found", value: null }],
    });
    expect(result.stdout).not.toContain(node);
    if (refusal === undefined) refusal = result.document?.refusals;
    expect(result.document?.refusals).toEqual(refusal);
  }
  const hiddenText = await refusedStart(
    `metric:${stack.hiddenMetric}`,
    identity,
    principalId,
    false,
  );
  const missingText = await refusedStart(
    "node:missing",
    identity,
    principalId,
    false,
  );
  expect(hiddenText.exitCode).toBe(1);
  expect(missingText.exitCode).toBe(1);
  expect(hiddenText.stderr).toBe(missingText.stderr);
  expect(hiddenText.stderr).toContain("remote.not_found");
  expect(hiddenText.stdout + missingText.stdout).not.toMatch(/finance|_fin_m/);
  const noRole = await stack.deviceIdentity("none");
  const denied = await refusedStart(
    stack.node,
    noRole,
    await principal(noRole),
  );
  expect(denied.exitCode).toBe(1);
  expect(denied.document?.refusals).toEqual(refusal);
  const admin = await stack.deviceIdentity("admin");
  expect(
    graph(
      await stack.run(
        ["lineage", `metric:${stack.hiddenMetric}`, "--json"],
        admin,
      ),
    ).node,
  ).toBe(`metric:${stack.hiddenMetric}`);
  expect(
    (
      await refusedStart(
        relationship,
        admin,
        await principal(admin),
        true,
        relationshipAuditId,
      )
    ).document?.refusals,
  ).toEqual(refusal);
});

it("refuses absent and invalid credentials without leaking their bytes", async () => {
  const absent = await stack.run(["lineage", stack.node, "--json"]);
  expect(absent.exitCode).toBe(1);
  expect(absent.document).toMatchObject({
    refusals: [{ code: "auth.missing" }],
  });
  const identity = await stack.deviceIdentity("viewer");
  const invalid = "mb_sk_" + randomBytes(32).toString("base64url");
  identity.environment = { MB_API_KEY: invalid };
  const refused = await stack.run(["lineage", stack.node, "--json"], identity);
  expect(refused.exitCode).toBe(1);
  expect(refused.document).toMatchObject({
    http_status: 401,
    refusals: [{ code: "remote.unauthenticated" }],
  });
  expect((refused.stdout + refused.stderr).includes(invalid)).toBe(false);
});

it("sends every traversal option and preserves collapsed groups", async () => {
  const identity = await stack.deviceIdentity("admin");
  for (const direction of ["up", "down", "both"])
    for (const level of ["table", "column"])
      for (const depth of [1, 10]) {
        const answer = graph(
          await stack.run(
            [
              "lineage",
              stack.node,
              "--direction",
              direction,
              "--level",
              level,
              "--depth",
              String(depth),
              "--url",
              stack.baseUrl,
              "--json",
            ],
            identity,
          ),
        );
        expect(answer).toMatchObject({ direction, level, depth });
        expect(answer.edges.every((edge) => edge.level === level)).toBe(true);
        if (direction === "up" && level === "column" && depth === 10) {
          expect(
            answer.nodes.some(
              (node) => node.kind === "group" && node.members.length > 1,
            ),
          ).toBe(true);
          expect(answer.edges.some((edge) => edge.edge_type === "uses")).toBe(
            true,
          );
        }
      }
});

it("encodes template slashes and opaque Unicode and space ids in the operation path", async () => {
  const identity = await stack.deviceIdentity("none");
  const prefix = stack.sales.replace(/_sales$/, "");
  const template = `template:${prefix}_shop@1/metric:${prefix}_lib.revenue`;
  expect(
    graph(await stack.run(["lineage", template, "--json"], identity)),
  ).toMatchObject({
    node: template,
    nodes: [{ id: template, from_template: true }],
  });
  const node = "term:æ ø/東京?direction=down#fragment";
  const principalId = z
    .string()
    .parse((await stack.auditRows()).at(-1)?.principal_id);
  const resourceId = `(invalid name) ${createHash("sha256").update(node).digest("hex")}`;
  const result = await refusedStart(
    node,
    identity,
    principalId,
    true,
    resourceId,
  );
  expect(result.exitCode).toBe(1);
  expect(result.document).toMatchObject({
    http_status: 404,
    api_error: "node_not_found",
  });
  expect((await stack.auditRows()).at(-1)?.resource_id).toBe(
    `(invalid name) ${createHash("sha256").update(node).digest("hex")}`,
  );
});

it("refuses depth outside 1..10 as misuse before authentication or HTTP", async () => {
  for (const depth of [0, 11]) {
    const result = await stack.run([
      "lineage",
      stack.node,
      "--depth",
      String(depth),
      "--json",
    ]);
    expect(result.exitCode).toBe(2);
    const refusals = z
      .object({
        refusals: z.array(
          z.object({
            code: z.string(),
            field: z.string(),
            suggestion: z.string(),
            rule: z.string(),
          }),
        ),
      })
      .parse(result.document).refusals;
    const refusal = refusals[0];
    if (refusal === undefined) throw new Error("CLI did not return a refusal");
    expect(refusal).toMatchObject({ code: "usage", field: "--depth" });
    expect(refusal.suggestion).toContain("--help");
    expect(refusal.rule).toContain("1<=x<=10");
  }
  expect(await stack.auditRows()).toEqual([]);
});
