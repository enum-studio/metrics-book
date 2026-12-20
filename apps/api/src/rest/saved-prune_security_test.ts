import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { build, migrator, pool, signIn } from "../../test/service-account.js";
import type { Logger } from "../log.js";
import { createSavedPrune } from "../services/saved-prune.js";

// The cleanup deletes a pin or saved item only when its target is gone for
// everyone: not in the definitions the api serves, or with no catalog row of
// its kind at all, and only while the latest passed catalog sync is of the
// commit the api runs. One reader's lost access, a running, failed or other
// commit's sync, and a failed read delete nothing. Folders stay.

const tag = randomUUID().slice(0, 8);
const sha = "a".repeat(40);
const other = "b".repeat(40);
const built = build([]);
const served = {
  datasets: [`pr_shop_${tag}`],
  reports: [`pr_${tag}.html`],
  pages: [`pr/${tag}/kept`],
};
const prune = (pages = () => served.pages) =>
  createSavedPrune({
    pool,
    gitSha: sha,
    served: {
      datasets: () => served.datasets,
      reports: () => served.reports,
      pages,
    },
  }).prune();

const nodes: string[] = [];
const syncs: string[] = [];
const LAYER: Record<string, string> = {
  metric: "semantic",
  dbt_model: "mart",
  term: "semantic",
  source: "source",
};
async function node(kind: string, name: string, attrs = "{}") {
  const id = `${kind}:${name}:${tag}`;
  nodes.push(id);
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,label,dataset,datasets,attrs)
       values($1,$2,$3,$4,$4,$5,array[$6],$7::jsonb)`,
    [
      id,
      kind,
      LAYER[kind],
      name,
      kind === "metric" ? `pr_secret_${tag}` : null,
      `pr_secret_${tag}`,
      attrs,
    ],
  );
}
/** The passed syncs of other files this one set aside, put back after each test. */
let setAside: unknown[] = [];
/**
 * A sync started after every other in this worker's database, fixtures set
 * in 2100 included, so the latest passed one is the test's own.
 */
async function sync(gitSha: string, status: string) {
  const { rows } = await migrator.query<{ id: string }>(
    `insert into catalog_sync(git_sha,status,started_at,finished_at)
       values($1,$2,timestamptz '2200-01-01' + $3 * interval '1 second',now()) returning id`,
    [gitSha, status, syncs.length],
  );
  syncs.push(rows[0]?.id ?? "");
}
afterEach(async () => {
  await migrator.query("delete from catalog_sync where id = any($1)", [syncs]);
  syncs.length = 0;
  if (setAside.length > 0)
    await migrator.query(
      "insert into catalog_sync select * from json_populate_recordset(null::catalog_sync, $1)",
      [JSON.stringify(setAside)],
    );
  setAside = [];
});
afterAll(async () => {
  await migrator.query("delete from catalog_node where id = any($1)", [nodes]);
});

async function person() {
  const cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  return session.user.id;
}

/** Targets that stay: present for everyone, though the reader may see none. */
const KEPT = [
  // A metric of a dataset no reader of the test may see: hidden, not gone.
  ["metric", `pr_secret_${tag}.margin`],
  // A metric the catalog hides from everyone still has its row.
  ["metric", `pr_secret_${tag}.shown_off`],
  ["model", `pr_model_${tag}`],
  ["term", `pr_term_${tag}`],
  ["source", `pr_source_${tag}`],
  ["dataset", `pr_shop_${tag}`],
  ["report", `pr_${tag}.html`],
  ["page", `pr/${tag}/kept`],
] as const;
/** Targets gone for everyone. */
const GONE = [
  ["metric", `pr_secret_${tag}.dropped`],
  ["model", `pr_model_dropped_${tag}`],
  ["term", `pr_term_dropped_${tag}`],
  ["source", `pr_source_dropped_${tag}`],
  ["dataset", `pr_gone_${tag}`],
  ["report", `pr_gone_${tag}.html`],
  ["page", `pr/${tag}/gone`],
] as const;
const KEY = "f".repeat(64);

let people: string[] = [];
let folders: string[] = [];
beforeAll(async () => {
  await node("metric", "margin");
  await node("metric", "shown_off", '{"hidden": true}');
  await node("dbt_model", `pr_model_${tag}`);
  await node("term", `pr_term_${tag}`);
  await node("source", `pr_source_${tag}`);
});

/** Two people who keep the same things, each with a folder of them. */
async function keepEverything() {
  people = [await person(), await person()];
  folders = [];
  for (const user of people) {
    const { rows } = await migrator.query<{ id: string }>(
      "insert into saved_folder(user_id,name,position) values($1,'Kept',0) returning id",
      [user],
    );
    const folder = rows[0]?.id ?? "";
    folders.push(folder);
    for (const [position, [kind, target]] of [...KEPT, ...GONE].entries()) {
      await migrator.query(
        "insert into pin(user_id,kind,target,position) values($1,$2,$3,$4)",
        [user, kind, target, position],
      );
      await migrator.query(
        "insert into saved_item(user_id,kind,target,folder_id,position) values($1,$2,$3,$4,$5)",
        [user, kind, target, folder, position],
      );
    }
    for (const [page, name] of [
      [`pr/${tag}/kept`, "kept view"],
      [`pr/${tag}/gone`, "gone view"],
    ] as const) {
      const view = await migrator.query<{ id: string }>(
        "insert into saved_view(user_id,page_path,name,search_params) values($1,$2,$3,'{}') returning id",
        [user, page, name],
      );
      const id = view.rows[0]?.id ?? "";
      await migrator.query(
        "insert into pin(user_id,kind,target,saved_view_id,position) values($1,'view',$2::text,$2::uuid,$3)",
        [user, id, page.endsWith("kept") ? 100 : 101],
      );
    }
    // A block of a page that is still there keeps, whatever its key: the key
    // was the page as its reader saw it. One of a removed page goes.
    for (const page of [`pr/${tag}/kept`, `pr/${tag}/gone`])
      await migrator.query(
        `insert into saved_item(user_id,kind,target,folder_id,position,page_path,block_place,block_key)
           values($1,'block',$2,$3,99,$4,'0.0',$5)`,
        [user, randomUUID(), folder, page, KEY],
      );
  }
}
async function kept(user: string) {
  const [pins, items, folder] = await Promise.all([
    migrator.query<{ kind: string; target: string; page: string | null }>(
      `select p.kind, p.target, v.page_path as page from pin p
         left join saved_view v on v.id = p.saved_view_id
        where p.user_id=$1 order by p.kind, p.target`,
      [user],
    ),
    migrator.query<{ kind: string; target: string; page: string | null }>(
      "select kind, target, page_path as page from saved_item where user_id=$1 order by kind, target",
      [user],
    ),
    migrator.query("select 1 from saved_folder where user_id=$1", [user]),
  ]);
  const named = (
    rows: { kind: string; target: string; page: string | null }[],
  ) =>
    rows
      .map((row) =>
        ["view", "block"].includes(row.kind)
          ? `${row.kind} on ${row.page ?? ""}`
          : `${row.kind} ${row.target}`,
      )
      .sort();
  return {
    pins: named(pins.rows),
    items: named(items.rows),
    folders: folder.rowCount,
  };
}
const everything = () => {
  const named = [...KEPT, ...GONE].map(([kind, target]) => `${kind} ${target}`);
  return {
    pins: [...named, `view on pr/${tag}/kept`, `view on pr/${tag}/gone`].sort(),
    items: [
      ...named,
      `block on pr/${tag}/kept`,
      `block on pr/${tag}/gone`,
    ].sort(),
    folders: 1,
  };
};

it.each([
  { name: "no catalog sync has passed", before: [], reason: "no_catalog" },
  {
    name: "the latest passed sync is of another commit",
    before: [[other, "passed"]],
    reason: "catalog_not_current",
  },
  {
    // A sync of this commit that failed or still runs is not the catalog.
    name: "this commit's sync failed or still runs",
    before: [
      [other, "passed"],
      [sha, "failed"],
      [sha, "running"],
    ],
    reason: "catalog_not_current",
  },
])("deletes nothing when $name", async ({ before, reason }) => {
  await keepEverything();
  for (const [gitSha = "", status = ""] of before) await sync(gitSha, status);
  // CURRENT_CATALOG reads the latest passed sync of any commit, so none
  // passed must mean none at all in this test's database: the others are
  // set aside and put back after the test.
  if (before.length === 0)
    setAside = (
      await migrator.query(
        "delete from catalog_sync where status = 'passed' and not (id = any($1)) returning *",
        [syncs],
      )
    ).rows;
  expect(await prune()).toEqual({ status: "skipped", reason });
  for (const user of people) expect(await kept(user)).toEqual(everything());
});

it("deletes nothing when any statement fails, and keeps every row", async () => {
  await keepEverything();
  await sync(sha, "passed");
  // The pins are deleted first; the saved items' delete then fails, and the
  // pins' delete rolls back with it.
  const failing = {
    connect: async () => {
      const client = await pool.connect();
      const query = client.query.bind(client) as (
        ...args: unknown[]
      ) => Promise<unknown>;
      return Object.assign(Object.create(client) as pg.PoolClient, {
        query: (...args: unknown[]) =>
          String(args[0]).trimStart().startsWith("delete from saved_item")
            ? Promise.reject(new Error("read failed"))
            : query(...args),
        release: (destroy?: boolean) => {
          client.release(destroy);
        },
      });
    },
  } as unknown as pg.Pool;
  await expect(
    createSavedPrune({
      pool: failing,
      gitSha: sha,
      served: {
        datasets: () => served.datasets,
        reports: () => served.reports,
        pages: () => served.pages,
      },
    }).prune(),
  ).rejects.toThrow("read failed");
  for (const user of people) expect(await kept(user)).toEqual(everything());
});

it("deletes for everyone only what is gone, once the catalog is of this commit", async () => {
  await keepEverything();
  await sync(other, "passed");
  await sync(sha, "passed");
  const result = await prune();
  expect(result).toMatchObject({ status: "pruned" });
  const named = KEPT.map(([kind, target]) => `${kind} ${target}`);
  for (const user of people)
    expect(await kept(user)).toEqual({
      pins: [...named, `view on pr/${tag}/kept`].sort(),
      items: [...named, `block on pr/${tag}/kept`].sort(),
      folders: 1,
    });
  // GONE, a view and a block, for each of the two people, and whatever
  // else this worker's database held that is not served here.
  if (result.status !== "pruned") throw new Error("not pruned");
  expect(result.pins).toBeGreaterThanOrEqual((GONE.length + 1) * 2);
  expect(result.items).toBeGreaterThanOrEqual((GONE.length + 1) * 2);
  // A second run finds nothing more.
  expect(await prune()).toMatchObject({ pins: 0, items: 0 });
});

it("keeps a folder that held only what is gone", async () => {
  await keepEverything();
  await sync(sha, "passed");
  const [user = "", folder = ""] = [people[0], folders[0]];
  await migrator.query(
    "delete from saved_item where user_id=$1 and kind=any($2)",
    [user, ["block"]],
  );
  await migrator.query(
    "delete from saved_item where user_id=$1 and (kind, target) in (select * from unnest($2::text[], $3::text[]))",
    [user, KEPT.map(([kind]) => kind), KEPT.map(([, target]) => target)],
  );
  await prune();
  const left = await migrator.query(
    "select (select count(*)::int from saved_item where folder_id=$1) as items, (select count(*)::int from saved_folder where id=$1) as folders",
    [folder],
  );
  expect(left.rows[0]).toEqual({ items: 0, folders: 1 });
});

it("runs once per catalog sync, and again after a new one", async () => {
  await sync(sha, "passed");
  const info = vi.fn();
  const job = createSavedPrune({
    pool,
    gitSha: sha,
    served: {
      datasets: () => served.datasets,
      reports: () => served.reports,
      pages: () => served.pages,
    },
    logger: { info, warn: vi.fn() } as unknown as Logger,
  });
  job.start(3_600_000);
  await job.stop();
  // Rows of removed targets kept after that sync's run stay until the next.
  await keepEverything();
  job.start(3_600_000);
  await job.stop();
  for (const user of people) expect(await kept(user)).toEqual(everything());
  await sync(sha, "passed");
  job.start(3_600_000);
  await job.stop();
  const named = KEPT.map(([kind, target]) => `${kind} ${target}`);
  for (const user of people)
    expect((await kept(user)).pins).toEqual(
      [...named, `view on pr/${tag}/kept`].sort(),
    );
  // Counts only, never a target.
  expect(JSON.stringify(info.mock.calls)).not.toContain(tag);
});
