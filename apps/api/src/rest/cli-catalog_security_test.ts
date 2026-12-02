import { createHash, randomBytes } from "node:crypto";
import { realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, expect, it } from "vitest";
import { z } from "zod";
import { ids as fixtureIds } from "../../test/catalog-fixture.js";
import {
  startCliStack,
  withAuditBlocked,
  type CliRun,
  type CliIdentity,
  type CliStack,
} from "../../test/cli/cli-stack.js";
import { roleUrl } from "../../test/database.js";

let stack: CliStack;
const pool = new pg.Pool({ connectionString: roleUrl("migrator") });
afterEach(async () => {
  await stack.close();
});
afterAll(() => pool.end());
const answer = z.object({ data: z.record(z.string(), z.unknown()) });
const hits = z.object({
  data: z.object({
    anchors: z.array(
      z.object({
        id: z.string(),
        from_template: z.boolean(),
      }),
    ),
  }),
});
function data(result: CliRun) {
  expect(result.exitCode).toBe(0);
  expect(result.document).toMatchObject({
    ok: true,
    changed: [],
    http_status: 200,
  });
  expect(result.stderr).toBe("");
  return answer.parse(result.document).data;
}
function refusal(result: CliRun, code: string, status?: number, exit = 1) {
  expect(result.exitCode).toBe(exit);
  expect(result.document).toMatchObject({ ok: false, refusals: [{ code }] });
  const document = z
    .object({
      refusals: z.array(
        z.object({
          code: z.string(),
          field: z.string(),
          value: z.unknown(),
          rule: z.string().min(1),
          suggestion: z.string().min(1),
        }),
      ),
    })
    .parse(result.document);
  expect(document.refusals).toHaveLength(1);
  if (status !== undefined)
    expect(result.document).toHaveProperty("http_status", status);
}
function withoutRequestId(result: CliRun) {
  if (result.document === null)
    throw new Error("CLI returned no JSON document");
  const document = { ...result.document };
  delete document.request_id;
  return document;
}
function withoutRequestIdOutput(result: CliRun) {
  return result.stdout.replace(/^  "request_id": .*?,?\n/m, "");
}
function prefix() {
  return stack.sales.replace(/_sales$/, "");
}
function commands() {
  return [
    ["search", stack.metric],
    ["metric", stack.metric],
    ["dataset", stack.sales],
    ["term", stack.term],
  ];
}

async function canonicalHome(identity: CliIdentity): Promise<CliIdentity> {
  return { ...identity, home: await realpath(identity.home) };
}

async function audited(
  argv: readonly string[],
  identity: CliIdentity,
): Promise<CliRun> {
  const before = await stack.auditRows();
  const result = await stack.run(argv, identity);
  const after = await stack.auditRows();
  expect(after).toHaveLength(before.length + 1);
  const resource =
    result.document?.data && typeof result.document.data === "object"
      ? (result.document.data as Record<string, unknown>).id
      : undefined;
  const status = result.document?.http_status;
  const [command = "", inputName = ""] = argv;
  const resourceId =
    command === "search"
      ? "search"
      : typeof resource === "string"
        ? resource
        : status === 409 || (status === 404 && /\s/.test(inputName))
          ? `(invalid name) ${createHash("sha256").update(inputName).digest("hex")}`
          : `${command}:${inputName}`;
  const expected = {
    action: "describe",
    resource_kind: "catalog",
    resource_id: resourceId,
    decision: result.exitCode === 0 ? "allow" : "deny",
    ...((status === 404 || result.stderr.includes("remote.not_found")) && {
      reason: "not_found",
    }),
    ...(status === 409 && { reason: "ambiguous" }),
    ...(status === 429 && { reason: "rate_limited" }),
  };
  expect(after.slice(before.length)).toEqual([
    expect.objectContaining(expected),
  ]);
  return result;
}

async function unaudited(
  argv: readonly string[],
  identity: CliIdentity,
): Promise<CliRun> {
  const before = await stack.auditRows();
  const result = await stack.run(argv, identity);
  expect(await stack.auditRows()).toHaveLength(before.length);
  return result;
}

function restrictedTerm() {
  return fixtureIds(prefix(), `${prefix()}_shop`, {
    sales: stack.sales,
    eu: `${prefix()}_eu`,
    finance: stack.finance,
  }).restrictedTerm;
}

function expectSameTextResult(hidden: CliRun, missing: CliRun) {
  expect(hidden.exitCode).toBe(missing.exitCode);
  expect(hidden.stdout).toBe(missing.stdout);
  expect(hidden.stderr).toBe(missing.stderr);
}

it("search_uses_the_authenticated_api", async () => {
  stack = await startCliStack();
  const identity = await canonicalHome(
    await stack.deviceIdentity("sales_viewer"),
  );
  const result = await audited(["search", stack.node, "--json"], identity);
  data(result);
  expect(result.document).toMatchObject({
    data: {
      mode: "words",
      anchors: [expect.objectContaining({ id: stack.node })],
    },
  });
  expect(result.stdout).not.toContain(stack.finance);
});

