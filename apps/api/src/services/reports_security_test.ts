import { createQueryResultStore } from "./query-results-store.js";
import { warmAnfraFixture } from "../../test/anfra-fixture.js";
import { queryInput } from "../rest/validation.js";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { cerbosUrl, roleUrl, withLockWait } from "../../test/database.js";
import {
  AuthorizerUnavailable,
  createAuthorizer,
  type Authorizer,
  type AccessResource,
} from "../access/authorize.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { loadReportCatalog, type Report } from "../access/report-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import {
  createSemanticEngine,
  createAnfraSender,
  SemanticRefusal,
} from "../semantic/engine.js";
import { deadlinedPool } from "./deadlined-pool.js";
import { createQueryService, ServiceError } from "./query.js";
import { createRateLimiter } from "./rate-limit.js";
import { createReportService, type ReportDeps } from "./reports.js";
import { DEFAULT_UI, type Ui } from "./ui.js";

let fixture: Awaited<ReturnType<typeof warmAnfraFixture>>;
beforeAll(async () => {
  fixture = await warmAnfraFixture();
}, 300_000);
afterAll(() => {
  fixture.close();
});

const repo = resolve("../..");
const example = join(repo, "examples/ecommerce");
const state = join(repo, ".metrics_book/state");
mkdirSync(state, { recursive: true });
const root = mkdtempSync(join(state, "reports-security-"));
const prefix = `reports-${randomUUID()}-`;
const api = deadlinedPool(roleUrl("api_rw"));
const auditPool = deadlinedPool(withLockWait(roleUrl("audit_writer"), 300));
const migrator = deadlinedPool(roleUrl("migrator"));
const authorizer = createAuthorizer(cerbosUrl());
const audit = createAuditLog(auditPool, api);
const policyPrincipals = z
  .object({
    principals: z.record(
      z.string(),
      z.object({
        roles: z.array(z.string()),
        attr: z
          .object({ principal_kind: z.enum(["person", "service_account"]) })
          .optional(),
      }),
    ),
  })
  .parse(
    parse(
      readFileSync(
        join(example, "access/tests/testdata/principals.yaml"),
        "utf8",
      ),
    ),
  ).principals;
const policyTests = z
  .object({
    tests: z.array(
      z.object({
        input: z.object({ actions: z.array(z.string()) }),
        expected: z.array(
          z.object({
            principals: z.array(z.string()).optional(),
            resources: z.array(z.string()).optional(),
            actions: z.record(z.string(), z.string()),
          }),
        ),
      }),
    ),
  })
  .parse(
    parse(
      readFileSync(
        join(example, "access/tests/default_roles_test.yaml"),
        "utf8",
      ),
    ),
  );
const viewerRoles = policyTests.tests
  .find((test) => test.input.actions.includes("view"))
  ?.expected.filter(
    (entry) =>
      entry.resources?.includes("viewer_report") &&
      entry.actions.view === "EFFECT_ALLOW",
  )
  .flatMap((entry) => entry.principals ?? []);
if (viewerRoles === undefined) throw new Error("no report expectations");

beforeAll(() => {
  mkdirSync(join(root, "catalog"));
  // Use the build's readers, so a drift in the baked format fails this suite.
  execFileSync(
    "uv",
    [
      "run",
      "python",
      "-c",
      `
from pathlib import Path
import sys
from metrics_book.report_catalog import report_catalog_json
from metrics_book.dataset_catalog import catalog_json
from metrics_book.project.domains import load_domains
from metrics_book.project.model_domains import model_domains_document
import json
source, target = map(Path, sys.argv[1:])
sys.path.insert(0, "stack/testkit/src")
from shutil import copytree
from testkit.reports import install_reports
copytree(source / "semantic/datasets", target / "semantic/datasets")
install_reports(target)
(target / "catalog/reports.json").write_text(report_catalog_json(target))
(target / "catalog/datasets.json").write_text(catalog_json(source))
# The declared domains as the jobs image bakes them; no model is mapped here.
flags = {name: each.restricted for name, each in load_domains(source).items()}
(target / "catalog/model_domains.json").write_text(
    json.dumps(model_domains_document({}, flags))
)
`,
      example,
      root,
    ],
    { cwd: repo },
  );
});
afterAll(async () => {
  await migrator.query("delete from audit_event where principal_id like $1", [
    `${prefix}%`,
  ]);
  await migrator.query("delete from query_rate where principal_id like $1", [
    `${prefix}%`,
  ]);
  await Promise.all([api.end(), auditPool.end(), migrator.end()]);
  rmSync(root, { recursive: true, force: true });
});
const person = (
  roles: string[],
  kind: Principal["kind"] = "person",
): Principal => ({
  kind,
  id: `${prefix}${randomUUID()}`,
  roles,
  attributes: {},
  via: "cli",
  client_id: "mb-cli",
});
function service(decider: Authorizer = authorizer) {
  return createReportService({
    ui: DEFAULT_UI,
    pool: api,
    reports: loadReportCatalog(root),
    catalog: loadDatasetCatalog(root),
    authorizer: decider,
    audit,
    projectRoot: root,
  });
}

