import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { createLogger } from "../log.js";
import {
  keptAnswerStore,
  maskKeyId,
  MASKING_RULES,
  STORED_ANSWER_BYTES,
  type StoredRowsParts,
} from "./kept-answer-store.js";
import type { KeptHeader } from "./query-answers.js";

// The kept answer store on real Postgres, as the api_rw role sees it. Each
// "process" is a store of its own over the same table.

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
afterAll(async () => {
  await pool.end();
  await migrator.end();
});
beforeEach(async () => {
  await migrator.query("delete from kept_answer");
});

const logs: string[] = [];
const logger = createLogger("debug", (line) => logs.push(line));
const KEY = "b".repeat(64);
const HEADER: KeptHeader = {
  sql: "select 1 as n",
  columns: [{ name: "n", type: "number" }],
  queryColumns: [{ name: "n", type: "number" }],
  fields: ["n"],
  has_more: false,
  timings: { compile_ms: 1 },
} as unknown as KeptHeader;
const PARTS: StoredRowsParts = {
  sql: HEADER.sql,
  runs: "run-1",
  utcDay: "2026-12-12",
  limit: 100,
  maxBytes: 1024 * 1024,
  mask: "none",
};

const apiProcess = (
  options: {
    compiler?: string | null;
    key?: Buffer;
    totalBytes?: number;
    maskingRules?: number;
  } = {},
) =>
  keptAnswerStore({
    pool,
    compiler: () =>
      Promise.resolve(
        options.compiler === undefined
          ? "anfra 0.25; week 1"
          : options.compiler,
      ),
    maskingKey: options.key ?? Buffer.from("0f".repeat(32), "hex"),
    logger,
    ...(options.totalBytes !== undefined && { totalBytes: options.totalBytes }),
    ...(options.maskingRules !== undefined && {
      maskingRules: options.maskingRules,
    }),
  });

