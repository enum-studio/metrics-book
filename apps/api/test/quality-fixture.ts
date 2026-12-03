import type { Fixture } from "./catalog-fixture.js";
import type { QualityKind } from "../src/services/quality.js";

/*
 * Quality rows as the runner's quality job writes them, for the catalog
 * fixture's nodes. They go through the fixture's session, so they stay in its
 * transaction and remove() rolls them back with the catalog seed.
 */

export const BUILD = {
  a: "a".repeat(40),
  b: "b".repeat(40),
  c: "c".repeat(40),
  d: "d".repeat(40),
};

export type QualityCheck = {
  dimension: "documentation" | "ownership" | "tests" | "freshness";
  check: string;
  points: number;
  earned: number;
  who: "git" | "app" | "measured";
  file: string | null;
  detail: string | null;
  required: boolean;
  origin: string | null;
};

export const qualityCheck = (
  check: string,
  points: number,
  earned: number,
  rest: Partial<QualityCheck> = {},
): QualityCheck => ({
  dimension: "documentation",
  check,
  points,
  earned,
  who: "git",
  file: null,
  detail: null,
  required: false,
  origin: null,
  ...rest,
});

export type QualityRow = {
  kind: QualityKind;
  key: string;
  label?: string;
  area?: string | null;
  weight: number;
  score: number;
  documentation_score?: number;
  checks?: QualityCheck[];
};

/** The quality key of a catalog fixture node: its id without the kind prefix. */
export const qualityKey = (nodeId: string) =>
  nodeId.slice(nodeId.indexOf(":") + 1);

export const INSERT_QUALITY_SCORE = `insert into quality_score
  (resource_kind, resource_key, label, area, weight, score, documentation_score, dimensions, checks, template_file, build_sha)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`;

export function qualityValues(row: QualityRow): unknown[] {
  return [
    row.kind,
    row.key,
    row.label ?? row.key,
    row.area ?? null,
    row.weight,
    row.score,
    row.documentation_score ?? row.score,
    JSON.stringify([{ name: "documentation", points: 10, max: 55 }]),
    JSON.stringify(row.checks ?? []),
    null,
    BUILD.a,
  ];
}

export async function seedQuality(
  fixture: Fixture,
  rows: readonly QualityRow[],
): Promise<void> {
  for (const row of rows)
    await fixture.db.query(INSERT_QUALITY_SCORE, qualityValues(row));
}

/** A day as weeks before the current week and the weekday in it (0 is Monday). */
export type QualityDay = { week: number; weekday: number };
// Each statement below writes the day out: $1 weeks back, then $2 days on.

export async function seedProjectDays(
  fixture: Fixture,
  days: readonly (QualityDay & {
    score: number;
    build: string;
    types?: Record<string, unknown>;
  })[],
): Promise<void> {
  for (const day of days)
    await fixture.db.query(
      `insert into quality_project_day (day, score, documentation_score, type_scores, build_sha)
       values ((date_trunc('week', current_date) - make_interval(weeks => $1::int) + make_interval(days => $2::int))::date, $3, $4, $5, $6)`,
      [
        day.week,
        day.weekday,
        day.score,
        day.score,
        JSON.stringify(day.types ?? {}),
        day.build,
      ],
    );
}

export async function seedResourceDays(
  fixture: Fixture,
  kind: QualityKind,
  key: string,
  days: readonly (QualityDay & { score: number })[],
): Promise<void> {
  for (const day of days)
    await fixture.db.query(
      `insert into quality_score_day (day, resource_kind, resource_key, score, documentation_score, weight)
       values ((date_trunc('week', current_date) - make_interval(weeks => $1::int) + make_interval(days => $2::int))::date, $3, $4, $5, $5, 1)`,
      [day.week, day.weekday, kind, key, day.score],
    );
}

/** The Monday of the week that many weeks before this one, as the API names it. */
export async function weekOf(fixture: Fixture, week: number): Promise<string> {
  const { rows } = await fixture.db.query<{ week: string }>(
    `select (date_trunc('week', current_date) - make_interval(weeks => $1::int) + make_interval(days => $2::int))::date::text as week`,
    [week, 0],
  );
  return (rows[0] as { week: string }).week;
}