it("carries validated report conditions to anfra and distinguishes their audit hashes", async () => {
  const principal = person(["viewer"]);
  try {
    const queries = createQueryService({
      ui: DEFAULT_UI,
      pool: api,
      results: createQueryResultStore(api),
      catalog: loadDatasetCatalog(root),
      authorizer,
      audit,
      limiter: createRateLimiter(api),
      engine: fixture.engine,
      publicBaseUrl: new URL("https://metrics.example.com"),
    });
    for (const expr of [
      "dim_ecommerce_high_level__dates.calendar_date >= @1900-01-01",
      "dim_ecommerce_high_level__dates.calendar_date < @1900-01-01",
    ]) {
      const input = queryInput.parse({
        dataset: "ecommerce_sales",
        aql: "explore { dimensions { dim_ecommerce_high_level__dates.calendar_date } }",
        input: {
          filters: [],
          conditions: [{ expr }],
          sorts: [],
          dateDrills: [],
        },
      });
      const answer = await queries.queryDataset(principal, input);
      expect(answer.total_rows > 0).toBe(expr.includes(">="));
      expect(answer.link).toBeNull();
    }
    const rows = await migrator.query<{ aql_hash: string }>(
      "select aql_hash from audit_event where principal_id = $1 and status = 'ok' and action = 'query' order by id",
      [principal.id],
    );
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows[0]?.aql_hash).not.toBe(rows.rows[1]?.aql_hash);
    for (const input of [
      { conditions: [{ expr: 42 }] },
      { conditions: [{ expr: "true", sql: "select 1" }] },
      { filters: [{ field: "orders.id", operator: "is", values: [{}] }] },
      { unknown: true },
    ]) {
      const malformed = {
        filters: [],
        conditions: [],
        sorts: [],
        dateDrills: [],
        ...input,
      };
      expect(
        queryInput.safeParse({
          dataset: "ecommerce_sales",
          aql: "explore {}",
          input: malformed,
        }).success,
      ).toBe(false);
      await expect(
        createAnfraSender({
          weekStarts: "monday",
          anfraUrl: fixture.url,
          timeoutMs: 1000,
        })("/core.query", {
          dataset: "ecommerce_sales",
          query: "explore {}",
          lang: "aql",
          page_size: 1,
          input: malformed,
        }),
      ).rejects.toBeInstanceOf(SemanticRefusal);
    }
  } finally {
  }
}, 180_000);

it("returns host metadata only after the report's view decision", async () => {
  const report = [...loadReportCatalog(root).values()][0];
  if (!report) throw new Error("No sample report");
  const viewer = person(["viewer"]);
  const answer = await service().getReport(viewer, report.path);
  // The owner is an address: the reader's own browser session is told it.
  expect(answer.owner).toBeUndefined();
  const browser: Principal = {
    ...viewer,
    via: "browser",
    connection: { kind: "session", id: "report-owner" },
  };
  expect((await service().getReport(browser, report.path)).owner).toBe(
    report.owner,
  );
  expect(answer).toMatchObject({
    audience: report.audience,
    endorsed: report.endorsed,
    og_image: report.og_image,
  });
  expect(answer.folder.path).toBe(
    report.path.split("/").slice(0, -1).join("/"),
  );
  expect(typeof answer.folder.order).toBe("number");
});