it.each(["viewer", "sales_viewer", "admin", "none", "service"] as const)(
  "preserves catalog authorization for %s on every command",
  async (role) => {
    stack = await startCliStack();
    const identity = await canonicalHome(
      role === "service"
        ? await stack.apiKey("viewer")
        : await stack.deviceIdentity(role),
    );
    for (const argv of commands()) {
      const result = await audited([...argv, "--json"], identity);
      if (role === "none" && argv[0] !== "term" && argv[0] !== "search")
        refusal(result, "remote.not_found", 404);
      else {
        const payload = data(result);
        if (role === "none" && argv[0] === "search")
          expect(payload.anchors).toEqual([]);
      }
    }
    const hiddenItems: [string, string][] = [
      ["metric", stack.hiddenMetric],
      ["dataset", stack.finance],
      ["term", restrictedTerm()],
    ];
    for (const [command, hidden] of hiddenItems) {
      const result = await audited([command, hidden, "--json"], identity);
      if (role === "admin") data(result);
      else {
        refusal(result, "remote.not_found", 404);
        const missing = await audited(
          [command, "absent_catalog_item", "--json"],
          identity,
        );
        expect(withoutRequestId(result)).toEqual(withoutRequestId(missing));
      }
    }
    if (role !== "admin") {
      const hidden = await audited(
        ["search", stack.hiddenMetric, "--json"],
        identity,
      );
      const missing = await audited(
        ["search", "absent_catalog_item", "--json"],
        identity,
      );
      expect(withoutRequestId(hidden)).toEqual(withoutRequestId(missing));
    }
    if (role === "sales_viewer") {
      for (const [command, hiddenName] of hiddenItems.slice(0, 2)) {
        const hiddenText = await audited([command, hiddenName], identity);
        const missingText = await audited(
          [command, "absent_catalog_item"],
          identity,
        );
        expectSameTextResult(hiddenText, missingText);
        expect(hiddenText.exitCode).toBe(1);
      }
      const hiddenSearchText = await audited(
        ["search", stack.hiddenMetric],
        identity,
      );
      const missingSearchText = await audited(
        ["search", "absent_catalog_item"],
        identity,
      );
      expectSameTextResult(hiddenSearchText, missingSearchText);
      expect(hiddenSearchText.exitCode).toBe(0);
    }
    const dimension = await audited(
      ["term", stack.dimensionTerm, "--json"],
      identity,
    );
    if (role === "none") {
      refusal(dimension, "remote.not_found", 404);
      const missing = await audited(
        ["term", "absent_catalog_item", "--json"],
        identity,
      );
      expect(withoutRequestId(dimension)).toEqual(withoutRequestId(missing));
    } else expect(data(dimension)).toHaveProperty("kind", "dimension");
  },
  // Each CLI process is awaited; this only bounds a wedged case, not startup speed.
  300_000,
);

it("keeps a restricted dimension term identical to a missing term", async () => {
  stack = await startCliStack();
  const identity = await canonicalHome(
    await stack.deviceIdentity("sales_viewer"),
  );
  const hiddenTerm = restrictedTerm();
  for (const flags of [[], ["--json"]]) {
    const hidden = await audited(["term", hiddenTerm, ...flags], identity);
    const missing = await audited(
      ["term", "absent_catalog_item", ...flags],
      identity,
    );
    if (flags.includes("--json")) {
      refusal(hidden, "remote.not_found", 404);
      refusal(missing, "remote.not_found", 404);
    } else {
      expect(hidden.exitCode).toBe(1);
      expect(missing.exitCode).toBe(1);
    }
    expect(hidden.exitCode).toBe(missing.exitCode);
    expect(hidden.stderr).toBe(missing.stderr);
    if (flags.includes("--json")) {
      expect(withoutRequestIdOutput(hidden)).toBe(
        withoutRequestIdOutput(missing),
      );
      expect(withoutRequestId(hidden)).toEqual(withoutRequestId(missing));
    } else expect(hidden.stdout).toBe(missing.stdout);
  }
});

it("refuses invalid and absent credentials on every command", async () => {
  stack = await startCliStack();
  const identity = await canonicalHome(await stack.apiKey("viewer"));
  const noCredential = await canonicalHome(
    await stack.deviceIdentity("viewer"),
  );
  await rm(join(noCredential.home, ".config/mb/credentials.json"));
  const invalidKey = "mb_sk_" + randomBytes(32).toString("base64url");
  identity.environment["MB_API_KEY"] = invalidKey;
  for (const argv of commands()) {
    const invalid = await unaudited([...argv, "--json"], identity);
    refusal(invalid, "remote.unauthenticated", 401);
    expect(invalid.stdout).not.toContain(invalidKey);
    expect(invalid.stderr).not.toContain(invalidKey);
    refusal(await unaudited([...argv, "--json"], noCredential), "auth.missing");
  }
});

