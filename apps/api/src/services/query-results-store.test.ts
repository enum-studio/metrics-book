import { spawn, type ChildProcess } from "node:child_process";
import { z } from "zod";
import { waitForPublication } from "./query-publication.js";
import { createServer, connect, type Socket } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { ServiceError } from "./query.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { roleUrl } from "../../test/database.js";
import type { Principal } from "../access/principal.js";
import {
  createQueryResultStore,
  resultCursor,
  stageInlinePage,
  type ResultColumn,
} from "./query-results-store.js";

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const admin = new pg.Pool({ connectionString: roleUrl("migrator") });
const store = createQueryResultStore(pool);
const owner: Principal = {
  kind: "person",
  id: "result-test",
  roles: [],
  attributes: {},
  via: "api",
  client_id: null,
};
const columns: ResultColumn[] = [
  { name: "amount", type: "number" },
  { name: "day", type: "date" },
  { name: "label", type: "string" },
  { name: "at", type: "timestamp" },
  { name: "flag", type: "boolean" },
];
const create = (resultColumns = columns) =>
  store.create(owner, {
    dataset: "sales",
    aqlHash: "aql",
    columns: resultColumns,
  });
it.each([["1"], ["1", "2026-02-30"], ["1", "2026-01-01T00:00:01Z"]])(
  "refuses tampered CSV rows: %j",
  async (...cells) => {
    const writer = await create(columns.slice(0, 2));
    await writer.append([["1", "2026-01-01"]]);
    const { id } = await writer.finish("sql");
    await admin.query(
      "update query_result_row set cells = $2 where result_id = $1",
      [id, JSON.stringify(cells)],
    );
    const csv = await store.csv(id, owner);
    if (!csv) throw new Error("Missing CSV");
    const reader = csv.body[Symbol.asyncIterator]();
    try {
      await expect(reader.next()).rejects.toThrow(
        /wrong width|not a date at its day's start/,
      );
    } finally {
      await reader.return?.();
    }
  },
);

it("reports the stored ordinal after a CSV byte cut and a row gap", async () => {
  const writer = await create(columns.slice(0, 2));
  await writer.append(
    Array.from({ length: 501 }, () => ["1".repeat(9000), "2026-01-01"]),
  );
  const { id } = await writer.finish("sql");
  await admin.query(
    "update query_result_row set cells = $2 where result_id = $1 and ordinal = 500",
    [id, JSON.stringify(["1", "2026-02-30"])],
  );
  await admin.query(
    "delete from query_result_row where result_id = $1 and ordinal = 499",
    [id],
  );
  const csv = await store.csv(id, owner);
  if (!csv) throw new Error("Missing CSV");
  const reader = csv.body[Symbol.asyncIterator]();
  try {
    expect((await reader.next()).value).toEqual(Buffer.from("amount,day\r\n"));
    expect((await reader.next()).done).toBe(false);
    await expect(reader.next()).rejects.toThrow(
      "stored CSV.result.records[500][1]",
    );
  } finally {
    await reader.return?.();
  }
});

it("cuts pages and CSV chunks by cell bytes and resumes at each cut", async () => {
  const writer = await create([
    { name: "amount", type: "number" },
    { name: "label", type: "string" },
  ]);
  await writer.append(
    Array.from({ length: 100 }, (_, n) => [String(n), "x".repeat(99000)]),
  );
  const { id } = await writer.finish("sql");
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.page(id, owner, {
      pageSize: 1000,
      cursor,
      sort: "amount:desc",
    });
    expect(page?.rows.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(page?.rows))).toBeLessThanOrEqual(
      2 * 1024 * 1024,
    );
    seen.push(...(page?.rows.map((row) => String(row[0])) ?? []));
    cursor = page?.nextCursor ?? undefined;
  } while (cursor);
  expect(seen).toEqual(Array.from({ length: 100 }, (_, n) => String(99 - n)));
  const csv = await store.csv(id, owner);
  if (!csv) throw new Error("missing CSV");
  let rows = 0;
  for await (const chunk of csv.body) {
    expect(chunk.byteLength).toBeLessThanOrEqual(4 * 1024 * 1024);
    rows += Buffer.from(chunk).toString().split("\r\n").length - 1;
  }
  expect(rows).toBe(101);
});