it("carries a report's explicit order to its authorized answer", async () => {
  const reports = new Map(loadReportCatalog(root));
  const first = reports.values().next().value;
  if (!first) throw new Error("No sample report");
  reports.set(first.path, { ...first, order: 42 });
  const answer = await createReportService({
    ui: DEFAULT_UI,
    pool: api,
    reports,
    catalog: loadDatasetCatalog(root),
    authorizer,
    audit,
    projectRoot: root,
  }).getReport(person(["viewer"]), first.path);
  expect(answer.order).toBe(42);
});

/** An action on an entity, as the page catalog holds it. */
const catalogAction = (
  name: string,
  entity: string,
  roles: string[],
): CatalogAction => ({
  name,
  label: name,
  entity,
  fields: [{ name: "note", type: "text", max: 200 }],
  target: { records: "product_note" },
  roles,
  confirm: true,
});

/** The sample report, declaring these actions and record types, over the catalog. */
function declaring(actions: CatalogAction[], records: string[]) {
  const reports = new Map(loadReportCatalog(root));
  const first = reports.values().next().value;
  if (!first) throw new Error("No sample report");
  const declarations = {
    actions: actions.map(({ name, label, confirm }) => ({
      name,
      label,
      confirm: confirm === true,
    })),
    records,
    link: "products/[product]",
    links: ["stores/[store]"],
  };
  reports.set(first.path, { ...first, ...declarations });
  return {
    path: first.path,
    declarations,
    deps: {
      ui: DEFAULT_UI,
      pool: api,
      reports,
      catalog: loadDatasetCatalog(root),
      authorizer,
      audit,
      projectRoot: root,
      openPages: (_principal: Principal, paths: readonly string[]) =>
        Promise.resolve(new Set(paths)),
    },
  };
}

it("links a report only to the pages its reader may open", async () => {
  const { deps, path, declarations } = declaring([], []);
  const linksOf = async (openPages?: ReportDeps["openPages"]) => {
    const asked: ReportDeps = { ...deps };
    if (openPages) asked.openPages = openPages;
    else delete asked.openPages;
    const { link, links } = await createReportService(asked).getDefinition(
      person(["viewer"]),
      path,
    );
    return { link, links };
  };
  const only = (page: string) => () => Promise.resolve(new Set([page]));
  expect(await linksOf(only(declarations.link))).toEqual({
    link: declarations.link,
  });
  expect(await linksOf(only("stores/[store]"))).toEqual({
    links: ["stores/[store]"],
  });
  // Asked of nobody, no page is named.
  expect(await linksOf()).toEqual({});
});

it("hands a report's declared actions to a signed-in reader alone", async () => {
  const declared = declaring(
    [catalogAction("add_note", "partners.partner", ["viewer"])],
    ["product_note"],
  );
  const definitions = createReportService(declared.deps);
  const anonymous = await definitions.getDefinition(
    person(["viewer"], "anonymous"),
    declared.path,
  );
  // Nothing to run or read, so the screen has nothing to offer; pages still open.
  expect(anonymous).not.toHaveProperty("actions");
  expect(anonymous).not.toHaveProperty("records");
  expect(anonymous).toMatchObject({
    link: declared.declarations.link,
    links: declared.declarations.links,
  });
  // Without the project's actions to judge them by, none is offered.
  const unjudged = await definitions.getDefinition(
    person(["viewer"]),
    declared.path,
  );
  expect(unjudged).toMatchObject({ actions: [], records: ["product_note"] });
});

