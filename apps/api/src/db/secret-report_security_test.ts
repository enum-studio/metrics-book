import { spawnSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeEach, expect, it } from "vitest";
import {
  postgresContainerId,
  roleUrl,
  superuserUrl,
} from "../../test/database.js";

// secret_report_write and the two tables behind it (migration 0138): S4 and S7
// of docs/specs/2026-12-15-secrets-screen.md. Every hint and mark is made up.
const admin = new pg.Pool({ connectionString: superuserUrl() });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const auditor = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
// backup_reader may log in to metrics_book alone, so it is taken on inside the
// worker's own database.
const reader = new pg.Pool({
  connectionString: superuserUrl(),
  options: "-c role=backup_reader",
});
const COMMIT = "a".repeat(40);
const WRITE = "select public.secret_report_write($1, $2, $3::jsonb)";
const REFUSED = {
  code: "23514",
  message:
    "secret_report.refused: the report is not in the form this table keeps",
  detail: undefined,
};

type Item = Record<string, unknown>;
const set = (
  name: string,
  change_mark: string,
  hint: string | null = null,
) => ({
  name,
  state: "set",
  hint,
  change_mark,
});
const missing = (name: string) => ({ name, state: "missing" });
const write = (
  pool: pg.Pool,
  items: Item[],
  key = "0001",
  commit: string = COMMIT,
) => pool.query(WRITE, [commit, key, JSON.stringify(items)]);

/** Moves the stored report back, so the next one is not too soon. */
const age = (by: string) =>
  admin.query(
    `with r as (update secret_report set reported_at = reported_at - $1::interval)
     update secret_report_item set since = since - $1::interval,
       maybe_since = maybe_since - $1::interval`,
    [by],
  );
type Stored = {
  name: string;
  state: string;
  hint: string | null;
  mark: string | null;
  /** Whole days since each date, so a test reads which report set it. */
  since: number | null;
  exact: boolean;
  maybe: number | null;
};
async function stored(container = "jobs"): Promise<Record<string, Stored>> {
  const { rows } = await admin.query<Stored>(
    `select name, state, hint, change_mark as mark, since_exact as exact,
       (extract(epoch from clock_timestamp() - since) / 86400)::int as since,
       (extract(epoch from clock_timestamp() - maybe_since) / 86400)::int as maybe
     from secret_report_item where container = $1`,
    [container],
  );
  return Object.fromEntries(rows.map((row) => [row.name, row]));
}

beforeEach(() => admin.query("truncate secret_report, secret_report_item"));
afterAll(() =>
  Promise.all(
    [admin, api, jobs, auditor, migrator, reader].map((pool) => pool.end()),
  ),
);

it("takes the container from the login and leaves the other's report alone", async () => {
  await write(api, [set("AUTH_SECRET", "0001")]);
  await write(jobs, [set("DATABASE_URL", "0002")], "0002");
  expect(Object.keys(await stored("api"))).toEqual(["AUTH_SECRET"]);
  expect(Object.keys(await stored("jobs"))).toEqual(["DATABASE_URL"]);
  // Another role inside the same login changes nothing: the login decides.
  await age("1 day");
  await write(jobs, [], "0002");
  expect(Object.keys(await stored("api"))).toEqual(["AUTH_SECRET"]);
  expect(await stored("jobs")).toEqual({});
});

it("refuses every other role, and every way round the function", async () => {
  await write(jobs, [set("SOURCES__SHOP__TOKEN", "1111", "k3P9")]);
  for (const pool of [auditor, reader, migrator, admin])
    await expect(write(pool, [])).rejects.toMatchObject({ code: "42501" });
  const denied: [pg.Pool, string][] = [
    ...[api, jobs].flatMap((pool): [pg.Pool, string][] => [
      [
        pool,
        `insert into secret_report values ('api', '${COMMIT}', '0001', now())`,
      ],
      [
        pool,
        "insert into secret_report_item values ('jobs', 'A', 'set', null, '0001', now(), true, null)",
      ],
      [pool, "update secret_report_item set hint = 'aaaa'"],
      [pool, "delete from secret_report_item"],
      [pool, "truncate secret_report_item"],
    ]),
    [jobs, "select name from secret_report_item"],
    [jobs, "select container from secret_report"],
    [api, "select change_mark from secret_report_item"],
    [api, "select * from secret_report_item"],
    [api, "select key_mark from secret_report"],
    [api, "select 1 from secret_report_item where change_mark = '1111'"],
    [auditor, "select name from secret_report_item"],
    [reader, "select name from secret_report_item"],
    [reader, "select change_mark from secret_report_item"],
    [reader, "select key_mark from secret_report"],
  ];
  for (const [pool, sql] of denied)
    await expect(pool.query(sql), sql).rejects.toMatchObject({ code: "42501" });
  expect(
    (
      await api.query(
        "select container, name, state, hint, since_exact, maybe_since from secret_report_item where since is not null",
      )
    ).rows,
  ).toEqual([
    {
      container: "jobs",
      name: "SOURCES__SHOP__TOKEN",
      state: "set",
      hint: "k3P9",
      since_exact: false,
      maybe_since: null,
    },
  ]);
  expect(
    (await api.query("select container, commit from secret_report")).rows,
  ).toEqual([{ container: "jobs", commit: COMMIT }]);
});

