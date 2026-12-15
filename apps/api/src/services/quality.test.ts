import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  allowing,
  person,
  seedCatalog,
  type Fixture,
} from "../../test/catalog-fixture.js";
import { roleUrl } from "../../test/database.js";
import {
  BUILD,
  INSERT_QUALITY_SCORE,
  qualityCheck,
  qualityKey,
  qualityValues,
  type QualityRow,
  seedProjectDays,
  seedQuality,
  seedResourceDays,
  weekOf,
} from "../../test/quality-fixture.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createQualityService, decodeCursor } from "./quality.js";

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const audit = createAuditLog(auditPool, api);
const requests: string[] = [];
const requestId = () => {
  const id = randomUUID();
  requests.push(id);
  return id;
};
let fixture: Fixture;

beforeEach(async () => {
  fixture = await seedCatalog(migrator);
});
afterEach(() => fixture.remove());
afterAll(async () => {
  await migrator.query(
    "delete from audit_event where request_id = any($1::uuid[])",
    [requests],
  );
  await Promise.all([migrator.end(), auditPool.end(), api.end()]);
});

const NO_PAGES = {
  shell: { groups: [], filters: [], exports: [], csv: true },
  pages: [],
};
/** A reader who may describe the sales dataset only. */
const service = () =>
  createQualityService({
    pool: fixture.pool,
    authorizer: allowing(fixture.sales),
    catalog: fixture.datasetCatalog,
    pages: NO_PAGES,
    audit,
  });
const reader = person(["viewer"], "quality-test-");