it("offers a report's reader only the actions they may run", async () => {
  const actions = [
    catalogAction("add_note", "open.id", ["viewer"]),
    catalogAction("for_sales", "open.id", ["sales_viewer"]),
    catalogAction("partly_closed", "closed.id", ["viewer"]),
    catalogAction("nowhere", "unknown.id", ["viewer"]),
  ];
  const declared = declaring(actions, ["product_note"]);
  // The datasets that hold each action's entity, as the catalog answers them.
  const held: Record<string, string[]> = {
    "dimension:open.id": ["ecommerce_sales"],
    "dimension:closed.id": ["ecommerce_sales", "not_a_dataset"],
  };
  const query = (_sql: string, [entity = ""]: string[]) =>
    Promise.resolve({
      rows: (held[entity] ?? []).map((dataset) => ({ dataset })),
    });
  const definitions = createReportService({
    ...declared.deps,
    actions: {
      // One no report declares is never offered, whoever could run it.
      declared: [...actions, catalogAction("other", "open.id", ["viewer"])],
      db: { query: query as unknown as Pool["query"] },
    },
  });
  const names = async (roles: string[]) =>
    (
      await definitions.getDefinition(person(roles), declared.path)
    ).actions?.map(({ name }) => name);
  expect(await names(["viewer"])).toEqual(["add_note"]);
  expect(await names(["viewer", "sales_viewer"])).toEqual([
    "add_note",
    "for_sales",
  ]);
});

it("links a report to our screen, the project's template or nothing", async () => {
  const first = loadReportCatalog(root).values().next().value;
  if (!first) throw new Error("No sample report");
  const answerWith = async (ui: Ui) =>
    createReportService({
      pool: api,
      reports: loadReportCatalog(root),
      catalog: loadDatasetCatalog(root),
      authorizer,
      audit,
      projectRoot: root,
      ui,
    }).getReport(person(["viewer"]), first.path);
  const target = { kind: "report", key: { path: first.path } };
  expect(await answerWith(DEFAULT_UI)).toMatchObject({
    link: `/reports/${first.path.split("/").map(encodeURIComponent).join("/")}`,
    link_target: target,
  });
  const off = { ...DEFAULT_UI, sections: { off: ["reports" as const] } };
  expect(
    (
      await answerWith({
        ...off,
        links: { report: "https://app.example.com/r/{path}" },
      })
    ).link,
  ).toBe(
    `https://app.example.com/r/${first.path.split("/").map(encodeURIComponent).join("/")}`,
  );
  expect(await answerWith(off)).toMatchObject({
    link: null,
    link_target: target,
  });
});

function reportsWith(count: number): Map<string, Report> {
  const source = loadReportCatalog(root).values().next().value;
  if (source === undefined) throw new Error("no source report");
  return new Map(
    Array.from({ length: count }, (_, index) => {
      const path = `batch/report-${String(index).padStart(3, "0")}.html`;
      const audience =
        index % 3 === 0
          ? ["viewer"]
          : index % 3 === 1
            ? ["finance_viewer"]
            : ["stranger"];
      return [path, { ...source, path, audience }];
    }),
  );
}
async function refusal(call: Promise<unknown>) {
  const error: unknown = await call.then(
    () => null,
    (caught: unknown) => caught,
  );
  if (!(error instanceof ServiceError))
    throw new Error("expected a service refusal", { cause: error });
  return JSON.stringify({
    status: error.status,
    code: error.code,
    message: error.message,
    field: error.field,
    value: error.value,
    rule: error.rule,
    suggestion: error.suggestion,
    retry_after: error.retryAfter,
  });
}
const auditRows = async (principal: Principal) =>
  (
    await api.query<Record<string, unknown>>(
      "select action, resource_kind, decision, reason, status, rows, dataset, metrics, error from audit_event where principal_id = $1 order by id",
      [principal.id],
    )
  ).rows;