it("pins every runtime privilege on the tables and the function", async () => {
  const { rows } = await admin.query(
    `select role, object, privilege from unnest(array(select rolname::text from pg_roles
         where rolname <> 'migrator' and not rolsuper and not starts_with(rolname, 'pg_'))) role
       cross join unnest(array['secret_report', 'secret_report_item']) object
       cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) privilege
     where has_table_privilege(role, object, privilege)
       or case when privilege in ('SELECT','INSERT','UPDATE','REFERENCES')
         then has_any_column_privilege(role, object, privilege) else false end
     order by role, object`,
  );
  expect(rows).toEqual([
    { role: "api_rw", object: "secret_report", privilege: "SELECT" },
    { role: "api_rw", object: "secret_report_item", privilege: "SELECT" },
    { role: "backup_reader", object: "secret_report", privilege: "MAINTAIN" },
    {
      role: "backup_reader",
      object: "secret_report_item",
      privilege: "MAINTAIN",
    },
  ]);
  const { rows: functions } = await admin.query(
    `select pg_get_userbyid(proowner) as owner, prosecdef, proconfig,
       array(select case when grantee = 0 then 'PUBLIC' else pg_get_userbyid(grantee)::text end
         from aclexplode(proacl) where grantee <> proowner order by 1) as grantees
     from pg_proc where proname = 'secret_report_write'`,
  );
  expect(functions).toEqual([
    {
      owner: "migrator",
      prosecdef: true,
      proconfig: ["search_path=pg_catalog, pg_temp"],
      grantees: ["api_rw", "jobs_rw"],
    },
  ]);
});

it.each<[string, unknown, string?, string?]>([
  ["a longer hint", [set("A", "1111", "Jk3P9")]],
  ["a hint with another character", [set("A", "1111", "k3P.")]],
  ["a hint with a line break", [set("A", "1111", "k3P9\n")]],
  ["a hint on a missing secret", [{ ...missing("A"), hint: "k3P9" }]],
  ["a longer mark", [set("A", "11112")]],
  ["a mark that is not hex", [set("A", "11zz")]],
  ["a name that is no variable", [set("shop token", "1111")]],
  ["a name over 200 characters", [set("A".repeat(201), "1111")]],
  ["no name", [{ state: "set", change_mark: "1111" }]],
  ["another state", [{ ...set("A", "1111"), state: "unknown" }]],
  ["the same name twice", [set("A", "1111"), set("A", "2222")]],
  [
    "more than 1,000 secrets",
    Array.from({ length: 1001 }, (_, index) => missing(`A${String(index)}`)),
  ],
  ["no list", { name: "A" }],
  ["a list of something else", ["k3P9"]],
  ["a key mark that is not one", [], "00012"],
  ["a commit that is not one", [], "0001", "k3P9"],
])(
  "refuses %s in a fixed sentence and keeps the last report",
  async (_why, items, key = "0001", commit = COMMIT) => {
    await write(jobs, [set("A", "0aaa", "k3P9")]);
    await age("1 day");
    const error: unknown = await jobs
      .query(WRITE, [commit, key, JSON.stringify(items)])
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(pg.DatabaseError);
    const { code, message, detail } = error as pg.DatabaseError;
    expect({ code, message, detail }).toEqual(REFUSED);
    expect((error as pg.DatabaseError).where).not.toMatch(/k3P|shop/);
    expect(await stored()).toMatchObject({ A: { mark: "0aaa", since: 1 } });
  },
);