describe("the kept answer store", () => {
  it("gives the next process the header and rows one kept", async () => {
    const first = apiProcess();
    first.keep(KEY, HEADER, PARTS, [[["1"]], [["2"]]]);
    await first.flush();
    const next = apiProcess();
    expect(await next.header(KEY)).toEqual(HEADER);
    expect(await next.rows(PARTS)).toEqual([[["1"]], [["2"]]]);
  });

  it("reads nothing under another compiler, mask set, masking key, masking rules, runs or day", async () => {
    const first = apiProcess();
    first.keep(KEY, HEADER, PARTS, [[["1"]]]);
    await first.flush();
    expect(
      await apiProcess({ compiler: "anfra 0.26; week 1" }).header(KEY),
    ).toBeUndefined();
    expect(await apiProcess({ compiler: null }).header(KEY)).toBeUndefined();
    const next = apiProcess();
    expect(await next.rows({ ...PARTS, mask: "other" })).toBeUndefined();
    expect(await next.rows({ ...PARTS, runs: "run-2" })).toBeUndefined();
    expect(await next.rows({ ...PARTS, utcDay: "2026-12-13" })).toBeUndefined();
    expect(await next.rows({ ...PARTS, sql: "select 2 as n" })).toBeUndefined();
    const rekeyed = apiProcess({ key: Buffer.from("1e".repeat(32), "hex") });
    expect(await rekeyed.rows(PARTS)).toBeUndefined();
    // A release that masks more never finds a row an earlier one masked.
    const stricter = apiProcess({ maskingRules: MASKING_RULES + 1 });
    expect(await stricter.rows(PARTS)).toBeUndefined();
    expect(await next.rows(PARTS)).toEqual([[["1"]]]);
  });

  it("keeps no key at rest, only digests and the masking key's fingerprint folded in", async () => {
    const first = apiProcess();
    first.keep(KEY, HEADER, PARTS, [[["1"]]]);
    await first.flush();
    const { rows } = await migrator.query<{ key: string; kind: string }>(
      "select kind, key from kept_answer order by kind",
    );
    expect(rows.map((row) => row.kind)).toEqual(["header", "rows"]);
    for (const row of rows) expect(row.key).toMatch(/^[0-9a-f]{64}$/u);
    expect(maskKeyId(undefined)).toBe("none");
    expect(maskKeyId(Buffer.from("0f".repeat(32), "hex"))).not.toContain(
      "0f0f",
    );
  });

  it("waits for a stalled Postgres no longer than it is told to", async () => {
    const stalled = keptAnswerStore({
      pool: { query: () => new Promise(() => undefined) } as unknown as pg.Pool,
      compiler: () => Promise.resolve("anfra 0.25; week 1"),
      maskingKey: Buffer.from("0f".repeat(32), "hex"),
      logger,
    });
    stalled.delete(KEY);
    const ended = await Promise.race([
      stalled.flush(20).then(() => "flushed"),
      new Promise((resolve) => setTimeout(resolve, 5_000, "held")),
    ]);
    expect(ended).toBe("flushed");
  });

  it("keeps no answer larger than its bound", async () => {
    const first = apiProcess();
    const big = [[["x".repeat(STORED_ANSWER_BYTES)]]];
    first.keep(KEY, HEADER, PARTS, big);
    await first.flush();
    expect(await apiProcess().header(KEY)).toBeUndefined();
  });

  it("forgets a header it was told to, in every process", async () => {
    const first = apiProcess();
    first.keep(KEY, HEADER, PARTS, [[["1"]]]);
    await first.flush();
    first.delete(KEY);
    expect(await first.header(KEY)).toBeUndefined();
    await expect.poll(() => apiProcess().header(KEY)).toBeUndefined();
  });

  it("drops an answer whose write is still queued when it is deleted", async () => {
    const first = apiProcess();
    first.keep(KEY, HEADER, PARTS, [[["1"]]]);
    first.delete(KEY);
    await first.flush();
    expect(await apiProcess().header(KEY)).toBeUndefined();
  });

  it("serves no row a writer of the table changed or planted, and deletes it", async () => {
    const first = apiProcess();
    first.keep(KEY, HEADER, PARTS, [[["h_0000000000000000"]]]);
    await first.flush();
    // Clear values where masked ones were, with the MAC left as it was.
    await migrator.query(
      `update kept_answer set body = '[[["c_1"]]]' where kind = 'rows'`,
    );
    const next = apiProcess();
    expect(await next.header(KEY)).toEqual(HEADER);
    expect(await next.rows(PARTS)).toBeUndefined();
    await expect
      .poll(
        async () =>
          (
            await migrator.query(
              "select 1 from kept_answer where kind = 'rows'",
            )
          ).rowCount,
      )
      .toBe(0);
    // A row planted under a key with a MAC its writer made up.
    await migrator.query(
      `insert into kept_answer (kind, key, compiler, runs, body, mac, bytes)
       values ('header', $1, 'anfra 0.25; week 1', 'run-1', $2, $3, 10)`,
      ["e".repeat(64), JSON.stringify(HEADER), "0".repeat(64)],
    );
    expect(await next.header("e".repeat(64))).toBeUndefined();
    expect(logs.join("\n")).toContain("kept answer store unreadable row");
  });

  it("keeps and reads nothing without a masking key", async () => {
    const keyless = keptAnswerStore({
      pool,
      compiler: () => Promise.resolve("anfra 0.25; week 1"),
      maskingKey: undefined,
      logger,
    });
    keyless.keep(KEY, HEADER, PARTS, [[["1"]]]);
    await keyless.flush();
    expect((await migrator.query("select 1 from kept_answer")).rowCount).toBe(
      0,
    );
    expect(await keyless.header(KEY)).toBeUndefined();
  });

  it("keeps no more than 32 waiting writes", async () => {
    const busy = apiProcess();
    for (let index = 0; index < 40; index++)
      busy.keep(
        index.toString(16).padStart(64, "e"),
        HEADER,
        { ...PARTS, sql: `select ${String(index)}` },
        [[[String(index)]]],
      );
    await busy.flush();
    const { rows } = await migrator.query<{ n: string }>(
      "select count(*)::text as n from kept_answer where kind = 'header'",
    );
    expect(Number(rows[0]?.n)).toBe(32);
  });

  it("drops other runs' answers and the least recently used past its byte bound", async () => {
    const first = apiProcess({ totalBytes: 2000 });
    first.keep("c".repeat(64), HEADER, { ...PARTS, runs: "run-0" }, [[["0"]]]);
    // Flushed as it goes: at most 32 writes wait, and one prune runs per 50.
    for (let index = 0; index < 49; index++) {
      first.keep(
        index.toString(16).padStart(64, "d"),
        HEADER,
        { ...PARTS, sql: `select ${String(index)}` },
        [[[String(index)]]],
      );
      if (index % 16 === 15) await first.flush();
    }
    await first.flush();
    const { rows } = await migrator.query<{
      runs: string;
      bytes: string;
    }>("select runs, sum(bytes)::text as bytes from kept_answer group by runs");
    expect(rows.map((row) => row.runs)).toEqual(["run-1"]);
    expect(Number(rows[0]?.bytes)).toBeLessThanOrEqual(2000);
  });
});