describe("the tables' checks", () => {
  const good = (): QualityRow => ({
    kind: "metric",
    key: "sales.net_sales",
    label: "Net sales",
    weight: 1,
    score: 50,
    documentation_score: 50,
    checks: [qualityCheck("Definition", 10, 0)],
  });
  const refused = async (values: unknown[], constraint: string) => {
    await fixture.db.query("savepoint bad");
    await expect(
      fixture.db.query(INSERT_QUALITY_SCORE, values),
    ).rejects.toMatchObject({ code: "23514", constraint });
    await fixture.db.query("rollback to savepoint bad");
  };

  /** A check with one required key left out. */
  const without = (key: string) =>
    Object.fromEntries(
      Object.entries(qualityCheck("Definition", 1, 0)).filter(
        ([name]) => name !== key,
      ),
    );

  it("accepts a good row and refuses each bad column by its constraint", async () => {
    await fixture.db.query(INSERT_QUALITY_SCORE, qualityValues(good()));
    // A page's key is its path.
    await fixture.db.query(
      INSERT_QUALITY_SCORE,
      qualityValues({ ...good(), kind: "page", key: "sales/big deals/[id]" }),
    );
    const cases: [Partial<QualityRow>, string][] = [
      [{ kind: "report" as never }, "quality_score_resource_kind_check"],
      [{ key: "" }, "quality_score_resource_key_check"],
      [{ key: "a/b" }, "quality_score_resource_key_check"],
      [{ key: "a b" }, "quality_score_resource_key_check"],
      [{ kind: "page", key: "a/\nb" }, "quality_score_resource_key_check"],
      [{ key: "k".repeat(301) }, "quality_score_resource_key_check"],
      [{ weight: 0 }, "quality_score_weight_check"],
      [{ score: 101 }, "quality_score_score_check"],
      [{ score: -1 }, "quality_score_score_check"],
      [{ documentation_score: 101 }, "quality_score_documentation_score_check"],
      [{ label: "" }, "quality_score_label_check"],
      [{ area: "" }, "quality_score_area_check"],
    ];
    for (const [change, constraint] of cases)
      await refused(
        qualityValues({ ...good(), key: "other", ...change }),
        constraint,
      );
    const badChecks: unknown[] = [
      { ...qualityCheck("Definition", 10, 1.5) },
      { ...qualityCheck("Definition", 10, -0.1) },
      { ...qualityCheck("Definition", 101, 0) },
      { ...qualityCheck("Definition", 10, 0), who: "agent" },
      { ...qualityCheck("Definition", 10, 0), dimension: "style" },
      { ...qualityCheck("Definition", 10, 0), check: "" },
      { ...qualityCheck("Definition", 10, 0), required: "yes" },
      { ...qualityCheck("Definition", 10, 0), file: 3 },
      without("origin"),
      without("earned"),
      "Definition",
      // Bounded so a check cannot carry data.
      { ...qualityCheck("Definition", 10, 0), detail: "d".repeat(501) },
      { ...qualityCheck("Definition", 10, 0), detail: "é".repeat(501) },
      { ...qualityCheck("Definition", 10, 0), file: "f".repeat(301) },
      { ...qualityCheck("Definition", 10, 0), origin: "o".repeat(301) },
    ];
    for (const check of badChecks) {
      const values = qualityValues({ ...good(), key: "other" });
      values[8] = JSON.stringify([check]);
      await refused(values, "quality_score_checks_check");
    }
    for (const dimensions of [
      { name: "documentation", points: 10, max: 55 },
      [{ name: "documentation", points: 60, max: 55 }],
      [{ name: "style", points: 1, max: 5 }],
      [{ name: "documentation", points: 1 }],
    ]) {
      const values = qualityValues({ ...good(), key: "other" });
      values[7] = JSON.stringify(dimensions);
      await refused(values, "quality_score_dimensions_check");
    }
    const longest = qualityValues({ ...good(), key: "longest" });
    longest[8] = JSON.stringify([
      {
        ...qualityCheck("Definition", 10, 0),
        detail: "é\n".repeat(250),
        file: "f".repeat(300),
        origin: "o".repeat(300),
      },
    ]);
    await fixture.db.query(INSERT_QUALITY_SCORE, longest);
    const sha = qualityValues({ ...good(), key: "other" });
    sha[10] = "main";
    await refused(sha, "quality_score_build_sha_check");
  });

  it("refuses a bad day and a bad project day", async () => {
    const insertDay = `insert into quality_score_day (day, resource_kind, resource_key, score, documentation_score, weight)
      values (current_date, $1, $2, $3, 0, $4)`;
    for (const [values, constraint] of [
      [["report", "a", 1, 1], "quality_score_day_resource_kind_check"],
      [["metric", "a/b", 1, 1], "quality_score_day_resource_key_check"],
      [["metric", "a", 101, 1], "quality_score_day_score_check"],
      [["metric", "a", 1, -1], "quality_score_day_weight_check"],
    ] as const) {
      await fixture.db.query("savepoint bad");
      await expect(
        fixture.db.query(insertDay, [...values]),
      ).rejects.toMatchObject({ code: "23514", constraint });
      await fixture.db.query("rollback to savepoint bad");
    }
    const insertProject = `insert into quality_project_day (day, score, documentation_score, type_scores, build_sha)
      values (current_date, $1, 50, $2, $3)`;
    const type = { score: 50, documentation_score: 40, count: 3, poor: 1 };
    await fixture.db.query("savepoint good");
    await fixture.db.query(insertProject, [
      50,
      JSON.stringify({ metric: type }),
      BUILD.a,
    ]);
    await fixture.db.query("rollback to savepoint good");
    for (const [values, constraint] of [
      [[101, {}, BUILD.a], "quality_project_day_score_check"],
      [[50, [], BUILD.a], "quality_project_day_type_scores_check"],
      [
        [50, { report: type }, BUILD.a],
        "quality_project_day_type_scores_check",
      ],
      [
        [50, { metric: { ...type, poor: 4 } }, BUILD.a],
        "quality_project_day_type_scores_check",
      ],
      [
        [50, { metric: { ...type, score: 101 } }, BUILD.a],
        "quality_project_day_type_scores_check",
      ],
      [
        [50, { metric: { ...type, count: 1.5 } }, BUILD.a],
        "quality_project_day_type_scores_check",
      ],
      [
        [50, { metric: { score: 50, count: 1, poor: 0 } }, BUILD.a],
        "quality_project_day_type_scores_check",
      ],
      [[50, {}, "abc"], "quality_project_day_build_sha_check"],
    ] as const) {
      await fixture.db.query("savepoint bad");
      await expect(
        fixture.db.query(insertProject, [
          values[0],
          JSON.stringify(values[1]),
          values[2],
        ]),
      ).rejects.toMatchObject({ code: "23514", constraint });
      await fixture.db.query("rollback to savepoint bad");
    }
  });
});

