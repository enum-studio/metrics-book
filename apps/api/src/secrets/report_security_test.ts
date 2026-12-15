import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { roleUrl, superuserUrl } from "../../test/database.js";
import { createLogger } from "../log.js";
import { secretReport, startSecretReport } from "./report.js";

const COMMIT = "a".repeat(40);
const NAMES = [
  "DATABASE_URL",
  "MIGRATOR_DATABASE_URL",
  "AUDIT_DATABASE_URL",
  "AUTH_SECRET",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "OIDC_CLIENT_SECRET",
  "OPENAI_API_KEY",
];
const HINTS = ["GOOGLE_CLIENT_SECRET", "OPENAI_API_KEY"];

// Characters no digest, id or base64 text holds five of in a row by chance, so
// a short piece found anywhere is a piece of a value.
const LETTERS = "GHJKQVWXYZghjkqvwxyz23456789";
/** A made-up value that passes every rule for a hint. */
function planted(index: number): string {
  let seed = index * 7919 + 11;
  return (
    Array.from({ length: 36 }, () => {
      seed = (seed * 48271) % 2147483647;
      return LETTERS.charAt(seed % LETTERS.length);
    }).join("") + `Wq${String(index % 10)}Z`
  );
}
const environment = Object.fromEntries(
  NAMES.filter((name) => name !== "OIDC_CLIENT_SECRET").map((name, index) => [
    name,
    planted(index),
  ]),
);

function pieces(value: string): string[] {
  return [
    Buffer.from(value).toString("base64").replace(/=+$/, ""),
    Buffer.from(value).toString("hex"),
    ...Array.from({ length: value.length - 4 }, (_, at) =>
      value.slice(at, at + 5),
    ),
  ];
}
function expectNoValue(text: string): void {
  for (const value of Object.values(environment))
    for (const piece of pieces(value)) expect(text).not.toContain(piece);
}

const root = mkdtempSync(join(tmpdir(), "secret-report-"));
const CATALOG = join(root, "catalog/secrets.json");
const listed = (name: string, containers: string[], held_by = "") => ({
  position: 1,
  name,
  description: "Made up.",
  how_to_get: "",
  required: true,
  rotate_days: 90,
  origin: "core",
  area: "sign_in",
  used_by: containers,
  containers,
  held_by,
  hint_allowed: HINTS.includes(name),
});
mkdirSync(join(root, "catalog"));
writeFileSync(
  CATALOG,
  JSON.stringify({
    secrets: [
      ...NAMES.map((name) => listed(name, ["jobs", "api"])),
      // Neither reaches this process, so the report holds neither.
      listed("SOURCES__SHOP__TOKEN", ["jobs"]),
      listed("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", ["api", "jobs"], "host"),
    ],
  }),
);
const admin = new pg.Pool({ connectionString: superuserUrl() });
const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const lines: string[] = [];
const logger = createLogger("debug", (line) => lines.push(line));
const build = () => secretReport(root, COMMIT, environment);

beforeEach(() => {
  lines.length = 0;
});
afterAll(async () => {
  await Promise.all([admin.end(), pool.end()]);
  rmSync(root, { recursive: true });
});

it("says what is set, and gives four characters only where the manifest allows them", () => {
  const { items, ...report } = build();
  const tail = (name: string) => environment[name]?.slice(-4);
  expect(
    items.map((item) => [
      item.name,
      item.state,
      item.state === "set" ? (item.hint ?? null) : null,
      item.state === "set" && item.change_mark !== undefined,
    ]),
  ).toEqual([
    ["DATABASE_URL", "set", null, true],
    // Gone from this process, which the container starts only when it was set.
    ["MIGRATOR_DATABASE_URL", "set", null, false],
    ["AUDIT_DATABASE_URL", "set", null, true],
    ["AUTH_SECRET", "set", null, true],
    ["GOOGLE_CLIENT_ID", "set", null, true],
    ["GOOGLE_CLIENT_SECRET", "set", tail("GOOGLE_CLIENT_SECRET"), true],
    ["OIDC_CLIENT_SECRET", "missing", null, false],
    ["OPENAI_API_KEY", "set", tail("OPENAI_API_KEY"), true],
  ]);
  expect(report).toEqual({
    commit: COMMIT,
    keyMark: expect.stringMatching(/^[0-9a-f]{4}$/) as unknown,
  });
  expect(
    secretReport(root, COMMIT, { ...environment, OPENAI_API_KEY: "" }).items.at(
      -1,
    ),
  ).toEqual({ name: "OPENAI_API_KEY", state: "missing" });
});

it("stores no piece of a value in any table, and logs none", async () => {
  await admin.query("truncate secret_report, secret_report_item");
  expectNoValue(JSON.stringify(build()));
  const reporter = startSecretReport(pool, logger, build);
  await reporter.stop();
  expect(lines).toEqual([]);
  const { rows: stored } = await pool.query<{ name: string; hint: string }>(
    "select name, hint from secret_report_item where hint is not null order by name",
  );
  expect(stored.map(({ name }) => name)).toEqual(HINTS);
  const { rows: tables } = await admin.query<{ name: string }>(
    "select quote_ident(schemaname) || '.' || quote_ident(tablename) as name from pg_tables where schemaname not in ('pg_catalog', 'information_schema')",
  );
  for (const { name } of tables) {
    const { rows } = await admin.query<{ text: string | null }>(
      `select string_agg(each::text, e'\\n') as text from ${name} each`,
    );
    expectNoValue(rows[0]?.text ?? "");
  }
});

it("logs a failure by its class alone, and tries again in 30 seconds", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const secret = randomUUID();
    let tries = 0;
    let fail = true;
    const flaky = {
      query: (...asked: unknown[]) => {
        tries++;
        return fail
          ? Promise.reject(new TypeError(`${secret} ${JSON.stringify(asked)}`))
          : Promise.resolve();
      },
    } as unknown as pg.Pool;
    const reporter = startSecretReport(flaky, logger, build);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(tries).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(tries).toBe(2);
    expect(lines.map((line): unknown => JSON.parse(line))).toEqual(
      Array.from({ length: 2 }, () => ({
        time: expect.any(String) as unknown,
        level: "warn",
        msg: "secrets.report_unavailable",
        error: "TypeError",
      })),
    );
    fail = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(tries).toBe(3);
    await vi.advanceTimersByTimeAsync(3_599_000);
    expect(tries).toBe(3);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(tries).toBe(4);
    await reporter.stop();
    await vi.advanceTimersByTimeAsync(7_200_000);
    expect(tries).toBe(4);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["missing", undefined],
  ["cut short", '{"secrets": ['],
  [
    "without a field the report needs",
    '{"secrets": [{"name": "AUTH_SECRET"}]}',
  ],
])(
  "sends no report when the catalog is %s, and says only that",
  async (_why, text) => {
    const project = mkdtempSync(join(root, "project-"));
    mkdirSync(join(project, "catalog"));
    if (text !== undefined)
      writeFileSync(join(project, "catalog/secrets.json"), text);
    const query = vi.fn();
    const reporter = startSecretReport({ query }, logger, () =>
      secretReport(project, COMMIT, environment),
    );
    await reporter.stop();
    expect(query).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("secrets.report_unavailable");
    expect(lines[0]).not.toMatch(/project-|AUTH_SECRET|catalog/);
  },
);