it("cuts a page at two MiB of what Postgres sends, framing and metadata included", async () => {
  const limit = 2 * 1024 * 1024;
  const destination = new URL(roleUrl("api_rw"));
  const upstreamPort = Number(destination.port);
  let received = 0;
  const sockets: Socket[] = [];
  const proxy = createServer((socket) => {
    const upstream = connect(upstreamPort, destination.hostname);
    upstream.on("data", (chunk: Buffer) => {
      received += chunk.byteLength;
    });
    sockets.push(socket, upstream);
    socket.pipe(upstream).pipe(socket);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  if (address === null || typeof address === "string")
    throw new Error("Missing proxy port");
  destination.port = String(address.port);
  const dedicated = new pg.Pool({ connectionString: destination.href, max: 1 });
  const isolated = createQueryResultStore(dedicated);
  try {
    // 200 rows of 20,000 x: about 4 MB stored, so the cut decides the page.
    const writer = await create([{ name: "label", type: "string" }]);
    await writer.append(
      Array.from({ length: 200 }, () => ["x".repeat(20_000)]),
    );
    const { id } = await writer.finish("sql");
    const [meta] = (
      await admin.query<{ columns: number; bytes: number }>(
        "select octet_length(columns::text) as columns, octet_length(bytes::float8::text) as bytes from query_result where id = $1",
        [id],
      )
    ).rows;
    if (!meta) throw new Error("Missing stored result");
    // What Postgres sends for one extended-protocol read: ParseComplete and
    // BindComplete (5 each), a RowDescription of 7 bytes plus each field's
    // name, NUL and 18 bytes of type data, then CommandComplete with
    // "SELECT n" and ReadyForQuery (6).
    const read = (fields: string[], rows: number) =>
      10 +
      fields.reduce((bytes, name) => bytes + name.length + 19, 7) +
      (5 + `SELECT ${String(rows)}`.length + 1) +
      6;
    // A DataRow is 7 bytes, then a 4-byte length and the text of each field.
    const findRead =
      read(["dataset", "columns", "total_rows", "bytes"], 1) +
      (7 + 4 * 4 + "sales".length + meta.columns + "200".length + meta.bytes);
    const pageFields = ["dataset", "total_rows", "cells", "ordinal", "more"];
    // dataset, total_rows, ["x..."], ordinal and the one-byte more flag.
    const row = (width: number, ordinal: number) =>
      7 +
      5 * 4 +
      "sales".length +
      "200".length +
      (width + 4) +
      1 +
      String(ordinal).length;
    const wire = (widths: number[], first = 0) =>
      widths.reduce((bytes, width, n) => bytes + row(width, first + n), 0);
    // 104 rows of 20,000, then a last row sized so the read is exactly 2 MiB.
    const kept = Array.from({ length: 104 }, () => 20_000);
    const fixed = findRead + read(pageFields, 105) + wire(kept);
    const last = limit - fixed - row(0, 104);
    expect(last).toBeGreaterThan(0);
    expect(last).toBeLessThan(20_000);
    const measure = async <T>(work: () => Promise<T>) => {
      const start = received;
      const value = await work();
      return { value, bytes: received - start };
    };
    const resize = (width: number) =>
      admin.query(
        "update query_result_row set cells = $2 where result_id = $1 and ordinal = 104",
        [id, JSON.stringify(["x".repeat(width)])],
      );
    await dedicated.query("select 1");

    await resize(last);
    const exact = await measure(() =>
      isolated.page(id, owner, { pageSize: 200 }),
    );
    expect(exact.value?.rows).toHaveLength(105);
    expect(exact.bytes).toBe(limit);
    const cursor = exact.value?.nextCursor;
    if (!cursor) throw new Error("Missing cursor");
    // The cursor page also reads its anchor row's ordinal once.
    const next = await measure(() =>
      isolated.page(id, owner, { pageSize: 200, cursor }),
    );
    expect(next.value?.rows).toHaveLength(95);
    expect(next.value?.nextCursor).toBeNull();
    expect(next.bytes).toBe(
      findRead +
        read(["ordinal"], 1) +
        (7 + 4 + "104".length) +
        read(pageFields, 95) +
        wire(
          Array.from({ length: 95 }, () => 20_000),
          105,
        ),
    );

    // One byte more drops the last row, though its cells alone still fit:
    // a cut by cell text would keep it and read 2 MiB and one byte.
    await resize(last + 1);
    const over = await measure(() =>
      isolated.page(id, owner, { pageSize: 200 }),
    );
    const cellText = [...kept, last + 1].reduce(
      (bytes, width) => bytes + width + 4,
      0,
    );
    expect(cellText).toBeLessThan(limit);
    expect(over.value?.rows).toHaveLength(104);
    expect(over.bytes).toBe(findRead + read(pageFields, 104) + wire(kept));
    expect(over.bytes).toBeLessThanOrEqual(limit);
  } finally {
    await dedicated.end();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) =>
      proxy.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  }
});

it.each(["fresh", "mixed", "retained", "vacuumed"])(
  "keeps CSV candidate reads near twice the rows sent plus its initial window (%s)",
  async (statistics) => {
    const background = async () => {
      await admin.query(
        `insert into query_result (principal_kind, principal_id, dataset, aql_hash, sql_hash, columns, total_rows, bytes, expires_at)
         select 'person', 'csv-background', 'sales', 'aql', 'sql', '[]', 1000, 5000, now() + interval '24 hours' from generate_series(1, 20)`,
      );
      await admin.query(
        `insert into query_result_row (result_id, ordinal, cells, principal_kind, principal_id)
         select id, ordinal, '["x"]', principal_kind, principal_id from query_result cross join generate_series(0, 999) ordinal
         where principal_id = 'csv-background'`,
      );
    };
    if (statistics !== "fresh" && statistics !== "vacuumed") await background();
    const writer = await create([{ name: "label", type: "string" }]);
    // 127 rows fill a 4 MiB chunk, so the first read of 500 candidates
    // overshoots and each later window is twice the rows just sent.
    for (let start = 0; start < 1000; start += 500)
      await writer.append(
        Array.from({ length: 500 }, () => ["x".repeat(33000)]),
      );
    const { id } = await writer.finish("sql");
    if (statistics === "vacuumed") await background();
    if (statistics !== "fresh") await admin.query("analyze query_result_row");
    if (statistics === "retained" || statistics === "vacuumed")
      await admin.query("delete from query_result where principal_id = $1", [
        "csv-background",
      ]);
    if (statistics === "vacuumed") await admin.query("vacuum query_result_row");
    // These counters include a backend's unflushed reads, even from a
    // previous transaction. Give each measurement its own backend.
    const readPool = new pg.Pool({
      connectionString: roleUrl("api_rw"),
      max: 1,
    });
    try {
      const csv = await createQueryResultStore(readPool).csv(id, owner);
      if (!csv) throw new Error("Missing CSV");
      let client: pg.PoolClient | undefined;
      readPool.once("acquire", (acquired: pg.PoolClient) => {
        client = acquired;
      });
      let reads = 0,
        sent = -1;
      for await (const chunk of csv.body) {
        sent += Buffer.from(chunk).toString().split("\r\n").length - 1;
        if (!client) throw new Error("Missing CSV connection");
        const counts = await client.query<{ reads: string }>(
          "select seq_tup_read + idx_tup_fetch as reads from pg_stat_xact_user_tables where relid = 'query_result_row'::regclass",
        );
        reads = Number(counts.rows[0]?.reads);
      }
      expect(sent).toBe(1000);
      expect(reads).toBeGreaterThanOrEqual(sent);
      expect(reads).toBeLessThanOrEqual(sent * 2 + 500);
    } finally {
      await readPool.end();
    }
  },
);

it("stages complete batches only, within the row, UTF-8 byte and process limits", () => {
  const held = Array.from({ length: 8 }, () => stageInlinePage(2, 12));
  try {
    expect(held.every(Boolean)).toBe(true);
    expect(stageInlinePage(2, 12)).toBeUndefined();
    const [page, invalid] = held;
    expect(page?.append([["æ"]])).toBe(true);
    expect(page?.append([["ææ"]])).toBe(false);
    expect(page?.append([["a"], ["b"]])).toBe(false);
    expect(invalid?.append([["\0"]])).toBe(false);
  } finally {
    const released = held.map((page) => page?.take());
    expect(released[0]).toMatchObject({
      totalRows: 1,
      bytes: 6,
      completePage: [["æ"]],
    });
  }
  expect(stageInlinePage(1, 8)?.take().totalRows).toBe(0);
});

it("hands off an MCP page while its final write is held and publishes every CSV row after release", async () => {
  const who = { ...owner, via: "mcp" as const };
  const writer = await store.create(who, {
    dataset: "handoff",
    columns: columns.slice(0, 1),
    aqlHash: "a",
    firstPageSize: 2,
    allowHandoff: true,
  });
  const gate = await admin.connect();
  try {
    await gate.query("begin");
    await gate.query("lock table query_result_row in share mode");
    await writer.append([["1"], ["2"], ["3"]]);
    const handed = writer.finish("sql", { pool, pageSize: 2 });
    const result = await Promise.race([
      handed,
      delay(1000).then(() => {
        throw new Error("Handoff waited for bulk insert");
      }),
    ]);
    expect(result.firstPage).toEqual([["1"], ["2"]]);
    const receipt = await pool.query<{ publication_xid: string | null }>(
      "select publication_xid from query_result where id=$1",
      [result.id],
    );
    expect(receipt.rows[0]?.publication_xid).toBeTruthy();
    // Older replicas filter by expiry. Their unchanged maintenance job invokes this database function.
    expect(
      (
        await pool.query(
          "select id from query_result where id=$1 and expires_at>now()",
          [result.id],
        )
      ).rowCount,
    ).toBe(0);
    const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
    try {
      await jobs.query("select expire_query_results()");
    } finally {
      await jobs.end();
    }
    expect(
      (await pool.query("select id from query_result where id=$1", [result.id]))
        .rowCount,
    ).toBe(1);
    expect(await store.csv(result.id, who)).toBeUndefined();
    await gate.query("rollback");
    await expect
      .poll(
        async () =>
          (
            await pool.query<{ publication_xid: string | null }>(
              "select publication_xid from query_result where id=$1",
              [result.id],
            )
          ).rows[0]?.publication_xid,
      )
      .toBeNull();
    const csv = await store.csv(result.id, who);
    if (!csv) throw new Error("Missing ready CSV");
    let body = "";
    for await (const chunk of csv.body) body += new TextDecoder().decode(chunk);
    expect(body).toBe("amount\r\n1\r\n2\r\n3\r\n");
  } finally {
    await gate.query("rollback");
    gate.release();
    await writer.abort();
  }
});

it("sends a page read's inserts without waiting and hands off its answer while they are held", async () => {
  const who = { ...owner, via: "browser" as const };
  const writer = await store.create(who, {
    dataset: "page-handoff",
    columns: columns.slice(0, 1),
    aqlHash: "a",
    firstPageSize: 2,
    allowHandoff: true,
  });
  const gate = await admin.connect();
  try {
    await gate.query("begin");
    await gate.query("lock table query_result_row in share mode");
    const appended = (async () => {
      for (const value of ["1", "2", "3", "4"]) await writer.append([[value]]);
    })();
    // Every append returns while Postgres holds the first insert.
    await Promise.race([
      appended,
      delay(1000).then(() => {
        throw new Error("A page read's append waited for its insert");
      }),
    ]);
    const result = await Promise.race([
      writer.finish("sql", { pool, pageSize: 2 }),
      delay(1000).then(() => {
        throw new Error("Handoff waited for the held inserts");
      }),
    ]);
    expect(result).toMatchObject({ firstPage: [["1"], ["2"]], pending: true });
    expect(await store.csv(result.id, who)).toBeUndefined();
    await gate.query("rollback");
    await waitForPublication(pool, result.id, who);
    const csv = await store.csv(result.id, who);
    if (!csv) throw new Error("Missing ready CSV");
    let body = "";
    for await (const chunk of csv.body) body += new TextDecoder().decode(chunk);
    expect(body).toBe("amount\r\n1\r\n2\r\n3\r\n4\r\n");
  } finally {
    await gate.query("rollback");
    gate.release();
    await writer.abort();
  }
});

it("withholds a page read's handed-off answer when one of its queued inserts fails", async () => {
  const who = { ...owner, via: "browser" as const };
  const writerPool = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    max: 4,
  });
  writerPool.on("error", () => {});
  const isolated = createQueryResultStore(writerPool);
  const writer = await isolated.create(who, {
    dataset: "page-failed",
    columns: columns.slice(0, 1),
    aqlHash: "a",
    firstPageSize: 1,
    allowHandoff: true,
  });
  const gate = await admin.connect();
  try {
    await gate.query("begin");
    await gate.query("lock table query_result_row in share mode");
    for (const value of ["1", "2", "3"]) await writer.append([[value]]);
    const held = await vi.waitFor(async () => {
      const waiting = await admin.query<{ pid: number }>(
        "select pid from pg_locks where relation = 'query_result_row'::regclass and not granted",
      );
      const pid = waiting.rows[0]?.pid;
      if (pid === undefined) throw new Error("No insert is held yet");
      return pid;
    });
    const result = await writer.finish("sql", { pool, pageSize: 1 });
    expect(result).toMatchObject({ firstPage: [["1"]], pending: true });
    // The writer's connection dies with three inserts queued on it. Its own
    // role may end it; the migrator holds no right to signal other roles.
    await pool.query("select pg_terminate_backend($1)", [held]);
    await gate.query("rollback");
    await expect(
      waitForPublication(pool, result.id, who),
    ).rejects.toMatchObject({ code: "result_publication_failed" });
    expect(await isolated.csv(result.id, who)).toBeUndefined();
    expect(
      (
        await admin.query(
          "select 1 from query_result_row where result_id = $1",
          [result.id],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await gate.query("rollback");
    gate.release();
    await writer.abort().catch(() => undefined);
    await writerPool.end();
  }
});

it("publishes synchronously unless two result connections stay free", async () => {
  const who = { ...owner, via: "browser" as const };
  const small = new pg.Pool({ connectionString: roleUrl("api_rw"), max: 2 });
  try {
    const writer = await createQueryResultStore(small).create(who, {
      dataset: "page-crowded",
      columns: columns.slice(0, 1),
      aqlHash: "a",
      firstPageSize: 1,
      allowHandoff: true,
    });
    await writer.append([["1"], ["2"]]);
    const result = await writer.finish("sql", { pool, pageSize: 1 });
    expect(result.pending).toBeUndefined();
    expect(
      (
        await pool.query<{ publication_xid: string | null }>(
          "select publication_xid from query_result where id = $1",
          [result.id],
        )
      ).rows,
    ).toEqual([{ publication_xid: null }]);
  } finally {
    await small.end();
  }
});

it("waits for each insert of a writer that may not hand off", async () => {
  const writer = await store.create(owner, {
    dataset: "no-handoff",
    columns: columns.slice(0, 1),
    aqlHash: "a",
  });
  const gate = await admin.connect();
  let append: Promise<void> | undefined;
  try {
    await gate.query("begin");
    await gate.query("lock table query_result_row in share mode");
    append = writer.append([["1"]]);
    await vi.waitFor(async () => {
      const locks = await admin.query(
        "select 1 from pg_locks where relation = 'query_result_row'::regclass and not granted",
      );
      expect(locks.rowCount).toBeGreaterThan(0);
    });
    expect(
      await Promise.race([append.then(() => "producer"), delay(100, "held")]),
    ).toBe("held");
  } finally {
    await gate.query("rollback");
    gate.release();
    await append;
    await writer.abort();
  }
});

it("bounds pending jobs per owner, resumes a sorted prefix, and restricts publication to the writer", async () => {
  const who = { ...owner, via: "mcp" as const };
  const gate = await admin.connect();
  const options = { pool, pageSize: 2, sort: "amount:desc" };
  const meta = {
    dataset: "handoff",
    aqlHash: "a",
    columns: columns.slice(0, 1),
    allowHandoff: true,
  };
  const first = await store.create(who, meta);
  const queued = await store.create(who, meta);
  try {
    await gate.query("begin");
    await gate.query(
      "select pg_advisory_xact_lock(hashtext('metrics_book.query_result_caps'))",
    );
    await first.append(
      Array.from({ length: 1100 }, (_, i) => [String(i % 401)]),
    );
    await queued.append([["4"]]);
    const result = await first.finish("sql", options);
    expect(result.pending).toBe(true);
    expect(result.firstPage).toEqual([["400"], ["400"]]);
    expect(result.ordinals).toEqual([400, 801]);
    const foreign = await pool.query<{ ready: boolean }>(
      "select publish_query_result($1) as ready",
      [result.id],
    );
    expect(foreign.rows).toEqual([{ ready: false }]);
    let finished = false;
    const second = queued.finish("sql", options).then((r) => {
      finished = true;
      return r;
    });
    await delay(50);
    expect(finished).toBe(false);
    expect(
      (
        await pool.query(
          "select count(*)::int as n from query_result where publication_xid is not null and principal_id=$1",
          [who.id],
        )
      ).rows,
    ).toEqual([{ n: 1 }]);
    await gate.query("rollback");
    expect((await second).pending).toBeUndefined();
    await expect
      .poll(
        async () =>
          (
            await store.page(result.id, who, {
              pageSize: 2,
              sort: options.sort,
            })
          )?.rows,
      )
      .toEqual(result.firstPage);
    const cursor = resultCursor(result.id, options.sort, 801);
    expect(
      (
        await store.page(result.id, who, {
          pageSize: 1,
          sort: options.sort,
          cursor,
        })
      )?.rows,
    ).toEqual([["399"]]);
  } finally {
    await gate.query("rollback");
    gate.release();
    await Promise.all([first.abort(), queued.abort()]);
  }
});

it("finishes synchronously while optional receipt admission or its pool is occupied", async () => {
  const lock = await admin.connect();
  const tiny = new pg.Pool({ connectionString: roleUrl("api_rw"), max: 1 });
  const busy = await tiny.connect();
  try {
    await lock.query("begin");
    await lock.query(
      "select pg_advisory_xact_lock(hashtext('metrics_book.query_result_handoff'))",
    );
    for (const receiptPool of [pool, tiny]) {
      const who = { ...owner, via: "mcp" as const };
      const writer = await store.create(who, {
        dataset: "fallback",
        columns: columns.slice(0, 1),
        aqlHash: "a",
        allowHandoff: true,
        firstPageSize: 1,
      });
      await writer.append([["7"]]);
      const result = await writer.finish("sql", {
        pool: receiptPool,
        pageSize: 1,
      });
      expect(result.pending).toBeUndefined();
      expect((await store.page(result.id, who, { pageSize: 1 }))?.rows).toEqual(
        [["7"]],
      );
    }
  } finally {
    await lock.query("rollback");
    lock.release();
    busy.release();
    await tiny.end();
  }
});

it("rejects text that PostgreSQL cannot publish before handing off", async () => {
  for (const cell of ["\0", "\ud800"]) {
    const who = { ...owner, via: "mcp" as const };
    const writer = await store.create(who, {
      dataset: "json-refused",
      columns: [{ name: "text", type: "string" }],
      aqlHash: "a",
      allowHandoff: true,
      firstPageSize: 1,
    });
    await expect(writer.append([[cell]])).rejects.toBeInstanceOf(Error);
    expect(
      (
        await pool.query(
          "select id from query_result where dataset='json-refused'",
        )
      ).rowCount,
    ).toBe(0);
  }
});
it("preserves the writer's statement timeout on synchronous fallback", async () => {
  const writers = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    statement_timeout: 100,
  });
  const gate = await admin.connect();
  try {
    await gate.query("begin");
    await gate.query(
      "select pg_advisory_xact_lock(hashtext('metrics_book.query_result_handoff')),pg_advisory_xact_lock(hashtext('metrics_book.query_result_caps'))",
    );
    const writer = await createQueryResultStore(writers).create(
      { ...owner, via: "mcp" },
      {
        dataset: "fallback-timeout",
        columns: [],
        aqlHash: "a",
        allowHandoff: true,
        firstPageSize: 1,
      },
    );
    await expect(
      writer.finish("sql", { pool, pageSize: 1 }),
    ).rejects.toMatchObject({ code: "57014" });
  } finally {
    await gate.query("rollback");
    gate.release();
    await writers.end();
  }
});
it("rolls back unlinked rows when a receipt cannot be written", async () => {
  const who = { ...owner, via: "mcp" as const };
  const writer = await store.create(who, {
    dataset: "receipt-fail",
    aqlHash: "a",
    columns: columns.slice(0, 1),
    firstPageSize: 1,
    allowHandoff: true,
  });
  await writer.append([["1"]]);
  await admin.query(
    "revoke insert(publication_xid) on query_result from api_rw",
  );
  try {
    await expect(
      writer.finish("sql", { pool, pageSize: 1 }),
    ).rejects.toMatchObject({ code: "42501" });
    expect(
      (
        await admin.query(
          "select id from query_result where dataset='receipt-fail'",
        )
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await admin.query(
          "select 1 from query_result_row where principal_id=$1",
          [who.id],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await admin.query(
      "grant insert(publication_xid) on query_result to api_rw",
    );
    await writer.abort();
  }
});

it("reports an interrupted publication from a killed API writer process while its final database lock is still held", async () => {
  const gate = await admin.connect();
  let child: ChildProcess | undefined;
  try {
    await gate.query("begin");
    await gate.query(
      "select pg_advisory_xact_lock(hashtext('metrics_book.query_result_caps'))",
    );
    child = spawn(
      process.execPath,
      ["--import", "tsx", "test/query-publication-writer.ts"],
      {
        cwd: new URL("../../", import.meta.url),
        env: { ...process.env, MB_TEST_PUBLICATION_DB: roleUrl("api_rw") },
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      },
    );
    const receipt = z
      .object({ id: z.uuid(), first: z.array(z.array(z.string())) })
      .parse((await once(child, "message"))[0]);
    expect(receipt.first).toEqual([["1"]]);
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    const who = { ...owner, id: "process-restart", via: "mcp" as const };
    await expect(
      waitForPublication(pool, receipt.id, who),
    ).rejects.toMatchObject({ code: "result_publication_failed" });
    expect(await store.csv(receipt.id, who)).toBeUndefined();
  } finally {
    child?.kill("SIGKILL");
    await gate.query("rollback");
    gate.release();
  }
});

it.each([
  ["another reader ends it", "result_publication_failed"],
  ["another reader's attempt is undone", "result_publication_failed"],
  ["its writer publishes it", null],
  ["whoever holds it does not let go", "result_pending"],
] as const)(
  "gives a reader of an overdue result the outcome when %s at that moment",
  async (ending, code) => {
    const who = { ...owner, id: `overdue-${randomUUID()}` };
    const id = randomUUID();
    const writer = await admin.connect();
    const first = await admin.connect();
    let refused = 0;
    // Counts the reader's own attempts to end the result that found its row held.
    const counted = new Proxy(pool, {
      get(target, name, receiver) {
        if (name !== "query")
          return Reflect.get(target, name, receiver) as unknown;
        return async (text: string, values?: unknown[]) => {
          const result = await target.query<{ interrupted?: boolean }>(
            text,
            values,
          );
          if (result.rows[0]?.interrupted === false) refused += 1;
          return result;
        };
      },
    });
    try {
      await writer.query("begin");
      await admin.query(
        `insert into query_result (id, principal_kind, principal_id, dataset, aql_hash, sql_hash, columns, total_rows, bytes, created_at, expires_at, publication_xid)
         values ($1, 'person', $2, 'overdue', 'aql', 'sql', '[]', 0, 0, now() - interval '25 seconds', '-infinity', $3::text::xid8)`,
        [
          id,
          who.id,
          (
            await writer.query<{ xid: string }>(
              "select pg_current_xact_id()::text as xid",
            )
          ).rows[0]?.xid,
        ],
      );
      await first.query("begin");
      if (code === null)
        await first.query(
          "update query_result set publication_xid = null, expires_at = created_at + interval '24 hours' where id = $1",
          [id],
        );
      else
        expect(
          (
            await first.query(
              "select interrupt_overdue_query_result($1, $2, $3) as interrupted",
              [id, who.kind, who.id],
            )
          ).rows,
        ).toEqual([{ interrupted: true }]);
      const outcome = waitForPublication(counted, id, who).then(
        () => null,
        (error: unknown) =>
          error instanceof ServiceError ? error.code : String(error),
      );
      await vi.waitFor(
        () => {
          expect(refused, ending).toBeGreaterThan(0);
        },
        { timeout: 10_000 },
      );
      if (code !== "result_pending")
        await first.query(ending.endsWith("undone") ? "rollback" : "commit");
      expect(await outcome).toBe(code);
    } finally {
      await first.query("rollback");
      first.release();
      await writer.query("rollback");
      writer.release();
      await admin.query("delete from query_result where id = $1", [id]);
    }
  },
);

it("overlaps an MCP batch insert with the producer and publishes only after all writes commit", async () => {
  const who = { ...owner, via: "mcp" as const };
  const writer = await store.create(who, {
    dataset: "sales",
    aqlHash: "aql",
    columns: columns.slice(0, 1),
    firstPageSize: 2,
  });
  const blocker = await admin.connect();
  let first: Promise<void> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("lock table query_result_row in share mode");
    first = writer.append([["1"]]);
    // Wait until Postgres is actually holding the insert, independent of CPU speed.
    await vi.waitFor(async () => {
      const locks = await admin.query(
        "select 1 from pg_locks where relation = 'query_result_row'::regclass and not granted",
      );
      expect(locks.rowCount).toBeGreaterThan(0);
    });
    expect(
      await Promise.race([
        first.then(() => "producer"),
        delay(100, "database"),
      ]),
    ).toBe("producer");
    let secondDone = false;
    const second = writer.append([["2"]]).then(() => {
      secondDone = true;
    });
    await new Promise<void>((done) => setImmediate(done));
    expect(secondDone).toBe(false);
    await blocker.query("rollback");
    await second;
    const result = await writer.finish("sql");
    expect(result.firstPage).toEqual([["1"], ["2"]]);
    // A separate store sees the full snapshot immediately, without writer-process state.
    expect(
      (await createQueryResultStore(pool).page(result.id, who, { pageSize: 2 }))
        ?.rows,
    ).toEqual(result.firstPage);
  } finally {
    await blocker.query("rollback");
    blocker.release();
    await first;
    await writer.abort();
  }
});

it("aborts pending MCP writes and withholds a result if its writer disconnects", async () => {
  const who = { ...owner, via: "mcp" as const };
  const writerPool = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    max: 1,
  });
  writerPool.on("error", () => {});
  const isolated = createQueryResultStore(writerPool);
  const meta = {
    dataset: "pending-mcp",
    columns: columns.slice(0, 1),
    aqlHash: "a",
  };
  try {
    const cancelled = await isolated.create(who, meta);
    await cancelled.append([["1"]]);
    await cancelled.abort();
    await expect(cancelled.finish("s")).rejects.toThrow("closed");

    const session = await writerPool.query<{ pid: number }>(
      "select pg_backend_pid() as pid",
    );
    const interrupted = await isolated.create(who, meta);
    await interrupted.append([["2"]]);
    const writerSession = session.rows[0];
    if (!writerSession) throw new Error("Missing writer database session");
    await pool.query("select pg_terminate_backend($1)", [writerSession.pid]);
    await expect(interrupted.finish("s")).rejects.toThrow();
    expect(
      (
        await admin.query(
          "select id from query_result where dataset='pending-mcp'",
        )
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await admin.query(
          "select 1 from query_result_row where principal_id=$1",
          [who.id],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await writerPool.end();
  }
});

it("matches the committed ordinal first page at its count and byte limits", async () => {
  for (const [pageSize, batches, fits] of [
    [2, [], true],
    [2, [[["æ", null]], [["2", true]]], true],
    [1, [[["1"]], [["2"]]], false],
    [2, [[["a".repeat(1_100_000)], ["b".repeat(1_100_000)]]], false],
  ] as const) {
    const writer = await store.create(owner, {
      dataset: "sales",
      aqlHash: "aql",
      columns: columns.slice(0, 2),
      firstPageSize: pageSize,
    });
    for (const batch of batches) await writer.append(batch);
    const result = await writer.finish("sql");
    const page = await store.page(result.id, owner, { pageSize });
    expect(page).toBeDefined();
    expect(result.firstPage).toEqual(page?.rows);
    expect(page?.nextCursor === null).toBe(fits);
  }
});

it("refuses a single row above the page cap including Postgres JSON spacing", async () => {
  const writer = await create();
  try {
    await writer.append([["1"]]);
    await expect(
      writer.append([["x".repeat(2 * 1024 * 1024 - 8), "x"]]),
    ).rejects.toMatchObject({ code: "answer_too_large", value: 2097153 });
  } finally {
    await writer.abort();
  }
  expect(
    (await admin.query("select count(*) from query_result_row")).rows,
  ).toEqual([{ count: "0" }]);
});

it("neutralizes CSV formulas only in string columns", async () => {
  const types = [
    "string",
    "string",
    "string",
    "number",
    "string",
    "string",
    "string",
    "date",
  ] as const;
  const writer = await store.create(owner, {
    dataset: "sales",
    aqlHash: "aql",
    columns: types.map((type, n) => ({ name: `c${String(n)}`, type })),
  });
  await writer.append([
    ['=HYPERLINK("x")', "+1", "@a", "-3.5", "-x", "\tA", "\rA", "2026-01-01"],
  ]);
  const { id } = await writer.finish("sql");
  const csv = await store.csv(id, owner);
  if (!csv) throw new Error("missing CSV");
  let text = "";
  for await (const chunk of csv.body) text += Buffer.from(chunk).toString();
  expect(text).toBe(
    `c0,c1,c2,c3,c4,c5,c6,c7\r\n"'=HYPERLINK(""x"")",'+1,'@a,-3.5,'-x,'\tA,"'\rA",2026-01-01\r\n`,
  );
});

it("caps CSV streams across principals and store instances while pages remain available", async () => {
  const limited = new pg.Pool({ connectionString: roleUrl("api_rw"), max: 4 });
  const stores = [
    createQueryResultStore(limited),
    createQueryResultStore(limited),
  ];
  const readers: AsyncIterator<Uint8Array>[] = [];
  try {
    for (const [n, current] of stores.entries()) {
      const principal = { ...owner, id: `csv-owner-${String(n)}` };
      const writer = await current.create(principal, {
        dataset: "sales",
        aqlHash: "aql",
        columns: columns.slice(0, 1),
      });
      await writer.append([["1"]]);
      const { id } = await writer.finish("sql");
      const csv = await current.csv(id, principal);
      if (!csv) throw new Error("missing CSV");
      const reader = csv.body[Symbol.asyncIterator]();
      readers.push(reader);
      await reader.next();
    }
    for (const [n, current] of stores.entries()) {
      const principal = { ...owner, id: `csv-owner-${String(n)}` };
      const result = await admin.query<{ id: string }>(
        "select id from query_result where principal_id = $1",
        [principal.id],
      );
      const id = result.rows[0]?.id ?? "missing";
      const download = await stores[1 - n]?.csv(id, principal);
      if (!download) throw new Error("missing CSV");
      const candidate = download.body[Symbol.asyncIterator]();
      readers.push(candidate);
      await expect(candidate.next()).rejects.toMatchObject({
        status: 429,
        code: "busy",
      });
      expect(
        (await current.page(id, principal, { pageSize: 1 }))?.rows,
      ).toEqual([["1"]]);
    }
  } finally {
    for (const reader of readers) await reader.return?.();
    await limited.end();
  }
});
afterEach(async () => {
  await admin.query("delete from query_result");
});
afterAll(async () => {
  await Promise.all([pool.end(), admin.end()]);
});

// Two append batches and pages of 100 cut through every tie group: 52
// to 54 rows per amount, 35 or 36 per day, 500 per timestamp and 91 nulls.
const WALKED = 1_000;
it("walks every row exactly once in each typed order, including ties and nulls", async () => {
  const writer = await create();
  for (let start = 0; start < WALKED; start += 500)
    await writer.append(
      Array.from({ length: 500 }, (_, offset) => {
        const n = start + offset;
        return [
          n % 11 === 0 ? null : String((n % 17) - 8),
          `2026-01-${String((n % 28) + 1).padStart(2, "0")}`,
          String(n),
          n % 2 ? "2026-01-01T01:00:00+02:00" : "2025-12-31T23:30:00Z",
          n % 2 === 0,
        ];
      }),
    );
  const result = await writer.finish("sql");
  const amount = (n: number, missing: number) =>
    n % 11 === 0 ? missing : (n % 17) - 8;
  const orders: Record<string, (a: number, b: number) => number> = {
    "": (a, b) => a - b,
    "amount:asc": (a, b) => amount(a, Infinity) - amount(b, Infinity) || a - b,
    "amount:desc,day:asc": (a, b) =>
      amount(b, -Infinity) - amount(a, -Infinity) ||
      (a % 28) - (b % 28) ||
      a - b,
    "day:desc": (a, b) => (b % 28) - (a % 28) || a - b,
    "label:asc": (a, b) =>
      Buffer.compare(Buffer.from(String(a)), Buffer.from(String(b))),
    "at:asc,flag:desc": (a, b) => (b % 2) - (a % 2) || a - b,
  };
  const expectedIds = new Set(
    Array.from({ length: WALKED }, (_, n) => String(n)),
  );
  for (const [sort, compare] of Object.entries(orders)) {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await store.page(result.id, owner, {
        cursor,
        pageSize: 100,
        sort,
      });
      expect(page?.totalRows).toBe(WALKED);
      expect(page?.columns).toEqual(columns);
      for (const row of page?.rows ?? []) seen.push(String(row[2]));
      cursor = page?.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(seen).toHaveLength(WALKED);
    expect(new Set(seen)).toEqual(expectedIds);
    for (let index = 1; index < seen.length; index++)
      expect(
        compare(Number(seen[index - 1]), Number(seen[index])),
      ).toBeLessThan(0);
  }
});

it("sorts exact decimals, dates and C text and binds cursors to result and sort", async () => {
  const writer = await create();
  await writer.append([
    ["10", "2026-02-01", "æ", null, true],
    ["2.000000000000000001", "2026-01-01", "a", null, false],
    ["2", "2026-01-02", "Z", null, null],
  ]);
  const { id } = await writer.finish("sql");
  for (const [sort, expected] of [
    ["amount:asc", ["2", "2.000000000000000001", "10"]],
    ["day:asc", ["2.000000000000000001", "2", "10"]],
    ["label:asc", ["2", "2.000000000000000001", "10"]],
  ] as const) {
    expect(
      (await store.page(id, owner, { pageSize: 100, sort }))?.rows.map(
        (row) => row[0],
      ),
    ).toEqual(expected);
  }
  const first = await store.page(id, owner, {
    pageSize: 1,
    sort: "amount:asc",
  });
  const cursor = first?.nextCursor ?? "missing";
  const second = await create();
  const other = await second.finish("sql");
  for (const [result, sort] of [
    [id, "amount:desc"],
    [other.id, "amount:asc"],
  ])
    await expect(
      store.page(result ?? "", owner, { pageSize: 1, cursor, sort }),
    ).rejects.toMatchObject({ code: "invalid_cursor", field: "cursor" });
  for (const sort of [
    "missing:asc",
    "amount:sideways",
    "amount:asc;drop table query_result",
  ])
    await expect(
      store.page(id, owner, { pageSize: 1, sort }),
    ).rejects.toMatchObject({
      code: "invalid_sort",
      field: "sort",
      value: sort,
      suggestion: "Use amount:asc,day:asc,label:asc,at:asc,flag:asc.",
    });
  await expect(
    store.page(id, owner, { pageSize: 1, cursor: "broken" }),
  ).rejects.toMatchObject({ code: "invalid_cursor" });
});

it("hides another principal and expired results exactly like missing results, and aborts", async () => {
  const writer = await create();
  await writer.append([["1", null, null, null, null]]);
  const { id } = await writer.finish("sql");
  for (const principal of [
    { ...owner, id: "someone-else" },
    { ...owner, kind: "service_account" as const },
  ]) {
    for (const target of [id, randomUUID()]) {
      expect(
        await store.page(target, principal, {
          pageSize: 1,
          sort: "bad",
          cursor: "bad",
        }),
      ).toBeUndefined();
      expect(await store.csv(target, principal)).toBeUndefined();
    }
  }
  await admin.query(
    "update query_result set created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour' where id = $1",
    [id],
  );
  expect(await store.page(id, owner, { pageSize: 1 })).toBeUndefined();
  expect(await store.csv(id, owner)).toBeUndefined();
  const abandoned = await create();
  await abandoned.append([["2"]]);
  await abandoned.abort();
  expect((await admin.query("select count(*) from query_result")).rows).toEqual(
    [{ count: "1" }],
  );
});

it("streams RFC 4180 CSV over multiple batches without changing values", async () => {
  const writer = await store.create(owner, {
    dataset: "sales",
    aqlHash: "aql",
    columns: [{ name: 'a,"b', type: "string" }],
  });
  await writer.append(
    Array.from({ length: 1100 }, () => ['æ, "quote"\r\nnext']),
  );
  await writer.append([[null], ["2.000000000000000001"], [false]]);
  const { id } = await writer.finish("sql");
  const csv = await store.csv(id, owner);
  expect(csv).toBeDefined();
  let text = "",
    chunks = 0;
  if (csv)
    for await (const chunk of csv.body) {
      text += new TextDecoder().decode(chunk);
      chunks++;
    }
  expect(chunks).toBeGreaterThan(2);
  expect(text).toBe(
    '"a,""b"\r\n' +
      '"æ, ""quote""\r\nnext"\r\n'.repeat(1100) +
      "\r\n2.000000000000000001\r\nfalse\r\n",
  );
});

it("deletes an arriving answer past 256 MiB and refuses finish afterwards", async () => {
  const writer = await create();
  try {
    const batch = Array.from({ length: 8 }, () => ["x".repeat(1024 * 1024)]);
    for (let n = 0; n < 31; n++) await writer.append(batch);
    await expect(writer.append(batch)).rejects.toMatchObject({
      code: "answer_too_large",
      field: "limit",
      suggestion: "Lower limit or aggregate the query.",
    });
    await expect(writer.finish("sql")).rejects.toThrow();
    expect(
      (await admin.query("select count(*) from query_result")).rows,
    ).toEqual([{ count: "0" }]);
  } finally {
    await writer.abort();
  }
});

it("evicts the owner's oldest at both caps, serializing concurrent finishes", async () => {
  const seed = async (
    id: string,
    principal: string,
    bytes: number,
    age: number,
  ) =>
    admin.query(
      `insert into query_result (id, principal_kind, principal_id, dataset, aql_hash, sql_hash, columns, total_rows, bytes, created_at, expires_at) values ($1, 'person', $2, 'sales', 'aql', 'sql', '[]', 0, $3, now() - make_interval(secs => $4), now() - make_interval(secs => $4) + interval '1 day')`,
      [id, principal, bytes, age],
    );
  const oldest = randomUUID();
  await seed(oldest, owner.id, 256 * 1024 * 1024 - 6, 100);
  const a = await create(),
    b = await create();
  await a.append([["a"]]);
  await b.append([["b"]]);
  const gate = await admin.connect();
  await gate.query(
    "select pg_advisory_lock(hashtext('metrics_book.query_result_caps'))",
  );
  const finishing = Promise.all([a.finish("sql"), b.finish("sql")]);
  let waiting = 0;
  try {
    for (let attempt = 0; attempt < 100 && waiting < 2; attempt++) {
      const locks = await gate.query<{ count: number }>(
        "select count(*)::int from pg_locks where locktype = 'advisory' and objid::bigint = (hashtext('metrics_book.query_result_caps')::bigint & 4294967295) and database=(select oid from pg_database where datname=current_database()) and not granted",
      );
      waiting = locks.rows[0]?.count ?? 0;
    }
  } finally {
    await gate.query(
      "select pg_advisory_unlock(hashtext('metrics_book.query_result_caps'))",
    );
    gate.release();
  }
  const results = await finishing;
  expect(waiting).toBe(2);
  expect(
    (await admin.query("select id from query_result where id = $1", [oldest]))
      .rowCount,
  ).toBe(0);
  expect((await admin.query("select id from query_result")).rowCount).toBe(2);
  const globalOldest = randomUUID();
  await seed(
    globalOldest,
    "other",
    2 * 1024 * 1024 * 1024 - results.reduce((n, r) => n + r.bytes, 0),
    200,
  );
  const c = await create();
  await c.append([["c"]]);
  await c.finish("sql");
  expect(
    (
      await admin.query("select id from query_result where id = $1", [
        globalOldest,
      ])
    ).rowCount,
  ).toBe(1);
  expect((await admin.query("select id from query_result")).rowCount).toBe(3);
  expect(
    (
      await admin.query("select id from query_result where id = $1", [
        results[0].id,
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await admin.query(
        "select bool_and(expires_at = created_at + interval '24 hours') as expiry from query_result where principal_id = 'result-test'",
      )
    ).rows,
  ).toEqual([{ expiry: true }]);
  await admin.query("delete from query_result");
  await seed(globalOldest, "other", 2 * 1024 * 1024 * 1024, 200);
  const alone = await create();
  await alone.append([["new"]]);
  const kept = await alone.finish("sql");
  expect((await admin.query("select id from query_result")).rows).toEqual([
    { id: kept.id },
  ]);
});

it("publishes small answers beside each other and one inside the caps' margin alone", async () => {
  const gate = await admin.connect();
  const waitingForCaps = async () =>
    (
      await gate.query<{ count: number }>(
        `select count(*)::int from pg_locks where locktype = 'advisory' and objid::bigint = (hashtext('metrics_book.query_result_caps')::bigint & 4294967295) and database=(select oid from pg_database where datname=current_database()) and not granted`,
      )
    ).rows[0]?.count ?? 0;
  try {
    // Another publisher holds the lock's shared mode: a small answer far from
    // both caps publishes beside it instead of waiting.
    await gate.query(
      `select pg_advisory_lock_shared(hashtext('metrics_book.query_result_caps'))`,
    );
    const small = await create();
    await small.append([
      ["1", "2026-01-01", "a", "2026-01-01T00:00:00Z", "true"],
    ]);
    const published = await Promise.race([
      small.finish("sql"),
      delay(5000).then(() => {
        throw new Error("A small answer waited for the exclusive lock");
      }),
    ]);
    expect(
      (
        await admin.query("select id from query_result where id = $1", [
          published.id,
        ])
      ).rowCount,
    ).toBe(1);
    // An owner within one margin of the cap waits for the exclusive lock.
    const margin =
      Number(
        (await gate.query<{ max_connections: string }>("show max_connections"))
          .rows[0]?.max_connections,
      ) *
      256 *
      1024;
    await admin.query(
      `insert into query_result (id, principal_kind, principal_id, dataset, aql_hash, sql_hash, columns, total_rows, bytes, created_at, expires_at) values ($1, 'person', $2, 'sales', 'aql', 'sql', '[]', 0, $3, now() - interval '100 seconds', now() - interval '100 seconds' + interval '1 day')`,
      [randomUUID(), owner.id, 256 * 1024 * 1024 - margin],
    );
    const near = await create();
    await near.append([
      ["2", "2026-01-02", "b", "2026-01-02T00:00:00Z", "false"],
    ]);
    const finishing = near.finish("sql");
    let waiting = 0;
    for (let attempt = 0; attempt < 200 && waiting < 1; attempt++) {
      waiting = await waitingForCaps();
      if (waiting < 1) await delay(10);
    }
    expect(waiting).toBe(1);
    // Rolling back to its savepoint gave up its shared hold before it asked
    // for the exclusive one: the gate is the only holder.
    expect(
      (
        await gate.query<{ count: number }>(
          `select count(*)::int from pg_locks where locktype = 'advisory' and objid::bigint = (hashtext('metrics_book.query_result_caps')::bigint & 4294967295) and database=(select oid from pg_database where datname=current_database()) and granted and pid <> pg_backend_pid()`,
        )
      ).rows[0]?.count,
    ).toBe(0);
    await gate.query(
      `select pg_advisory_unlock_shared(hashtext('metrics_book.query_result_caps'))`,
    );
    const kept = await finishing;
    expect(
      (
        await admin.query("select id from query_result where id = $1", [
          kept.id,
        ])
      ).rowCount,
    ).toBe(1);
  } finally {
    await gate.query("select pg_advisory_unlock_all()");
    gate.release();
    await admin.query("delete from query_result");
  }
});

const capsWaiters = async (client: pg.PoolClient) =>
  (
    await client.query<{ count: number }>(
      `select count(*)::int from pg_locks where locktype = 'advisory' and objid::bigint = (hashtext('metrics_book.query_result_caps')::bigint & 4294967295) and database=(select oid from pg_database where datname=current_database()) and not granted`,
    )
  ).rows[0]?.count ?? 0;
const untilCapsWaiter = async (client: pg.PoolClient) => {
  for (let attempt = 0; attempt < 200; attempt++) {
    if ((await capsWaiters(client)) >= 1) return 1;
    await delay(10);
  }
  return 0;
};

it("publishes an anonymous answer only under the exclusive caps lock", async () => {
  const visitor: Principal = {
    kind: "anonymous",
    id: "anonymous",
    roles: [],
    attributes: {},
    via: "browser",
    client_id: null,
  };
  const gate = await admin.connect();
  try {
    await gate.query(
      "select pg_advisory_lock_shared(hashtext('metrics_book.query_result_caps'))",
    );
    const writer = await store.create(visitor, {
      dataset: "sales",
      aqlHash: "aql",
      columns,
    });
    await writer.append([
      ["1", "2026-01-01", "a", "2026-01-01T00:00:00Z", "true"],
    ]);
    const finishing = writer.finish("sql");
    expect(await untilCapsWaiter(gate)).toBe(1);
    await gate.query(
      "select pg_advisory_unlock_shared(hashtext('metrics_book.query_result_caps'))",
    );
    expect((await finishing).totalRows).toBe(1);
  } finally {
    await gate.query("select pg_advisory_unlock_all()");
    gate.release();
    await admin.query("delete from query_result");
  }
});

it("hands off an MCP answer inside the caps' margin and publishes it under the exclusive lock", async () => {
  const who = { ...owner, via: "mcp" as const };
  const gate = await admin.connect();
  try {
    const margin =
      Number(
        (await gate.query<{ max_connections: string }>("show max_connections"))
          .rows[0]?.max_connections,
      ) *
      256 *
      1024;
    await admin.query(
      `insert into query_result (id, principal_kind, principal_id, dataset, aql_hash, sql_hash, columns, total_rows, bytes, created_at, expires_at) values ($1, 'person', $2, 'sales', 'aql', 'sql', '[]', 0, $3, now() - interval '100 seconds', now() - interval '100 seconds' + interval '1 day')`,
      [randomUUID(), owner.id, 256 * 1024 * 1024 - margin],
    );
    await gate.query(
      "select pg_advisory_lock_shared(hashtext('metrics_book.query_result_caps'))",
    );
    const writer = await store.create(who, {
      dataset: "handoff",
      columns: columns.slice(0, 1),
      aqlHash: "a",
      firstPageSize: 2,
      allowHandoff: true,
    });
    await writer.append([["1"], ["2"], ["3"]]);
    const handed = await writer.finish("sql", { pool, pageSize: 2 });
    expect(handed.firstPage).toEqual([["1"], ["2"]]);
    // Its shared attempt was undone, so it waits for the exclusive lock
    // with its receipt still pending.
    expect(await untilCapsWaiter(gate)).toBe(1);
    await gate.query(
      "select pg_advisory_unlock_shared(hashtext('metrics_book.query_result_caps'))",
    );
    await waitForPublication(pool, handed.id, who);
    const csv = await store.csv(handed.id, who);
    expect(csv).toBeDefined();
  } finally {
    await gate.query("select pg_advisory_unlock_all()");
    gate.release();
    await admin.query("delete from query_result");
  }
});

it("returns authorization metadata before a lazy CSV and refuses an evicted body before its header", async () => {
  const writer = await create();
  await writer.append([["1"]]);
  const { id } = await writer.finish("sql");
  const page = await store.page(id, owner, { pageSize: 1 });
  expect(page?.dataset).toBe("sales");
  const csv = await store.csv(id, owner);
  expect(csv).toMatchObject({ dataset: "sales", columns, totalRows: 1 });
  expect(pool.idleCount).toBe(pool.totalCount);
  await admin.query("delete from query_result where id = $1", [id]);
  if (csv === undefined) throw new Error("Missing CSV metadata");
  await expect(csv.body[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(
    ServiceError,
  );
});

it("refuses duplicate sort keys cheaply and bounds cursor ordinals", async () => {
  const writer = await create();
  await writer.append([["1"], ["2"]]);
  const { id } = await writer.finish("sql");
  const acquired = vi.fn();
  pool.on("acquire", acquired);
  const query = vi.spyOn(pool, "query");
  try {
    await expect(
      store.page(id, owner, {
        pageSize: 1,
        sort: Array(2700).fill("amount:asc").join(","),
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: "invalid_sort",
      field: "sort",
    });
    // Ownership metadata is read once; invalid ordering never reads result rows.
    expect(query).not.toHaveBeenCalled();
    expect(acquired).toHaveBeenCalledTimes(1);
    expect(pool.idleCount).toBe(pool.totalCount);
  } finally {
    pool.removeListener("acquire", acquired);
    query.mockRestore();
  }
  const cursor = Buffer.from(
    JSON.stringify({ id, sort: "", last: 2_147_483_648 }),
  ).toString("base64url");
  await expect(
    store.page(id, owner, { pageSize: 1, cursor }),
  ).rejects.toBeInstanceOf(ServiceError);
});

it("returns malformed ids without acquiring or querying a connection", async () => {
  const disconnected = new pg.Pool({ connectionString: roleUrl("api_rw") });
  await disconnected.end();
  const isolated = createQueryResultStore(disconnected);
  for (const id of ["", "broken", "00000000-0000-0000-0000-00000000000z"]) {
    expect(await isolated.page(id, owner, { pageSize: 1 })).toBeUndefined();
    expect(await isolated.csv(id, owner)).toBeUndefined();
  }
});

it("bounds every row read by the finished total_rows", async () => {
  const writer = await create(columns.slice(0, 1));
  await writer.append([["1"], ["2"]]);
  const { id } = await writer.finish("sql");
  await admin.query("update query_result set total_rows = 1 where id = $1", [
    id,
  ]);
  expect((await store.page(id, owner, { pageSize: 100 }))?.rows).toEqual([
    ["1"],
  ]);
  const csv = await store.csv(id, owner);
  if (csv === undefined) throw new Error("Missing CSV");
  let text = "";
  for await (const chunk of csv.body) text += new TextDecoder().decode(chunk);
  expect(text).toBe("amount\r\n1\r\n");
});

it("admits one CSV per principal, leaves the other slot free and releases on cancellation", async () => {
  const writer = await create(columns.slice(0, 1));
  await writer.append([["1"]]);
  const { id } = await writer.finish("sql");
  const other = { ...owner, id: "other-csv-owner" };
  const next = await store.create(other, {
    dataset: "sales",
    aqlHash: "aql",
    columns: columns.slice(0, 1),
  });
  const secondId = (await next.finish("sql")).id;
  const one = await store.csv(id, owner),
    two = await store.csv(secondId, other);
  if (!one || !two) throw new Error("Missing CSV");
  const first = one.body[Symbol.asyncIterator](),
    second = two.body[Symbol.asyncIterator]();
  try {
    await first.next();
    await expect(store.csv(id, owner)).rejects.toMatchObject({
      code: "busy",
      field: "csv",
    });
    expect((await second.next()).done).toBe(false);
    expect(await store.csv(id, { ...owner, id: "another" })).toBeUndefined();
    await first.return?.();
    const available = await store.csv(id, owner);
    expect(available?.dataset).toBe("sales");
  } finally {
    await first.return?.();
    await second.return?.();
  }
});

it("aborts a stalled writer and returns its connection after engine timeout plus ten seconds", async () => {
  const dedicated = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    max: 1,
  });
  const isolated = createQueryResultStore(dedicated, 1);
  const writer = await isolated.create(owner, {
    dataset: "sales",
    aqlHash: "aql",
    columns,
  });
  await writer.append([["1"]]);
  try {
    const released = once(dedicated, "release").then(() => true);
    expect(await Promise.race([released, delay(11_000, false)])).toBe(true);
    expect(dedicated.idleCount).toBe(1);
    await expect(writer.finish("sql")).rejects.toThrow("closed");
  } finally {
    await writer.abort();
    await dedicated.end();
  }
});

it.each(["rollback", "page", "csv"] as const)(
  "destroys the client when a real Postgres %s response times out",
  async (operation) => {
    const destination = new URL(roleUrl("api_rw"));
    const upstreamPort = Number(destination.port);
    let upstream: Socket | undefined, frontend: Socket | undefined;
    const proxy = createServer((socket) => {
      frontend = socket;
      upstream = connect(upstreamPort, destination.hostname);
      socket.pipe(upstream).pipe(socket);
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const address = proxy.address();
    if (address === null || typeof address === "string")
      throw new Error("Missing proxy port");
    destination.port = String(address.port);
    const dedicated = new pg.Pool({
      connectionString: destination.href,
      max: 1,
      query_timeout: 2000,
    });
    const isolated = createQueryResultStore(dedicated);
    const writer =
      operation === "rollback"
        ? await isolated.create(owner, {
            dataset: "sales",
            aqlHash: "aql",
            columns,
          })
        : undefined;
    if (!writer) await dedicated.query("select 1");
    try {
      if (upstream === undefined)
        throw new Error("Missing Postgres connection");
      // Postgres executes the command, but a stalled network loses its response.
      upstream.pause();
      const work = writer
        ? writer.abort()
        : operation === "page"
          ? isolated.page(randomUUID(), owner, { pageSize: 1 })
          : isolated.csv(randomUUID(), owner);
      await expect(work).rejects.toThrow("Query read timeout");
      expect(dedicated.totalCount).toBe(0);
    } finally {
      await writer?.abort();
      await dedicated.end();
      upstream?.destroy();
      frontend?.destroy();
      await new Promise<void>((resolve, reject) =>
        proxy.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    }
  },
);

it("recovers CSV connections and admission after Postgres closes abandoned streams", async () => {
  const writer = await create(columns.slice(0, 1));
  await writer.append([["1"]]);
  const { id } = await writer.finish("sql");
  const dedicated = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    max: 4,
    application_name: "query_result_abandoned_csv",
  });
  const failures: Error[] = [];
  dedicated.on("error", (error) => {
    failures.push(error);
  });
  const isolated = createQueryResultStore(dedicated);
  const other = { ...owner, id: "abandoned-csv-other" };
  const next = await createQueryResultStore(pool).create(other, {
    dataset: "sales",
    aqlHash: "aql",
    columns: columns.slice(0, 1),
  });
  const otherId = (await next.finish("sql")).id;
  const one = await isolated.csv(id, owner),
    two = await isolated.csv(otherId, other);
  if (!one || !two) throw new Error("Missing CSV");
  const first = one.body[Symbol.asyncIterator](),
    second = two.body[Symbol.asyncIterator]();
  try {
    await first.next();
    await second.next();
    const recovered = new Promise<boolean>((resolve) => {
      dedicated.on("remove", () => {
        if (dedicated.totalCount === 0) resolve(true);
      });
    });
    // The server closes idle transactions this way too; no consumer advances either iterator.
    await pool.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'query_result_abandoned_csv'",
    );
    expect(await Promise.race([recovered, delay(1000, false)])).toBe(true);
    expect(failures).toHaveLength(2);
    expect((await isolated.csv(id, owner))?.dataset).toBe("sales");
  } finally {
    for (const iterator of [first, second]) {
      try {
        await iterator.return?.();
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
      }
    }
    await dedicated.end();
  }
});

it("keeps a multi-batch append active while an insert outlasts the idle timer", async () => {
  const gate = await admin.connect();
  const dedicated = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    max: 1,
  });
  const isolated = createQueryResultStore(dedicated, 1);
  const writer = await isolated.create(owner, {
    dataset: "sales",
    aqlHash: "aql",
    columns,
  });
  try {
    await gate.query("begin");
    await gate.query("lock table query_result_row in share mode");
    const appending = writer.append(Array.from({ length: 501 }, () => ["1"]));
    await delay(10_250);
    await gate.query("rollback");
    await appending;
    const result = await writer.finish("sql");
    expect(result.totalRows).toBe(501);
    expect(
      (await isolated.page(result.id, owner, { pageSize: 1000 }))?.rows,
    ).toHaveLength(501);
  } finally {
    await gate.query("rollback");
    gate.release();
    await writer.abort();
    await dedicated.end();
  }
});

it("stops the append loop before another batch after abort", async () => {
  const gate = await admin.connect();
  const writer = await create();
  try {
    await gate.query("begin");
    await gate.query("lock table query_result_row in share mode");
    const outcome = writer
      .append(Array.from({ length: 501 }, () => ["1"]))
      .then(
        () => null,
        (error: unknown) => error,
      );
    const aborting = writer.abort();
    await gate.query("rollback");
    await aborting;
    expect(await outcome).toMatchObject({
      message: "The result writer is closed",
    });
  } finally {
    await gate.query("rollback");
    gate.release();
    await writer.abort();
  }
});

it("refuses a second concurrent CSV on its first read before any byte", async () => {
  const writer = await create(columns.slice(0, 1));
  await writer.append([["1"]]);
  const { id } = await writer.finish("sql");
  const downloads = await Promise.all(
    Array.from({ length: 2 }, () => store.csv(id, owner)),
  );
  const iterators = downloads.map((download) => {
    if (!download) throw new Error("Missing CSV");
    return download.body[Symbol.asyncIterator]();
  });
  const [first, second] = iterators;
  if (!first || !second) throw new Error("Missing iterator");
  try {
    expect((await first.next()).done).toBe(false);
    await expect(second.next()).rejects.toMatchObject({
      status: 429,
      code: "busy",
      retryAfter: 1,
    });
  } finally {
    for (const iterator of iterators) await iterator.return?.();
  }
});

it("maps an exhausted result pool to a retryable unavailable refusal", async () => {
  const writer = await create();
  const { id } = await writer.finish("sql");
  const dedicated = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    max: 1,
  });
  const held = await dedicated.connect();
  // The bound concerns exhaustion, not the host's initial connection setup.
  dedicated.options.connectionTimeoutMillis = 25;
  const isolated = createQueryResultStore(dedicated);
  try {
    for (const call of [
      () =>
        isolated.create(owner, { dataset: "sales", aqlHash: "aql", columns }),
      () => isolated.page(id, owner, { pageSize: 1 }),
      () => isolated.csv(id, owner),
    ])
      await expect(call()).rejects.toMatchObject({
        status: 503,
        code: "unavailable",
        retryAfter: 1,
      });
  } finally {
    held.release();
    await dedicated.end();
  }
});