describe("gaps", () => {
  beforeEach(async () => {
    await seedQuality(fixture, [
      {
        kind: "metric",
        key: qualityKey(fixture.id.netSales),
        label: "Net sales",
        area: "Sales",
        weight: 3,
        score: 40,
        checks: [
          qualityCheck("Owner", 10, 1, { dimension: "ownership", who: "app" }),
          qualityCheck("Tests pass", 15, 0.5, {
            dimension: "tests",
            who: "measured",
          }),
          qualityCheck("Definition", 10, 0, {
            file: "metrics/net_sales.yml",
            detail: "No definition.",
            required: true,
          }),
        ],
      },
      // Invisible to the reader, but its weight counts toward the type's.
      {
        kind: "metric",
        key: qualityKey(fixture.id.margin),
        area: "Finance",
        weight: 1,
        score: 10,
        checks: [qualityCheck("Definition", 40, 0)],
      },
      {
        kind: "model",
        key: qualityKey(fixture.id.martSales),
        weight: 2,
        score: 90,
        checks: [qualityCheck("Grain", 5, 0)],
      },
      {
        kind: "model",
        key: qualityKey(fixture.id.martFinance),
        weight: 1,
        score: 20,
        checks: [qualityCheck("Grain", 45, 0)],
      },
      {
        kind: "source",
        key: qualityKey(fixture.id.table),
        weight: 1,
        score: 100,
        checks: [qualityCheck("Description", 35, 1)],
      },
    ]);
  });

  it("groups missing checks by resource and ranks them by what fixing them adds", async () => {
    const answer = await service().overview(reader, {}, requestId());
    // (10 + 15 * 0.5) * 3 / (3 + 1) * 0.4 / 1.15 = 4.57; 5 * 2 / (2 + 1) * 0.25 / 1.15 = 0.72.
    expect(answer.gaps).toEqual([
      {
        resource: {
          kind: "metric",
          key: qualityKey(fixture.id.netSales),
          label: "Net sales",
          area: "Sales",
        },
        score: 40,
        gain: 4.57,
        checks: [
          {
            dimension: "documentation",
            check: "Definition",
            missing_points: 10,
            who: "git",
            file: "metrics/net_sales.yml",
            detail: "No definition.",
          },
          {
            dimension: "tests",
            check: "Tests pass",
            missing_points: 7.5,
            who: "measured",
            file: null,
            detail: null,
          },
        ],
      },
      {
        resource: {
          kind: "model",
          key: qualityKey(fixture.id.martSales),
          label: qualityKey(fixture.id.martSales),
          area: null,
        },
        score: 90,
        gain: 0.72,
        checks: [
          {
            dimension: "documentation",
            check: "Grain",
            missing_points: 5,
            who: "git",
            file: null,
            detail: null,
          },
        ],
      },
    ]);
    expect(answer.areas).toEqual([
      { area: "Sales", score: 40, count: 1, poor: 1 },
    ]);
    expect(answer.next_cursor).toBeNull();
    expect(answer.computed_at).not.toBeNull();
  });

  it("filters by who fixes it, by type and by area, and counts only what is left", async () => {
    const quality = service();
    const git = await quality.overview(reader, { who: "git" }, requestId());
    expect(git.gaps.map(({ gain, checks }) => [gain, checks.length])).toEqual([
      [2.61, 1],
      [0.72, 1],
    ]);
    const measured = await quality.overview(
      reader,
      { who: "measured" },
      requestId(),
    );
    expect(measured.gaps.map(({ gain }) => gain)).toEqual([1.96]);
    const models = await quality.overview(
      reader,
      { type: "model" },
      requestId(),
    );
    expect(models.gaps.map(({ resource }) => resource.kind)).toEqual(["model"]);
    const sales = await quality.overview(
      reader,
      { area: "Sales" },
      requestId(),
    );
    expect(sales.gaps.map(({ resource }) => resource.area)).toEqual(["Sales"]);
  });

  it("pages through the gaps with next_cursor and ends with null", async () => {
    const quality = service();
    const first = await quality.overview(reader, { limit: 1 }, requestId());
    expect(first.gaps.map(({ gain }) => gain)).toEqual([4.57]);
    expect(first.next_cursor).not.toBeNull();
    const cursor = decodeCursor(first.next_cursor ?? "");
    expect(cursor).not.toBeNull();
    const second = await quality.overview(
      reader,
      { limit: 1, ...(cursor && { cursor }) },
      requestId(),
    );
    expect(second.gaps.map(({ gain }) => gain)).toEqual([0.72]);
    expect(second.next_cursor).toBeNull();
    expect(decodeCursor("not a cursor")).toBeNull();
  });

  it("answers one resource with its rank, gain and band", async () => {
    const answer = await service().resource(
      reader,
      { kind: "metric", key: qualityKey(fixture.id.netSales) },
      requestId(),
    );
    expect(answer).toMatchObject({
      score: 40,
      band: "poor",
      // The finance metric is hidden from this reader, so it is not counted.
      rank: 1,
      of: 1,
      gain: 4.57,
      history: [],
    });
    expect(answer.checks).toHaveLength(3);
    const model = await service().resource(
      reader,
      { kind: "model", key: qualityKey(fixture.id.martSales) },
      requestId(),
    );
    expect(model).toMatchObject({ band: "good", rank: 1, of: 1, gain: 0.72 });
  });
});