it("passes aliases and encoded names to the API without resolving them locally", async () => {
  stack = await startCliStack();
  const identity = await canonicalHome(await stack.deviceIdentity("viewer"));
  expect(
    data(await audited(["metric", `${prefix()} Turnover`, "--json"], identity)),
  ).toHaveProperty("id", stack.node);
  const ambiguous = await audited(
    ["metric", `${prefix()} revenue`, "--json"],
    identity,
  );
  refusal(ambiguous, "remote.refused", 409);
  expect(ambiguous.document).toHaveProperty("api_error", "ambiguous_name");
  expect(
    data(await audited(["term", `${prefix()} cohort`, "--json"], identity)),
  ).toHaveProperty("id", stack.term);
  for (const command of ["metric", "dataset", "term"]) {
    const encoded = await audited(
      [command, `${prefix()} % & ? # / café`, "--json"],
      identity,
    );
    refusal(encoded, "remote.not_found", 404);
  }
  const query = await audited(
    ["search", `${prefix()} & ? # % café`, "--json"],
    identity,
  );
  expect(data(query)).toHaveProperty("anchors", []);
});

it("preserves omitted, positive and negative template flags and bounded search filters", async () => {
  stack = await startCliStack();
  const identity = await canonicalHome(await stack.deviceIdentity("viewer"));
  const templateId = `template:${prefix()}_shop@1/metric:${prefix()}_lib.revenue`;
  const projectQuery = "revenue";
  for (const flags of [[], ["--include-templates"]]) {
    const result = await audited(
      ["search", templateId, ...flags, "--json"],
      identity,
    );
    data(result);
    expect(hits.parse(result.document).data.anchors).toEqual([
      expect.objectContaining({ id: templateId, from_template: true }),
    ]);
  }
  expect(
    data(
      await audited(
        ["search", templateId, "--no-include-templates", "--json"],
        identity,
      ),
    ),
  ).toHaveProperty("anchors", [
    expect.objectContaining({ id: templateId, from_template: true }),
  ]);
  const projectHits = data(
    await audited(
      [
        "search",
        projectQuery,
        "--kinds",
        "metric",
        "--no-include-templates",
        "--json",
      ],
      identity,
    ),
  );
  expect(projectHits.anchors).not.toContainEqual(
    expect.objectContaining({ from_template: true }),
  );
  const inclusiveProjectHits = data(
    await audited(
      [
        "search",
        projectQuery,
        "--kinds",
        "metric",
        "--include-templates",
        "--json",
      ],
      identity,
    ),
  );
  expect(inclusiveProjectHits.anchors).toContainEqual(
    expect.objectContaining({ from_template: true }),
  );
  expect(inclusiveProjectHits.anchors).toContainEqual(
    expect.objectContaining({ from_template: false }),
  );
  for (const flags of [[], ["--no-include-templates"]]) {
    const projectOnly = data(
      await audited(
        ["search", projectQuery, "--kinds", "metric", ...flags, "--json"],
        identity,
      ),
    );
    expect(projectOnly.anchors).not.toContainEqual(
      expect.objectContaining({ from_template: true }),
    );
  }
  const limited = await audited(
    [
      "search",
      `${prefix()} revenue`,
      "--kinds",
      "metric,dataset",
      "--limit",
      "1",
      "--url",
      stack.baseUrl,
      "--json",
    ],
    identity,
  );
  expect(data(limited)).toHaveProperty("truncated", true);
  expect(hits.parse(limited.document).data.anchors).toHaveLength(1);
  const text = await audited(
    ["search", `${prefix()} revenue`, "--limit", "1"],
    identity,
  );
  expect(text.exitCode).toBe(0);
  expect(text.stdout).toContain("Truncated");
  expect(text.stdout).toContain("mode=words");
  for (const argv of [
    ["search", ""],
    ["search", "sales", "--limit", "0"],
    ["search", "sales", "--limit", "51"],
    ["search", "sales", "--kinds", "bogus"],
  ])
    refusal(
      await unaudited([...argv, "--json"], identity),
      "usage",
      undefined,
      2,
    );
});

it("normalizes actual API rate-limit and availability refusals", async () => {
  stack = await startCliStack();
  const identity = await canonicalHome(await stack.apiKey("viewer"));
  await pool.query(
    `insert into query_rate (principal_kind, principal_id, window_start, count)
    values ('service_account', $1, to_timestamp(floor(extract(epoch from now()) / 86400) * 86400), 1000)`,
    [identity.account],
  );
  refusal(
    await audited(["search", stack.metric, "--json"], identity),
    "remote.rate_limited",
    429,
  );
  await withAuditBlocked(stack, async () => {
    for (const argv of commands())
      refusal(
        await stack.run([...argv, "--json"], identity),
        "remote.unavailable",
        503,
      );
  });
});