it("stores nothing for an unknown field, so no field can hold a value", async () => {
  await write(jobs, [{ ...set("A", "1111"), value: "made-up", length: 26 }]);
  const { rows } = await admin.query<{ text: string }>(
    "select i::text as text from secret_report_item i",
  );
  expect(rows[0]?.text).not.toMatch(/made-up|26,/);
});

it("takes a changed report a minute after the last, and the same one any time", async () => {
  const at = async () =>
    (
      await admin.query<{ at: Date }>(
        "select reported_at as at from secret_report",
      )
    ).rows[0]?.at.getTime();
  await write(jobs, [set("A", "1111"), missing("B")]);
  const first = await at();
  await write(jobs, [missing("B"), set("A", "1111")]);
  expect(await at()).toBe(first);
  for (const changed of [
    () => write(jobs, [set("A", "2222"), missing("B")]),
    () => write(jobs, [set("A", "1111")]),
    () => write(jobs, [set("A", "1111"), missing("B")], "0002"),
    () => write(jobs, [set("A", "1111"), missing("B")], "0001", "b".repeat(40)),
  ])
    await expect(changed()).rejects.toMatchObject({
      message: expect.stringContaining("secret_report.too_soon") as unknown,
    });
  expect(await stored()).toMatchObject({ A: { mark: "1111" } });
  await age("61 seconds");
  const before = await stored();
  await write(jobs, [set("A", "1111"), missing("B")]);
  expect(await at()).toBeGreaterThan(first ?? Infinity);
  expect(await stored()).toEqual(before);
});

it("takes a report at once when the last one is dated in the future", async () => {
  await write(jobs, [set("A", "1111")]);
  for (const items of [[set("A", "1111")], [set("A", "2222")]]) {
    await age("-1 day");
    await write(jobs, items);
    const { rows } = await admin.query<{ past: boolean }>(
      "select reported_at <= clock_timestamp() as past from secret_report",
    );
    expect(rows).toEqual([{ past: true }]);
  }
  expect(await stored()).toMatchObject({ A: { mark: "2222" } });
});

it("dates a value from the report that first carried it", async () => {
  await write(jobs, [
    set("KEPT", "1111", "k3P9"),
    set("REPLACED", "1111", "k3P9"),
    set("GONE", "1111", "k3P9"),
    set("REMOVED", "1111"),
    missing("LATER"),
    // Set, with a value the reporting process never had.
    { name: "UNSEEN", state: "set" },
  ]);
  expect(await stored()).toMatchObject({
    KEPT: { since: 0, exact: false, maybe: null },
    LATER: { state: "missing", mark: null, since: null, exact: false },
    UNSEEN: { state: "set", mark: null, since: null, exact: false },
  });
  await age("10 days");
  await write(jobs, [
    set("KEPT", "1111", "k3P9"),
    set("REPLACED", "2222", "aB4c"),
    missing("GONE"),
    set("LATER", "3333"),
    set("NEW", "4444"),
  ]);
  const second = await stored();
  expect(second).toMatchObject({
    KEPT: { since: 10, exact: false, maybe: null },
    REPLACED: { since: 0, exact: true, hint: "aB4c" },
    // Its last mark and dates wait for its return; its hint does not.
    GONE: { state: "missing", hint: null, mark: "1111", since: 10 },
    LATER: { since: 0, exact: true },
    NEW: { since: 0, exact: false },
  });
  expect(second).not.toHaveProperty("REMOVED");
  await age("5 days");
  await write(jobs, [set("GONE", "1111", "k3P9"), set("LATER", "3333")]);
  expect(await stored()).toMatchObject({
    GONE: { state: "set", hint: "k3P9", since: 15, exact: false, maybe: null },
    LATER: { since: 5, exact: true },
  });
  await age("1 day");
  await write(jobs, [missing("GONE"), set("LATER", "3333")]);
  await age("1 day");
  await write(jobs, [set("GONE", "5555"), set("LATER", "3333")]);
  expect(await stored()).toMatchObject({ GONE: { since: 0, exact: true } });
});