describe("pagination", () => {
  it("pages across a gain that is a long repeating fraction without refusing its own cursor", async () => {
    // Three metrics of weight 1: each gain is 10 * 1 / 3 * 0.4 / 1.15, a repeating fraction.
    const metrics = [
      fixture.id.projectRevenue,
      fixture.id.netSales,
      fixture.id.euSales,
    ];
    await seedQuality(
      fixture,
      metrics.map((id) => ({
        kind: "metric" as const,
        key: qualityKey(id),
        weight: 1,
        score: 50,
        checks: [qualityCheck("Definition", 10, 0)],
      })),
    );
    const quality = service();
    const seen: string[] = [];
    let cursor: ReturnType<typeof decodeCursor> = null;
    for (let page = 0; page < metrics.length + 1; page++) {
      const answer = await quality.overview(
        reader,
        { limit: 1, ...(cursor && { cursor }) },
        requestId(),
      );
      expect(answer.gaps.length, `page ${String(page)}`).toBe(1);
      for (const { resource, gain } of answer.gaps) {
        expect(gain).toBe(1.16);
        seen.push(resource.key);
      }
      if (answer.next_cursor === null) break;
      cursor = decodeCursor(answer.next_cursor);
      // The server accepts what it issued: at most 20 decimal places.
      expect(cursor?.gain).toMatch(/^1\.\d{1,20}$/u);
    }
    // The reader sees two of the three, but all three weigh in the total.
    expect(seen).toEqual(
      [fixture.id.projectRevenue, fixture.id.netSales].map(qualityKey).sort(),
    );
  });

  it("pages one gap at a time through equal gains across kinds, in order, with no repeat or gap", async () => {
    // Every gain is 2 / 1.15: 10 * 1 / 2 * 0.4, 8 * 1 / 1 * 0.25 and 10 * 1 / 1 * 0.2.
    const resources: QualityRow[] = [
      {
        kind: "metric",
        key: qualityKey(fixture.id.projectRevenue),
        weight: 1,
        score: 50,
        checks: [qualityCheck("Definition", 10, 0)],
      },
      {
        kind: "metric",
        key: qualityKey(fixture.id.netSales),
        weight: 1,
        score: 50,
        checks: [qualityCheck("Definition", 10, 0)],
      },
      {
        kind: "model",
        key: qualityKey(fixture.id.martSales),
        weight: 1,
        score: 50,
        checks: [qualityCheck("Grain", 8, 0)],
      },
      {
        kind: "dataset",
        key: qualityKey(fixture.id.salesDataset),
        weight: 1,
        score: 50,
        checks: [qualityCheck("Description", 10, 0)],
      },
    ];
    await seedQuality(fixture, resources);
    const quality = service();
    const seen: string[] = [];
    let cursor: ReturnType<typeof decodeCursor> = null;
    for (let page = 0; page < resources.length + 1; page++) {
      const answer = await quality.overview(
        reader,
        { limit: 1, ...(cursor && { cursor }) },
        requestId(),
      );
      expect(answer.gaps.length, `page ${String(page)}`).toBe(1);
      for (const { resource, gain } of answer.gaps) {
        expect(gain).toBe(1.74);
        seen.push(`${resource.kind}:${resource.key}`);
      }
      if (answer.next_cursor === null) break;
      cursor = decodeCursor(answer.next_cursor);
      expect(cursor).not.toBeNull();
    }
    // Equal gains go by kind, then by key, in byte order.
    const expected = resources
      .map(({ kind, key }) => `${kind}:${key}`)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(resources.length);
  });
});