it.each(Object.entries(policyPrincipals))(
  "%s sees exactly the eight reports its audience allows",
  async (_name, { roles, attr }) => {
    const principal = person(roles, attr?.principal_kind);
    const reports = service();
    const snapshot = loadReportCatalog(root);
    expect(snapshot.size).toBe(8);
    const allowed = viewerRoles.some((name) =>
      policyPrincipals[name]?.roles.some((role) => roles.includes(role)),
    );
    const listed = await reports.listReports(principal);
    expect(listed.map((report) => report.path)).toEqual(
      allowed ? [...snapshot.keys()] : [],
    );
    const missing = await refusal(reports.getReport(principal, "missing.html"));
    for (const report of snapshot.values()) {
      expect(report.audience).toEqual(["viewer"]);
      if (allowed) {
        expect(await reports.getReport(principal, report.path)).toEqual(
          listed.find((entry) => entry.path === report.path),
        );
        expect(await reports.getDefinition(principal, report.path)).toEqual({
          path: report.path,
          html: readFileSync(join(root, "semantic/apps", report.path), "utf8"),
        });
      } else {
        expect(await refusal(reports.getReport(principal, report.path))).toBe(
          missing,
        );
        expect(
          await refusal(reports.getDefinition(principal, report.path)),
        ).toBe(missing);
      }
    }
    const rows = await auditRows(principal);
    expect(rows).toHaveLength(18);
    expect(
      rows.every(
        (row) => row.action === "view" && row.resource_kind === "report",
      ),
    ).toBe(true);
    expect(rows[0]).toMatchObject({ rows: allowed ? 8 : 0, decision: "allow" });
    if (!allowed)
      expect(rows.slice(2)).toEqual(Array.from({ length: 16 }, () => rows[1]));
  },
);

it("asks report chunks of at most 50 with the snapshot's attributes", async () => {
  const calls: { action: string; resources: AccessResource[] }[] = [];
  const reports = service({
    hasAdminPermission: createAuthorizer(cerbosUrl()).hasAdminPermission,
    authorize: async (principal, action, resources) => {
      if (typeof action !== "string")
        throw new Error("Report requests must ask one action");
      calls.push({ action, resources });
      return authorizer.authorize(principal, action, resources);
    },
  });
  const listed = await reports.listReports(person(["viewer"]));
  expect(listed[0]).toMatchObject({
    link: "/reports/fixtures/ecommerce/acquisition/acquisition.html",
  });
  const viewCalls = calls.filter((call) => call.action === "view");
  expect(viewCalls.every((call) => call.resources.length <= 50)).toBe(true);
  expect(viewCalls.flatMap((call) => call.resources)).toEqual(
    [...loadReportCatalog(root).values()].map((report) => ({
      kind: "report",
      id: `report:${report.path}`,
      attr: {
        audience: report.audience,
        owner: report.owner,
        datasets: report.datasets,
      },
    })),
  );
  expect(viewCalls.map((call) => call.resources.length)).toEqual([8]);
  expect(listed[0]?.answers).toBe(
    listed[0]?.description.match(/^.*?[.!?](?=\s|$)/s)?.[0],
  );
});

it.each([
  [51, ["viewer"]],
  [123, ["finance_viewer"]],
] as const)(
  "%i reports in ordered chunks match individual Cerbos decisions for %j",
  async (count, roles) => {
    const catalog = reportsWith(count);
    const calls: { action: string; resources: AccessResource[] }[] = [];
    const counted: Authorizer = {
      hasAdminPermission: createAuthorizer(cerbosUrl()).hasAdminPermission,
      authorize: async (principal, action, resources) => {
        if (typeof action !== "string")
          throw new Error("Report requests must ask one action");
        calls.push({ action, resources });
        return authorizer.authorize(principal, action, resources);
      },
    };
    const principal = person([...roles]);
    const listed = await createReportService({
      ui: DEFAULT_UI,
      pool: api,
      reports: catalog,
      catalog: loadDatasetCatalog(root),
      authorizer: counted,
      audit,
      projectRoot: root,
    }).listReports(principal);
    const expected: string[] = [];
    for (const report of catalog.values()) {
      const [allowed] = await authorizer.authorize(principal, "view", [
        {
          kind: "report",
          id: `report:${report.path}`,
          attr: {
            audience: [...report.audience],
            owner: report.owner,
            datasets: [...report.datasets],
          },
        },
      ]);
      if (allowed === true) expected.push(report.path);
    }
    expect(listed.map((report) => report.path)).toEqual(expected);
    const chunks = calls
      .filter((call) => call.action === "view")
      .map((call) => call.resources);
    expect(chunks.map((chunk) => chunk.length)).toEqual(
      Array.from({ length: Math.ceil(count / 50) }, (_, index) =>
        Math.min(50, count - index * 50),
      ),
    );
    expect(chunks.flat().map((resource) => resource.id)).toEqual(
      [...catalog.values()].map((report) => `report:${report.path}`),
    );
    expect(await auditRows(principal)).toHaveLength(1);
    expect(await auditRows(principal)).toMatchObject([
      {
        action: "view",
        resource_kind: "report",
        decision: "allow",
        rows: expected.length,
      },
    ]);
  },
);