it.each([
  { pool: api, container: "api", key: "AUTH_SECRET", other: "DATABASE_URL" },
  { pool: jobs, container: "jobs", key: "DATABASE_URL", other: "AUTH_SECRET" },
])(
  "says only what it knows when $container's own key changes",
  async ({ pool, container, key, other }) => {
    const report = (at: string, hint: string) => [
      set(key, `${at}1`),
      set(other, `${at}2`),
      set("SAME_HINT", `${at}3`, "k3P9"),
      set("OTHER_HINT", `${at}4`, hint),
      set("NO_HINT", `${at}5`),
    ];
    await write(pool, report("000", "aB4c"), "0001");
    await age("10 days");
    await write(pool, report("100", "dE5f"), "1001");
    expect(await stored(container)).toMatchObject({
      [key]: { since: 0, exact: true, maybe: null },
      [other]: { since: 10, exact: false, maybe: 0 },
      SAME_HINT: { since: 10, exact: false, maybe: 0 },
      OTHER_HINT: { since: 0, exact: true, maybe: null },
      NO_HINT: { since: 10, exact: false, maybe: 0, mark: "1005" },
    });
    await age("3 days");
    // Nothing changed: the doubt stays. The next change that is seen ends it.
    const next = report("100", "dE5f").map((item) =>
      item.name === "NO_HINT" ? set("NO_HINT", "2005") : item,
    );
    await write(pool, next, "1001");
    expect(await stored(container)).toMatchObject({
      SAME_HINT: { since: 13, maybe: 3 },
      NO_HINT: { since: 0, exact: true, maybe: null },
    });
  },
);

it("clears a missing secret's mark with the key, and says it may have been replaced on its return", async () => {
  const gone = [missing("GONE"), missing("KEPT"), missing("NEVER")];
  await write(jobs, [
    set("GONE", "0001", "k3P9"),
    set("KEPT", "0002"),
    missing("NEVER"),
  ]);
  await age("10 days");
  await write(jobs, gone);
  await age("10 days");
  expect(await stored()).toMatchObject({
    GONE: { mark: "0001", since: 20, maybe: null },
  });
  await write(jobs, gone, "1001");
  const cleared = { state: "missing", mark: null, since: 20, maybe: null };
  expect(await stored()).toMatchObject({
    GONE: cleared,
    KEPT: cleared,
    NEVER: { mark: null, since: null, exact: false, maybe: null },
  });
  await age("10 days");
  // The old key's mark is gone, so the same four digits prove nothing.
  await write(
    jobs,
    [set("GONE", "0001", "k3P9"), set("KEPT", "1002"), set("NEVER", "1003")],
    "1001",
  );
  expect(await stored()).toMatchObject({
    GONE: { mark: "0001", since: 30, exact: false, maybe: 0 },
    KEPT: { mark: "1002", since: 30, exact: false, maybe: 0 },
    NEVER: { mark: "1003", since: 0, exact: true, maybe: null },
  });
});

it("keeps the doubt when a secret returns with the new key", async () => {
  await write(jobs, [set("GONE", "0001")]);
  await age("5 days");
  await write(jobs, [missing("GONE")]);
  await age("5 days");
  await write(jobs, [set("GONE", "0001")], "1001");
  expect(await stored()).toMatchObject({
    GONE: { state: "set", since: 10, exact: false, maybe: 0 },
  });
});

it("leaves both tables' rows out of a real backup_reader dump", async () => {
  await write(jobs, [set("SOURCES__SHOP__TOKEN", "1111", "k3P9")]);
  const url = new URL(superuserUrl());
  const dump = spawnSync(
    "docker",
    [
      "exec",
      "--env",
      "PGPASSWORD",
      postgresContainerId(),
      "pg_dump",
      "--host=127.0.0.1",
      "--username=postgres",
      "--role=backup_reader",
      `--dbname=${url.pathname.slice(1)}`,
      "--no-password",
      "--format=plain",
      "--table=secret_report",
      "--table=secret_report_item",
      "--exclude-table-data=secret_report",
      "--exclude-table-data=secret_report_item",
    ],
    { encoding: "utf8", env: { ...process.env, PGPASSWORD: url.password } },
  );
  expect(dump.status, dump.stderr).toBe(0);
  expect(dump.stdout).toContain("CREATE TABLE public.secret_report_item");
  expect(dump.stdout).not.toMatch(/^COPY|SOURCES__SHOP__TOKEN|k3P9/m);
});