describe("the audit", () => {
  const auditRows = (request: string) =>
    migrator
      .query(
        "select action, resource_kind, resource_id, decision, status, rows from audit_event where request_id = $1",
        [request],
      )
      .then(({ rows }) => rows as Record<string, unknown>[]);

  it("records each read once in audit_event", async () => {
    const key = qualityKey(fixture.id.netSales);
    await seedQuality(fixture, [
      {
        kind: "metric",
        key,
        weight: 1,
        score: 40,
        checks: [qualityCheck("Definition", 10, 0)],
      },
    ]);
    const quality = service();
    const overview = requestId();
    await quality.overview(reader, {}, overview);
    expect(await auditRows(overview)).toEqual([
      {
        action: "view",
        resource_kind: "quality",
        resource_id: "quality",
        decision: "allow",
        status: "ok",
        rows: 1,
      },
    ]);
    const one = requestId();
    await quality.resource(reader, { kind: "metric", key }, one);
    expect(await auditRows(one)).toEqual([
      {
        action: "view",
        resource_kind: "quality",
        resource_id: `quality:metric:${key}`,
        decision: "allow",
        status: "ok",
        rows: 1,
      },
    ]);
    const hidden = requestId();
    await expect(
      quality.resource(
        reader,
        { kind: "metric", key: qualityKey(fixture.id.margin) },
        hidden,
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(await auditRows(hidden)).toEqual([
      expect.objectContaining({ decision: "deny", status: "node_not_found" }),
    ]);
  });

  it("answers 503 and no data when the audit cannot record the read", async () => {
    const key = qualityKey(fixture.id.netSales);
    await seedQuality(fixture, [{ kind: "metric", key, weight: 1, score: 40 }]);
    const broken = createQualityService({
      pool: fixture.pool,
      authorizer: allowing(fixture.sales),
      catalog: fixture.datasetCatalog,
      pages: NO_PAGES,
      audit: {
        ...audit,
        record: () => Promise.reject(new Error("audit down")),
      },
    });
    for (const read of [
      () => broken.overview(reader),
      () => broken.resource(reader, { kind: "metric", key }),
    ])
      await expect(read()).rejects.toMatchObject({
        status: 503,
        code: "unavailable",
      });
  });
});

describe("weekly history", () => {
  it("takes each week's last day and marks a week merged when a build changed and the score moved", async () => {
    const type = (score: number) => ({
      metric: { score, documentation_score: score, count: 1, poor: 0 },
    });
    await seedProjectDays(fixture, [
      // Before the window: what the first week is compared with.
      { week: 14, weekday: 2, score: 30, build: BUILD.a, types: type(30) },
      // A new build and a move from 30: merged.
      { week: 12, weekday: 1, score: 40, build: BUILD.b, types: type(40) },
      // A move with no new build.
      { week: 11, weekday: 1, score: 45, build: BUILD.b, types: type(45) },
      // A new build that moved nothing.
      { week: 10, weekday: 1, score: 45, build: BUILD.c, types: type(45) },
      // A new build inside the week; the week's last day is its point.
      { week: 8, weekday: 1, score: 50, build: BUILD.c, types: type(50) },
      { week: 8, weekday: 3, score: 61, build: BUILD.d, types: type(61) },
      { week: 0, weekday: 0, score: 82, build: BUILD.d, types: type(82) },
    ]);
    // One client runs one query at a time.
    const weeks: string[] = [];
    for (const week of [12, 11, 10, 8, 0])
      weeks.push(await weekOf(fixture, week));
    const answer = await service().overview(reader, {}, requestId());
    const expected = [
      [40, true],
      [45, false],
      [45, false],
      [61, true],
      [82, false],
    ].map(([score, merged], index) => ({
      week: weeks[index],
      score,
      documentation_score: score,
      merged,
    }));
    expect(answer.project).toEqual({
      score: 82,
      documentation_score: 82,
      band: "good",
      history: expected,
    });
    expect(answer.types.metric).toEqual({
      score: 82,
      documentation_score: 82,
      count: 1,
      poor: 0,
      history: expected,
    });
    expect(answer.types.model).toEqual({
      score: null,
      documentation_score: null,
      count: 0,
      poor: 0,
      history: [],
    });

    const key = qualityKey(fixture.id.netSales);
    await seedQuality(fixture, [{ kind: "metric", key, weight: 1, score: 70 }]);
    await seedResourceDays(fixture, "metric", key, [
      { week: 12, weekday: 1, score: 20 },
      { week: 11, weekday: 1, score: 20 },
      { week: 8, weekday: 3, score: 70 },
    ]);
    const resource = await service().resource(
      reader,
      { kind: "metric", key },
      requestId(),
    );
    // No day before the window: the first week has nothing to move from.
    expect(resource.history).toEqual([
      { week: weeks[0], score: 20, documentation_score: 20, merged: false },
      { week: weeks[1], score: 20, documentation_score: 20, merged: false },
      { week: weeks[3], score: 70, documentation_score: 70, merged: true },
    ]);
  });

  it("answers an empty project before the first run", async () => {
    const answer = await service().overview(reader, {}, requestId());
    expect(answer.project).toEqual({
      score: null,
      documentation_score: null,
      band: null,
      history: [],
    });
    expect(answer.gaps).toEqual([]);
    expect(answer.computed_at).toBeNull();
  });
});
