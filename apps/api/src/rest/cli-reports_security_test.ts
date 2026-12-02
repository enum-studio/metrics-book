import { randomBytes } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_BRAND } from "../brand/load.js";
import {
  startCliStack,
  type CliIdentity,
  type CliRun,
  type CliStack,
} from "../../test/cli/cli-stack.js";

let stack: CliStack;
afterEach(async () => {
  await stack.close();
});

it("list_and_show_follow_the_report_audience", async () => {
  stack = await startCliStack();
  const viewer = await stack.deviceIdentity("viewer");
  const listed = await audited(["list"], viewer);
  expect(listed.exitCode).toBe(0);
  expect(listed.document).toMatchObject({
    command: "reports list",
    ok: true,
    data: [expect.objectContaining({ path: stack.report, label: "Sales" })],
  });
  const shown = await audited(["show", stack.report], viewer);
  expect(shown.exitCode).toBe(0);
  expect(shown.document).toMatchObject({
    data: { path: stack.report, datasets: [stack.sales], metrics: [] },
  });
  expect(listed.stdout + shown.stdout).not.toContain(stack.finance);
  const sales = await stack.deviceIdentity("sales_viewer");
  const empty = await audited(["list"], sales);
  expect(empty.document).toMatchObject({ ok: true, data: [] });
  const hidden = await audited(["show", stack.report], sales);
  const missing = await audited(["show", "missing.html"], sales);
  expect(hidden.exitCode).toBe(1);
  expect(withoutRequestId(hidden)).toEqual(withoutRequestId(missing));
  expect(hidden.stdout).not.toContain(stack.report);
  expect(empty.stdout).not.toMatch(/Sales|Finance|Synthetic/);
});

function commands() {
  return [["list"], ["show", stack.report], ["definition", stack.report]];
}
async function audited(argv: string[], identity: CliIdentity, json = true) {
  const before = await stack.auditRows();
  const result = await stack.run(
    ["reports", ...argv, ...(json ? ["--json"] : [])],
    identity,
  );
  const rows = await stack.auditRows();
  expect(rows.slice(before.length)).toEqual([
    expect.objectContaining({
      action: "view",
      resource_kind: "report",
      resource_id: argv[0] === "list" ? "reports" : `report:${argv[1] ?? ""}`,
      decision: result.exitCode === 0 ? "allow" : "deny",
      status: result.exitCode === 0 ? "ok" : "report_not_found",
    }),
  ]);
  return result;
}
function refused(result: CliRun, code: string, exit = 1) {
  expect(result.exitCode).toBe(exit);
  const document = z
    .object({
      ok: z.literal(false),
      refusals: z
        .array(
          z.object({
            code: z.string(),
            field: z.string(),
            value: z.unknown(),
            rule: z.string().min(1),
            suggestion: z.string().min(1),
          }),
        )
        .length(1),
    })
    .parse(result.document);
  expect(document.refusals[0]?.code).toBe(code);
  expect(document.refusals[0]).toHaveProperty("value");
}

it.each(["admin", "viewer", "api-key", "none"] as const)(
  "checks and audits every report read for %s",
  async (role) => {
    stack = await startCliStack();
    const identity =
      role === "api-key"
        ? await stack.apiKey("viewer")
        : await stack.deviceIdentity(role);
    for (const argv of commands()) {
      const result = await audited(argv, identity);
      if (role === "none" && argv[0] !== "list")
        refused(result, "remote.not_found");
      else {
        expect(result.exitCode).toBe(0);
        expect(result.document).toMatchObject({
          command: `reports ${argv[0] ?? ""}`,
          ok: true,
          changed: [],
          http_status: 200,
        });
        if (role === "none") expect(result.document?.data).toEqual([]);
        if (argv[0] === "definition")
          expect(result.document?.data).toEqual({
            path: stack.report,
            html: `<h1>${stack.report}</h1>`,
            // The definition carries the number settings since 012117eb.
            brand: {
              locale: DEFAULT_BRAND.locale,
              currency: DEFAULT_BRAND.currency,
            },
          });
      }
      if (role !== "none") {
        const text = await audited(
          [...argv, "--url", stack.baseUrl],
          identity,
          false,
        );
        expect(text.exitCode).toBe(0);
        expect(text.stdout).toContain(stack.report);
        expect(text.stdout).toContain(
          argv[0] === "definition"
            ? "HTML:"
            : "Description: Synthetic CLI report.",
        );
      }
    }
  },
);

it("hides definitions and missing paths equally and encodes reserved characters", async () => {
  stack = await startCliStack();
  const identity = await stack.deviceIdentity("viewer");
  for (const leaf of ["show", "definition"]) {
    const hidden = await audited([leaf, stack.hiddenReport], identity);
    const missing = await audited([leaf, "missing.html"], identity);
    refused(hidden, "remote.not_found");
    expect(withoutRequestId(hidden)).toEqual(withoutRequestId(missing));
    for (const path of ["folder name/100%# café.html", "%2e%2e/file.html"]) {
      const encoded = await audited([leaf, path], identity);
      refused(encoded, "remote.not_found");
    }
    for (const path of [
      "../sales.html",
      "folder/../sales.html",
      "folder\\sales.html",
      "/sales.html",
    ]) {
      const before = await stack.auditRows();
      refused(
        await stack.run(["reports", leaf, path, "--json"], identity),
        "usage",
        2,
      );
      expect(await stack.auditRows()).toEqual(before);
    }
  }
});

it("refuses invalid and absent credentials without disclosing them", async () => {
  stack = await startCliStack();
  const identity = await stack.apiKey("viewer");
  const invalid = "mb_sk_" + randomBytes(32).toString("base64url");
  identity.environment["MB_API_KEY"] = invalid;
  for (const argv of commands()) {
    const before = await stack.auditRows();
    const result = await stack.run(["reports", ...argv, "--json"], identity);
    refused(result, "remote.unauthenticated");
    expect((result.stdout + result.stderr).includes(invalid)).toBe(false);
    refused(await stack.run(["reports", ...argv, "--json"]), "auth.missing");
    expect(await stack.auditRows()).toEqual(before);
  }
});

function withoutRequestId(result: CliRun) {
  const document = { ...result.document };
  delete document.request_id;
  return document;
}

it("report permission never grants a restricted dataset query", async () => {
  stack = await startCliStack({ queries: true });
  const identity = await stack.apiKey("viewer");
  expect((await audited(["show", stack.report], identity)).exitCode).toBe(0);
  expect((await audited(["definition", stack.report], identity)).exitCode).toBe(
    0,
  );
  const key = identity.environment["MB_API_KEY"];
  if (key === undefined) throw new Error("fixture API key is absent");
  const before = await stack.auditRows();
  const response = await fetch(new URL("/api/v1/query", stack.baseUrl), {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      dataset: stack.queryFinance,
      aql: "select 1",
      limit: 1,
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ error: "dataset_not_found" });
  expect((await stack.auditRows()).slice(before.length)).toEqual([
    expect.objectContaining({
      action: "query",
      resource_kind: "dataset",
      resource_id: stack.queryFinance,
      decision: "deny",
      status: "dataset_not_found",
    }),
  ]);
});