it("fails the whole list when a later report chunk fails and audits once", async () => {
  const catalog = reportsWith(51);
  let reportChunks = 0;
  const laterChunkFails: Authorizer = {
    hasAdminPermission: createAuthorizer(cerbosUrl()).hasAdminPermission,
    authorize: async (principal, action, resources) => {
      if (action === "view" && ++reportChunks === 2)
        throw new AuthorizerUnavailable();
      return authorizer.authorize(principal, action, resources);
    },
  };
  const principal = person(["viewer"]);
  const failure = await refusal(
    createReportService({
      ui: DEFAULT_UI,
      pool: api,
      reports: catalog,
      catalog: loadDatasetCatalog(root),
      authorizer: laterChunkFails,
      audit,
      projectRoot: root,
    }).listReports(principal),
  );
  expect(JSON.parse(failure)).toMatchObject({
    status: 503,
    code: "unavailable",
  });
  expect(reportChunks).toBe(2);
  expect(await auditRows(principal)).toMatchObject([
    {
      action: "view",
      resource_kind: "report",
      decision: "deny",
      status: "unavailable",
      reason: "unavailable",
    },
  ]);
  expect(await auditRows(principal)).toHaveLength(1);
});

it("refuses traversal and unlisted files with the same bytes and audit shape", async () => {
  const reports = service();
  const principal = person(["admin"]);
  writeFileSync(
    join(root, "semantic/apps/unlisted.html"),
    "not in the catalog",
  );
  const missing = await refusal(reports.getReport(principal, "missing.html"));
  for (const path of [
    "unlisted.html",
    "../catalog/reports.json",
    "templates/../unlisted.html",
    "a\\b.html",
    "a\0.html",
    "/etc/passwd",
    "%2e%2e/unlisted.html",
    "constructor",
    "__proto__",
  ]) {
    expect(await refusal(reports.getReport(principal, path))).toBe(missing);
    expect(await refusal(reports.getDefinition(principal, path))).toBe(missing);
  }
  const rows = await auditRows(principal);
  expect(rows).toHaveLength(19);
  expect(rows).toEqual(Array.from({ length: 19 }, () => rows[0]));
});

it("viewing a report grants no dataset rows and filters references", async () => {
  const datasetFile = join(root, "catalog/datasets.json");
  const original = readFileSync(datasetFile, "utf8");
  const snapshot = loadReportCatalog(root);
  const report = [...snapshot.values()].find(
    (entry) => entry.datasets.length > 0 && entry.metrics.length > 0,
  );
  if (report === undefined) throw new Error("no report with query references");
  const hidden = report.datasets[0];
  if (hidden === undefined) throw new Error("no dataset");
  const domainFile = join(root, "catalog/model_domains.json");
  const originalDomains = readFileSync(domainFile, "utf8");
  const datasets = z
    .object({
      datasets: z.array(
        z
          .object({
            name: z.string(),
            tags: z.array(z.string()),
            template: z.string().nullable(),
            domain: z.string().nullable(),
            restricted: z.boolean(),
          })
          .loose(),
      ),
    })
    .loose()
    .parse(JSON.parse(original));
  // The report's first dataset moves into a domain the project declares
  // restricted, so viewer may no longer read it.
  for (const dataset of datasets.datasets)
    if (dataset.name === hidden)
      Object.assign(dataset, {
        tags: ["domain:payroll"],
        domain: "payroll",
        restricted: true,
      });
  const domains = z
    .object({ domains: z.record(z.string(), z.unknown()) })
    .loose()
    .parse(JSON.parse(originalDomains));
  domains.domains.payroll = { restricted: true };
  writeFileSync(datasetFile, JSON.stringify(datasets));
  writeFileSync(domainFile, JSON.stringify(domains));
  try {
    const principal = person(["viewer"]);
    const reports = service();
    const answer = await reports.getReport(principal, report.path);
    expect(answer.datasets).not.toContain(hidden);
    expect(
      answer.metrics.some((metric) => metric.startsWith(`${hidden}.`)),
    ).toBe(false);
    expect(
      (await reports.listReports(principal)).find(
        (entry) => entry.path === report.path,
      ),
    ).toEqual(answer);
    expect((await reports.getDefinition(principal, report.path)).html).toBe(
      readFileSync(join(root, "semantic/apps", report.path), "utf8"),
    );
    const query = createQueryService({
      ui: DEFAULT_UI,
      pool: api,
      results: createQueryResultStore(api),
      catalog: loadDatasetCatalog(root),
      authorizer,
      audit,
      limiter: createRateLimiter(api),
      publicBaseUrl: new URL("https://metrics.example.com"),
      engine: createSemanticEngine({
        weekStarts: "monday",
        anfraUrl: new URL("http://127.0.0.1:1"),
        timeoutMs: 100,
      }),
    });
    expect(
      JSON.parse(
        await refusal(
          query.queryDataset(principal, { dataset: hidden, aql: "select 1" }),
        ),
      ),
    ).toMatchObject({ status: 404, code: "dataset_not_found" });
    expect((await auditRows(principal)).at(-1)).toMatchObject({
      decision: "deny",
      rows: null,
      status: "dataset_not_found",
    });
  } finally {
    writeFileSync(datasetFile, original);
    writeFileSync(domainFile, originalDomains);
  }
});

it("refuses a known file replaced by a symlink or missing from the image", async () => {
  const reports = service();
  const path = [...loadReportCatalog(root).keys()][0];
  if (path === undefined) throw new Error("no report");
  const file = join(root, "semantic/apps", path);
  const original = readFileSync(file);
  rmSync(file);
  try {
    expect(
      JSON.parse(await refusal(reports.getDefinition(person(["admin"]), path))),
    ).toMatchObject({ status: 503 });
    symlinkSync(join(root, "catalog/reports.json"), file);
    expect(
      JSON.parse(await refusal(reports.getDefinition(person(["admin"]), path))),
    ).toMatchObject({ status: 503 });
  } finally {
    rmSync(file, { force: true });
    writeFileSync(file, original);
  }
});

it("fails closed and audits once when Cerbos is unavailable", async () => {
  const reports = service(createAuthorizer(new URL("http://127.0.0.1:1")));
  const principal = person(["admin"]);
  const path = [...loadReportCatalog(root).keys()][0];
  if (path === undefined) throw new Error("no report");
  for (const call of [
    () => reports.listReports(principal),
    () => reports.getReport(principal, path),
    () => reports.getDefinition(principal, path),
  ])
    expect(JSON.parse(await refusal(call()))).toMatchObject({
      status: 503,
      code: "unavailable",
    });
  expect(await auditRows(principal)).toHaveLength(3);
});

it("answers nothing when its audit write times out", async () => {
  const locker = await migrator.connect();
  try {
    await locker.query("begin");
    await locker.query("lock table audit_event in access exclusive mode");
    const principal = person(["admin"]);
    const reports = service();
    const path = [...loadReportCatalog(root).keys()][0];
    if (path === undefined) throw new Error("no report");
    for (const call of [
      () => reports.listReports(principal),
      () => reports.getReport(principal, path),
      () => reports.getDefinition(principal, path),
    ])
      expect(JSON.parse(await refusal(call()))).toMatchObject({
        status: 503,
        code: "unavailable",
      });
  } finally {
    await locker.query("rollback");
    locker.release();
  }
});

it("keeps the server definition request identity and report resource in its audit", async () => {
  const principal = person(["admin"]);
  const report = [...loadReportCatalog(root).values()][0];
  if (!report) throw new Error("No fixture report");
  const requestId = randomUUID();
  await service().getDefinition(principal, report.path, requestId);
  expect(
    (
      await api.query(
        "select request_id,resource_id,decision,status from audit_event where principal_id=$1 and request_id=$2",
        [principal.id, requestId],
      )
    ).rows,
  ).toEqual([
    {
      request_id: requestId,
      resource_id: `report:${report.path}`,
      decision: "allow",
      status: "ok",
    },
  ]);
});
