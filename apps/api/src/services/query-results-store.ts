import { reservePublication } from "./query-publication.js";
import { demoRefusal, demoResultTooLarge } from "../http/anonymous-limits.js";
import { ANONYMOUS_LIMITS } from "../config.js";
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Pool, QueryResultRow } from "pg";
import { ServiceError } from "./service-error.js";
import type { ServiceCode } from "./codes.js";
import { z } from "zod";
import type { Principal } from "../access/principal.js";
import { validateQueryRows } from "../semantic/parse.js";
import type { StoredMasking } from "./query-masking.js";

export interface ResultColumn {
  name: string;
  type: "number" | "string" | "date" | "timestamp" | "boolean";
}
type Cell = string | boolean | null;
export interface ResultWriter {
  append(rows: readonly (readonly Cell[])[]): Promise<void>;
  finish(
    sqlHash: string,
    handoff?: { pool: Pool; pageSize: number; sort?: string },
  ): Promise<{
    id: string;
    totalRows: number;
    bytes: number;
    firstPage?: Cell[][];
    ordinals?: number[];
    pending?: true;
  }>;
  abort(): Promise<void>;
  /**
   * Settles once the writer holds no result connection: at once unless its
   * answer publishes in the background, then when that publication commits
   * or rolls back. Never rejects.
   */
  settled(): Promise<void>;
}
export interface ResultPage {
  dataset: string;
  columns: ResultColumn[];
  rows: Cell[][];
  totalRows: number;
  nextCursor: string | null;
}
export interface ResultCsv {
  dataset: string;
  columns: ResultColumn[];
  totalRows: number;
  /** Read the first chunk to acquire admission or throw busy before sending a status. */
  body: AsyncIterable<Uint8Array>;
}
export interface QueryResultStore {
  create(
    owner: Principal,
    meta: {
      dataset: string;
      aqlHash: string;
      columns: ResultColumn[];
      /** Retain the first unsorted page until its rows commit. */
      firstPageSize?: number;
      /**
       * The answer may be published in the background (finish's handoff): an
       * MCP query's or a signed-in page read's. Its writer sends its inserts
       * without waiting for each.
       */
      allowHandoff?: boolean;
      rowScope?: string | null;
      /**
       * The masking decision kept with the answer, read when it is finished:
       * which tags it shows in the clear and which masked. Every read decides
       * the tags again for its reader. Null when the catalog carried no tag.
       */
      masking?: () => StoredMasking | null;
    },
  ): Promise<ResultWriter>;
  page(
    id: string,
    owner: Principal,
    input: { cursor?: string; pageSize: number; sort?: string },
  ): Promise<ResultPage | undefined>;
  csv(id: string, owner: Principal): Promise<ResultCsv | undefined>;
  /**
   * What the rows of one published result come to, by the number column
   * `value` and the column `key` that names a row. Undefined when the owner
   * has no such result.
   */
  tally?(
    id: string,
    owner: Principal,
    columns: { value: string; key: string },
  ): Promise<ResultTally | undefined>;
}

/** Numbers as text with every digit, null where no row has a value. */
export type ResultTally = {
  rows: number;
  /** How many different keys the rows have: fewer than rows, and one repeats. */
  keys: number;
  sum: string | null;
  /** The sum of the values without their signs. */
  size: string | null;
  average: string | null;
  median: string | null;
  lowest: string | null;
  highest: string | null;
};

// One arriving answer and one owner's live answers share this storage allowance.
const OWNER_BYTES = 256 * 1024 * 1024;
// The shared app database must retain room for the rest of the stack.
const DEPLOYMENT_BYTES = 2 * 1024 * 1024 * 1024;
// An answer this small publishes under the caps lock's shared mode, beside
// others, while both caps keep a margin of this much per Postgres connection;
// an answer that would come closer publishes alone under the exclusive lock.
// Why no cap is exceeded: of the shared answers live at any moment, the one
// whose check ran last saw every one committed before it, and the rest held
// a connection and the lock at that check, so they fit the margin; no
// exclusive writer commits while they hold the lock. That holds only while
// a transaction publishes one answer, holds the lock to its commit, checks
// after taking it, no prepared transaction publishes, and nothing else adds
// to the caps without the lock.
const SHARED_PUBLISH_MAX_BYTES = 256 * 1024;
// Bound inserts and cursor fetches independently of the upstream batch size.
const BATCH_ROWS = 500;
// Allow one small MCP insert to overlap the next warehouse batch.
const MCP_IN_FLIGHT_BYTES = 64 * 1024;
// A page read's writer sends inserts while the warehouse streams and holds at
// most this much of them unanswered: the stream waits only past it.
const PIPELINE_BYTES = 8 * 1024 * 1024;
// Bound a page independently of the full stored answer.
const MAX_PAGE = 1000;
export const PAGE_MAX_BYTES = 2 * 1024 * 1024;
// A page can stage up to eight first pages across this API process. Once
// all slots are occupied, another query uses its normal Postgres writer.
let stagedPages = 0;
const MAX_STAGED_PAGES = 8;

export function stageInlinePage(pageSize: number, maxBytes: number) {
  if (
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > MAX_PAGE ||
    stagedPages >= MAX_STAGED_PAGES
  )
    return undefined;
  stagedPages++;
  let held: Cell[][] | undefined = [];
  let bytes = 0;
  let pageBytes = 0;
  return {
    append(rows: readonly (readonly Cell[])[]) {
      if (!held || held.length + rows.length > pageSize) return false;
      let added = 0,
        pageAdded = 0;
      for (const row of rows) {
        // JSONB rejects NUL and malformed UTF-16. Keep that validation for
        // these exceptional rows by sending the batch through the writer.
        if (
          row.some(
            (cell) =>
              typeof cell === "string" &&
              (cell.includes("\0") || !cell.isWellFormed()),
          )
        )
          return false;
        const size = Buffer.byteLength(JSON.stringify(row));
        added += size;
        // The stored JSONB page counts the space after each cell separator.
        pageAdded += size + Math.max(0, row.length - 1);
        if (bytes + added > maxBytes || pageBytes + pageAdded > PAGE_MAX_BYTES)
          return false;
      }
      for (const row of rows) held.push([...row]);
      bytes += added;
      pageBytes += pageAdded;
      return true;
    },
    take() {
      if (!held) throw new Error("The inline page was already released");
      const completePage = held;
      held = undefined;
      stagedPages--;
      return { id: null, totalRows: completePage.length, bytes, completePage };
    },
  };
}

/**
 * For a caller that takes its rows as they arrive (`keepRows`): they are
 * counted for the audit, and neither held nor stored. So such a read takes no
 * slot of the pages above and no result connection.
 */
export function countedPage(): NonNullable<ReturnType<typeof stageInlinePage>> {
  let totalRows = 0;
  return {
    append(rows) {
      totalRows += rows.length;
      return true;
    },
    take: () => ({ id: null, totalRows, bytes: 0, completePage: [] }),
  };
}

const CSV_CHUNK_BYTES = 4 * 1024 * 1024;
// Finished answers remain available for the database-enforced retention period.
const TTL = 24 * 60 * 60;
// Give the engine deadline ten seconds to close its writer after an interrupted run.
const WRITER_GRACE_MS = 10_000;
// A principal cannot occupy every result connection with slow downloads.
const MAX_CSV = 1;
const RETRY_AFTER = 1;
const cursorSchema = z.object({
  id: z.uuid(),
  sort: z.string(),
  last: z.number().int().nonnegative().max(2_147_483_647),
});
const SORT_CAST: Record<ResultColumn["type"], (value: SQL) => SQL> = {
  number: (value) => sql`${value}::numeric`,
  date: (value) => sql`${value}::date`,
  timestamp: (value) => sql`${value}::timestamptz`,
  boolean: (value) => sql`${value}::boolean`,
  string: (value) => sql`${value} collate "C"`,
};
const dialect = new PgDialect();
export function resultCursor(id: string, sort: string, last: number): string {
  return Buffer.from(JSON.stringify({ id, sort, last })).toString("base64url");
}

function resultOrdering(columns: ResultColumn[], sort: string) {
  const used = new Set<string>();
  const ordering: {
    expression: SQL;
    anchor: SQL;
    descending: boolean;
  }[] = [];
  for (const part of sort === "" ? [] : sort.split(",")) {
    const [name, direction, extra] = part.split(":");
    const index = columns.findIndex((column) => column.name === name);
    const column = columns[index];
    if (
      column === undefined ||
      used.has(column.name) ||
      extra !== undefined ||
      (direction !== "asc" && direction !== "desc")
    )
      throw refusal(
        "invalid_sort",
        "sort",
        sort,
        "Sort names columns with asc or desc",
        `Use ${columns.map((column) => `${column.name}:asc`).join(",")}.`,
      );
    used.add(column.name);
    const value = sql`(cells ->> ${index}::int)`;
    const expression = SORT_CAST[column.type](value);
    ordering.push({
      expression,
      anchor: SORT_CAST[column.type](sql`(anchor.cells ->> ${index}::int)`),
      descending: direction === "desc",
    });
  }
  ordering.push({
    expression: sql`ordinal`,
    anchor: sql`anchor.ordinal`,
    descending: false,
  });
  return ordering;
}

// Postgres sends each returned row as a DataRow message: a type byte, the
// message length and the field count, then a length and the text of each
// field. A boolean's text is one byte, t or f.
const DATA_ROW_BYTES = 1 + 4 + 2;
const FIELD_BYTES = 4;
// One extended-protocol read also brings, once: ParseComplete and
// BindComplete (five bytes each), a RowDescription naming each field with
// 18 bytes of type data, CommandComplete ("SELECT n") and ReadyForQuery.
const readBytes = (fields: readonly string[], rows: number) =>
  5 +
  5 +
  fields.reduce(
    (bytes, field) => bytes + Buffer.byteLength(field) + 1 + 18,
    1 + 4 + 2,
  ) +
  (1 + 4 + Buffer.byteLength(`SELECT ${String(rows)}`) + 1) +
  6;
// Apply the byte cut in Postgres before any row JSON reaches the API process.
// `bytes` is what a read may bring back, framing included; `rowBytes` is each
// row's serialized size beyond the text of its cells and ordinal.
const boundedRows = (
  where: SQL,
  order: SQL[],
  rows: number,
  bytes: number | SQL,
  rowBytes: number | SQL,
) => sql`
  select cells, ordinal, position, available > position as more from (
    select cells, ordinal, row_number() over page_order as position,
      sum(octet_length(cells::text) + octet_length(ordinal::text)) over page_order
        + row_number() over page_order * (${rowBytes})::bigint as bytes,
      count(*) over () as available
    from (select cells, ordinal from query_result_row where ${where}
      order by ${sql.join(order, sql`, `)} limit ${rows + 1}) candidates
    window page_order as (order by ${sql.join(order, sql`, `)} rows unbounded preceding)
  ) sized where (bytes <= (${bytes})::bigint or position = 1) and position <= ${rows} order by position`;
// What one read of boundedRows itself brings back: its four fields, with the
// position's text at most as long as the row limit's.
const BOUNDED_FIELDS = ["cells", "ordinal", "position", "more"];
const boundedRowBytes = (rows: number) =>
  DATA_ROW_BYTES + 4 * FIELD_BYTES + String(rows).length + 1;

const refusal = (
  code: ServiceCode,
  field: string,
  value: string | number,
  rule: string,
  suggestion: string,
) =>
  new ServiceError(400, code, `${rule}. ${suggestion}`, undefined, {
    field,
    value,
    rule,
    suggestion,
  });

type Stored = {
  dataset: string;
  columns: ResultColumn[];
  total_rows: number;
  bytes: number;
};
const FIND = `select dataset, columns, total_rows, bytes::float8 as bytes from query_result where id = $1 and principal_kind = $2 and principal_id = $3 and expires_at > now() and publication_xid is null`;
const FIND_FIELDS = ["dataset", "columns", "total_rows", "bytes"];
// FIND's one row, sized from the same stored row the page query joins.
const FIND_ROW_BYTES = sql`(${DATA_ROW_BYTES + 4 * FIELD_BYTES} + octet_length(parent.dataset) + octet_length(parent.columns::text) + octet_length(parent.total_rows::text) + octet_length(parent.bytes::float8::text))`;
const PAGE_FIELDS = ["dataset", "total_rows", "cells", "ordinal", "more"];
export const csvLine = (cells: readonly Cell[], columns?: ResultColumn[]) =>
  cells
    .map((cell, index) => {
      let value = cell === null ? "" : String(cell);
      if (
        typeof cell === "string" &&
        (columns?.[index]?.type ?? "string") === "string" &&
        /^[=+\-@\t\r]/.test(value)
      )
        value = "'" + value;
      return /[",\r\n]/.test(value)
        ? `"${value.replaceAll('"', '""')}"`
        : value;
    })
    .join(",") + "\r\n";

export function createQueryResultStore(
  pool: Pool,
  engineTimeoutMs = 30_000,
): QueryResultStore {
  const streams = new Map<string, number>();
  async function acquire(readOnly?: boolean, allowHandoff = false) {
    let xid: string | undefined;
    const client = await pool.connect().catch((cause: unknown) => {
      throw new ServiceError(
        503,
        "unavailable",
        "The result database is unavailable. Retry shortly.",
        RETRY_AFTER,
        { cause, suggestion: "Retry after one second." },
      );
    });
    let released = false;
    let failed: (() => void) | undefined;
    const report = (error: Error) => {
      release(error);
      failed?.();
      pool.emit("error", error);
    };
    client.on("error", report);
    const release = (error?: Error | boolean) => {
      if (released) return;
      released = true;
      client.removeListener("error", report);
      client.release(error);
    };
    const rollback = async () => {
      if (released) return;
      try {
        await client.query("rollback");
      } catch (error) {
        release(true);
        throw error;
      }
      release();
    };
    if (readOnly !== undefined) {
      try {
        await client.query(
          readOnly
            ? "begin isolation level repeatable read read only"
            : "begin",
        );
        if (allowHandoff) {
          const started = await client.query<{ xid: string }>(
            "select pg_current_xact_id()::text as xid, set_config('client_connection_check_interval','250ms',true), set_config('idle_in_transaction_session_timeout','60s',true)",
          );
          xid = started.rows[0]?.xid;
        } else {
          await client.query(
            "set local idle_in_transaction_session_timeout = '60s'",
          );
        }
      } catch (error) {
        await rollback();
        throw error;
      }
    }
    return {
      client,
      xid,
      release,
      rollback,
      onFailure: (handler: () => void) => {
        failed = handler;
      },
      commit: async () => {
        await client.query("commit");
        release();
      },
    };
  }
  // A handed-off writer keeps its connection after its answer leaves, while
  // its reader goes on to the next query: only while two more stay free, one
  // for that next stored answer and one for every other reader's.
  const sparesTwo = () =>
    pool.waitingCount === 0 &&
    pool.idleCount + pool.options.max - pool.totalCount >= 2;
  async function read<Row extends QueryResultRow>(
    text: string,
    values: unknown[],
  ) {
    const lease = await acquire();
    try {
      return await lease.client.query<Row>(text, values);
    } catch (error) {
      lease.release(true);
      throw error;
    } finally {
      lease.release();
    }
  }
  return {
    async create(owner, meta) {
      const mayHandOff =
        owner.kind !== "anonymous" && meta.allowHandoff === true;
      const lease = await acquire(false, mayHandOff);
      const { client, xid } = lease;
      const id = randomUUID();
      let totalRows = 0,
        bytes = 0,
        closed = false;
      const pageSize = meta.firstPageSize ?? 0;
      let firstPage: Cell[][] | undefined =
        Number.isInteger(pageSize) && pageSize > 0 && pageSize <= MAX_PAGE
          ? []
          : undefined;
      let pageBytes = 0;
      // A writer that may publish in the background (an MCP query's, a page
      // read's) sends its inserts without waiting for each: an MCP writer one
      // small insert at a time, a page read's up to PIPELINE_BYTES. Postgres
      // runs them in order on this one transaction; the first failure fails
      // the answer, at the next append or at finish.
      const inFlightLimit =
        owner.kind === "anonymous"
          ? 0
          : owner.via === "mcp"
            ? MCP_IN_FLIGHT_BYTES
            : mayHandOff
              ? PIPELINE_BYTES
              : 0;
      const inFlight: {
        done: Promise<{ error: unknown } | undefined>;
        bytes: number;
      }[] = [];
      let inFlightBytes = 0;
      const settleOldest = async () => {
        const oldest = inFlight.shift();
        if (oldest === undefined) return;
        inFlightBytes -= oldest.bytes;
        const outcome = await oldest.done;
        if (outcome) throw outcome.error;
      };
      const drain = async () => {
        while (inFlight.length > 0) await settleOldest();
      };
      const settled = () =>
        Promise.all(inFlight.map((write) => write.done)).then(() => {
          inFlight.length = 0;
          inFlightBytes = 0;
        });
      let publication: Promise<void> | undefined;
      let timer: ReturnType<typeof setTimeout>;
      const abort = async () => {
        if (publication) return publication;
        if (closed) return;
        closed = true;
        firstPage = undefined;
        clearTimeout(timer);
        await settled();
        await lease.rollback();
      };
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          void abort().catch((error: unknown) => {
            pool.emit("error", error);
          });
        }, engineTimeoutMs + WRITER_GRACE_MS);
        timer.unref();
      };
      arm();
      const active = () => {
        if (closed) throw new Error("The result writer is closed");
      };
      return {
        abort,
        async settled() {
          await publication;
        },
        async append(rows) {
          active();
          clearTimeout(timer);
          try {
            for (let offset = 0; offset < rows.length; offset += BATCH_ROWS) {
              // An MCP writer keeps one insert in flight at most.
              if (owner.kind !== "anonymous" && owner.via === "mcp")
                await drain();
              active();
              const batch = rows.slice(offset, offset + BATCH_ROWS);
              const added = batch.reduce((count, row) => {
                const size = Buffer.byteLength(JSON.stringify(row));
                if (
                  owner.kind === "anonymous" &&
                  bytes + count + size > ANONYMOUS_LIMITS.answerBytes
                )
                  throw demoResultTooLarge(bytes + count + size);
                const rowBytes = size + Math.max(0, row.length - 1);
                if (rowBytes > PAGE_MAX_BYTES)
                  throw refusal(
                    "answer_too_large",
                    "limit",
                    rowBytes,
                    "A row fits within 2 MiB",
                    "Select narrower columns or aggregate.",
                  );
                if (
                  firstPage !== undefined &&
                  firstPage.length < pageSize &&
                  pageBytes <= PAGE_MAX_BYTES
                ) {
                  pageBytes += rowBytes;
                  if (pageBytes <= PAGE_MAX_BYTES) firstPage.push([...row]);
                }
                return count + size;
              }, 0);
              if (bytes + added > OWNER_BYTES)
                throw refusal(
                  "answer_too_large",
                  "limit",
                  bytes + added,
                  `An answer fits within ${String(OWNER_BYTES)} bytes`,
                  "Lower limit or aggregate the query.",
                );
              const wire = added + batch.length + 1;
              const overlaps =
                wire <= inFlightLimit &&
                !batch.some((row) =>
                  row.some(
                    (cell) =>
                      typeof cell === "string" &&
                      (cell.includes("\0") || !cell.isWellFormed()),
                  ),
                );
              // Room for this insert: the oldest are answered first. A batch
              // that cannot overlap waits for every insert before it.
              while (
                inFlight.length > 0 &&
                (!overlaps || inFlightBytes + wire > inFlightLimit)
              )
                await settleOldest();
              active();
              // Migration 0016 defers the composite foreign key until finish publishes metadata.
              const write = client.query(
                `insert into query_result_row (result_id,ordinal,cells,principal_kind,principal_id) select $1::uuid, $2::int + ordinal::int - 1, cells, $4, $5 from jsonb_array_elements($3::jsonb) with ordinality as batch(cells, ordinal)`,
                [id, totalRows, JSON.stringify(batch), owner.kind, owner.id],
              );
              if (overlaps) {
                inFlight.push({
                  done: write.then(
                    () => undefined,
                    (error: unknown) => ({ error }),
                  ),
                  bytes: wire,
                });
                inFlightBytes += wire;
              } else {
                await write;
              }
              totalRows += batch.length;
              bytes += added;
            }
            active();
            arm();
          } catch (error) {
            await abort();
            throw error;
          }
        },
        async finish(sqlHash, handoff) {
          active();
          clearTimeout(timer);
          try {
            const masking = meta.masking?.() ?? null;
            const ownerCap =
              owner.kind === "anonymous"
                ? ANONYMOUS_LIMITS.resultBytes
                : OWNER_BYTES;
            const metaArgs = [
              id,
              owner.kind,
              owner.id,
              meta.dataset,
              meta.aqlHash,
              sqlHash,
              JSON.stringify(meta.columns),
              totalRows,
              bytes,
              owner.kind === "anonymous" ? ANONYMOUS_LIMITS.resultSeconds : TTL,
              owner.page_export?.id ?? null,
              meta.rowScope ?? null,
              masking === null ? null : JSON.stringify(masking),
            ];
            const insert = `insert into query_result (id,principal_kind,principal_id,dataset,aql_hash,sql_hash,columns,total_rows,bytes,expires_at,page_export_id,row_scope,masking,publication_xid)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,case when $14::xid8 is null then now() + make_interval(secs => $10) else '-infinity'::timestamptz end,$11,$12,$13,$14)`;
            let reserved = false;
            let ordinals: number[] | undefined;
            if (
              handoff &&
              xid &&
              (firstPage !== undefined || handoff.sort) &&
              sparesTwo()
            ) {
              if (handoff.sort) {
                await drain();
                active();
                const order = resultOrdering(meta.columns, handoff.sort).map(
                  (key) =>
                    key.descending
                      ? sql`${key.expression} desc nulls last`
                      : sql`${key.expression} asc nulls last`,
                );
                const query = dialect.sqlToQuery(
                  boundedRows(
                    sql`result_id = ${id} and ordinal < ${totalRows}`,
                    order,
                    handoff.pageSize,
                    PAGE_MAX_BYTES -
                      readBytes(BOUNDED_FIELDS, handoff.pageSize),
                    boundedRowBytes(handoff.pageSize),
                  ),
                );
                const sorted = await client.query<{
                  cells: Cell[];
                  ordinal: number;
                }>(query.sql, query.params);
                firstPage = sorted.rows.map((row) => row.cells);
                ordinals = sorted.rows.map((row) => row.ordinal);
              }
              reserved = await reservePublication(
                handoff.pool,
                owner,
                bytes,
                2 * OWNER_BYTES,
                insert,
                [...metaArgs, xid],
              );
            }
            const result = {
              id,
              totalRows,
              bytes,
              ...(firstPage && { firstPage }),
              ...(ordinals && { ordinals }),
            };
            firstPage = undefined;
            // Mark or insert the answer and say whether both caps, less
            // the margin, still hold it.
            const place = async (margin: string) => {
              if (reserved) {
                const marked = await client.query<{ ready: boolean }>(
                  "select publish_query_result($1) as ready",
                  [id],
                );
                if (!marked.rows[0]?.ready)
                  throw new Error("Result handoff expired or was removed");
              }
              const published = reserved
                ? await client.query<{ within_caps: boolean }>(
                    `select coalesce(sum(bytes) filter(where principal_kind=$1 and principal_id=$2),0) <= $3${margin}
                    and coalesce(sum(bytes),0) <= $4${margin} as within_caps from query_result where expires_at>now() and publication_xid is null`,
                    [owner.kind, owner.id, ownerCap, DEPLOYMENT_BYTES],
                  )
                : await client.query<{ within_caps: boolean }>(
                    `${insert} returning (select coalesce(sum(bytes) filter(where principal_kind=$2 and principal_id=$3),0)+$9 <= $15${margin}
                      and coalesce(sum(bytes),0)+$9 <= $16${margin} from query_result where expires_at>now() and publication_xid is null) as within_caps`,
                    [...metaArgs, null, ownerCap, DEPLOYMENT_BYTES],
                  );
              if (published.rowCount !== 1)
                throw new Error("Result handoff expired or was removed");
              return published.rows[0]?.within_caps === true;
            };
            const publish = async () => {
              await drain();
              active();
              if (reserved)
                await client.query("set local statement_timeout='12s'");
              if (
                owner.kind !== "anonymous" &&
                bytes <= SHARED_PUBLISH_MAX_BYTES
              ) {
                // Rolling back to the savepoint undoes the write and frees
                // the shared lock, so the exclusive path starts clean.
                await client.query("savepoint caps_shared");
                await client.query(
                  "select pg_advisory_xact_lock_shared(hashtext('metrics_book.query_result_caps'))",
                );
                if (
                  await place(
                    ` - current_setting('max_connections')::bigint * ${String(SHARED_PUBLISH_MAX_BYTES)}`,
                  )
                ) {
                  await lease.commit();
                  closed = true;
                  return;
                }
                await client.query("rollback to savepoint caps_shared");
              }
              await client.query(
                "select pg_advisory_xact_lock(hashtext('metrics_book.query_result_caps'))",
              );
              const withinCaps = await place("");
              if (owner.kind === "anonymous")
                await client.query(
                  "delete from query_result where principal_kind='anonymous' and expires_at <= now()",
                );
              if (!withinCaps) {
                await client.query(
                  `delete from query_result where id in (
              select id from (select id, sum(bytes) over (order by (id = $4) desc, created_at desc, id desc) as held
                from query_result where principal_kind = $1 and principal_id = $2 and expires_at > now() and publication_xid is null) live where held > $3)`,
                  [owner.kind, owner.id, ownerCap, id],
                );
                await client.query(
                  `delete from query_result where id in (
              select id from (select id, coalesce(sum(bytes) over (order by (principal_kind = $1 and principal_id = $2) desc, created_at, id
                rows between unbounded preceding and 1 preceding), 0) as preceding
                from query_result where id <> $4 and expires_at > now() and publication_xid is null) owned
              where preceding < (select coalesce(sum(bytes), 0) - $3 from query_result where expires_at > now() and publication_xid is null))`,
                  [owner.kind, owner.id, DEPLOYMENT_BYTES, id],
                );
              }
              await lease.commit();
              closed = true;
            };
            if (reserved) {
              // pg_xact_status records rollback even if this process disappears.
              publication = publish()
                .catch(async () => {
                  closed = true;
                  await lease.rollback();
                })
                .catch((error: unknown) => {
                  pool.emit("error", error);
                });
              return { ...result, pending: true };
            }
            await publish();
            return result;
          } catch (error) {
            await abort();
            throw error;
          }
        },
      };
    },
    async tally(id, owner, { value, key }) {
      if (!z.uuid().safeParse(id).success) return undefined;
      const [stored] = (await read<Stored>(FIND, [id, owner.kind, owner.id]))
        .rows;
      const at = (name: string) =>
        stored?.columns.findIndex((column) => column.name === name) ?? -1;
      if (stored === undefined || at(value) < 0 || at(key) < 0)
        return undefined;
      const [tally] = (
        await read<ResultTally>(
          `select count(*)::int as rows, count(distinct coalesce(key, ''))::int as keys,
                  sum(value)::text as sum, sum(abs(value))::text as size, avg(value)::text as average,
                  percentile_cont(0.5) within group (order by value::float8)::text as median,
                  min(value)::text as lowest, max(value)::text as highest
             from (select (r.cells ->> $4::int)::numeric as value, r.cells ->> $5::int as key
                     from query_result parent
                     join query_result_row r on r.result_id = parent.id and r.ordinal < parent.total_rows
                    where parent.id = $1 and parent.principal_kind = $2 and parent.principal_id = $3
                      and parent.expires_at > now()) listed`,
          [id, owner.kind, owner.id, at(value), at(key)],
        )
      ).rows;
      return tally;
    },
    async page(id, owner, input) {
      if (!z.uuid().safeParse(id).success) return undefined;
      const [stored] = (await read<Stored>(FIND, [id, owner.kind, owner.id]))
        .rows;
      if (stored === undefined) return undefined;
      const columns = stored.columns;
      if (
        !Number.isInteger(input.pageSize) ||
        input.pageSize < 1 ||
        input.pageSize > MAX_PAGE
      )
        throw refusal(
          "invalid_limit",
          "page_size",
          input.pageSize,
          `Page size is between 1 and ${String(MAX_PAGE)}`,
          "Use page_size 100.",
        );
      const sort = input.sort ?? "";
      const ordering = resultOrdering(columns, sort);
      let after = sql`true`;
      let anchorJoin = sql``;
      let anchorBytes = 0;
      if (input.cursor !== undefined) {
        const invalid = () =>
          refusal(
            "invalid_cursor",
            "cursor",
            input.cursor ?? "",
            "Cursor belongs to this result and sort",
            "Start again without cursor.",
          );
        let cursor: z.infer<typeof cursorSchema>;
        try {
          cursor = cursorSchema.parse(
            JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")),
          );
        } catch {
          throw invalid();
        }
        if (cursor.id !== id || cursor.sort !== sort) throw invalid();
        const [anchor] = (
          await read<{ ordinal: number | null }>(
            "select stored_row.ordinal from query_result parent left join query_result_row stored_row on stored_row.result_id = parent.id and stored_row.ordinal = $4 and stored_row.ordinal < parent.total_rows where parent.id = $1 and parent.principal_kind = $2 and parent.principal_id = $3 and parent.expires_at > now()",
            [id, owner.kind, owner.id, cursor.last],
          )
        ).rows;
        if (anchor === undefined) return undefined;
        if (anchor.ordinal === null) throw invalid();
        anchorBytes =
          readBytes(["ordinal"], 1) +
          DATA_ROW_BYTES +
          FIELD_BYTES +
          String(anchor.ordinal).length;
        anchorJoin = sql`join query_result_row anchor on anchor.result_id = parent.id and anchor.ordinal = ${cursor.last}`;
        const equal: SQL[] = [],
          greater: SQL[] = [];
        for (const key of ordering) {
          const value = key.anchor;
          const comparison = key.descending
            ? sql`${key.expression} < ${value}`
            : sql`${key.expression} > ${value}`;
          greater.push(
            sql`(${sql.join([...equal, sql`(${value} is not null and (${comparison} or ${key.expression} is null))`], sql` and `)})`,
          );
          equal.push(sql`${key.expression} is not distinct from ${value}`);
        }
        after = sql`(${sql.join(greater, sql` or `)})`;
      }
      const order = ordering.map((key) =>
        key.descending
          ? sql`${key.expression} desc nulls last`
          : sql`${key.expression} asc nulls last`,
      );
      // The page read, FIND and the anchor read share PAGE_MAX_BYTES, counted
      // as Postgres serializes them: each read's fixed messages, FIND's row
      // and the anchor's row once, and every page row with its framing. Each
      // page row repeats the dataset and total row count.
      const budget = sql`${
        PAGE_MAX_BYTES -
        readBytes(FIND_FIELDS, 1) -
        anchorBytes -
        readBytes(PAGE_FIELDS, input.pageSize)
      } - ${FIND_ROW_BYTES}`;
      const rowBytes = sql`${
        DATA_ROW_BYTES + PAGE_FIELDS.length * FIELD_BYTES + 1
      } + octet_length(parent.dataset) + octet_length(parent.total_rows::text)`;
      const query = dialect.sqlToQuery(
        sql`select parent.dataset, parent.total_rows, page.cells, page.ordinal, page.more
            from query_result parent ${anchorJoin} left join lateral (
              ${boundedRows(sql`result_id = parent.id and ordinal < parent.total_rows and ${after}`, order, input.pageSize, budget, rowBytes)}
            ) page on true where parent.id = ${id} and parent.principal_kind = ${owner.kind}
              and parent.principal_id = ${owner.id} and parent.expires_at > now() order by page.position`,
      );
      const result = await read<
        Omit<Stored, "columns"> &
          (
            | { cells: Cell[]; ordinal: number; more: boolean }
            | { cells: null; ordinal: null; more: null }
          )
      >(query.sql, query.params);
      const [current] = result.rows;
      if (current === undefined) return undefined;
      const rows = result.rows.flatMap((row) =>
        row.ordinal === null ? [] : [row],
      );
      const last = rows.at(-1);
      return {
        dataset: current.dataset,
        columns,
        rows: rows.map((row) => row.cells),
        totalRows: current.total_rows,
        nextCursor: last?.more ? resultCursor(id, sort, last.ordinal) : null,
      };
    },
    async csv(id, owner) {
      if (!z.uuid().safeParse(id).success) return undefined;
      const [metadata] = (await read<Stored>(FIND, [id, owner.kind, owner.id]))
        .rows;
      if (metadata === undefined) return undefined;
      if (
        owner.kind === "anonymous" &&
        metadata.bytes +
          Buffer.byteLength(
            csvLine(metadata.columns.map((column) => column.name)),
          ) >
          ANONYMOUS_LIMITS.csvBytes
      )
        throw demoResultTooLarge(
          metadata.bytes +
            Buffer.byteLength(
              csvLine(metadata.columns.map((column) => column.name)),
            ),
          "csv_bytes",
        );
      const key = JSON.stringify([owner.kind, owner.id]);
      const anonymous = owner.kind === "anonymous";
      const busy = (active: number) =>
        anonymous
          ? demoRefusal(
              "demo_busy",
              active,
              "At most four anonymous CSV streams run at once.",
              30,
            )
          : new ServiceError(
              429,
              "busy",
              "Too many concurrent CSV downloads.",
              RETRY_AFTER,
              {
                field: "csv",
                value: active,
                rule: "At most 1 CSV stream runs per principal and 2 per deployment",
                suggestion: "Finish or cancel a CSV stream, then retry.",
              },
            );
      const admit = () => {
        const active = streams.get(key) ?? 0;
        if (active >= (anonymous ? ANONYMOUS_LIMITS.csvStreams : MAX_CSV))
          throw busy(active);
      };
      admit();
      return {
        dataset: metadata.dataset,
        columns: metadata.columns,
        totalRows: metadata.total_rows,
        body: (async function* () {
          admit();
          streams.set(key, (streams.get(key) ?? 0) + 1);
          let admitted = true;
          const releaseAdmission = () => {
            if (!admitted) return;
            admitted = false;
            const remaining = (streams.get(key) ?? 1) - 1;
            if (remaining === 0) streams.delete(key);
            else streams.set(key, remaining);
          };
          let lease: Awaited<ReturnType<typeof acquire>> | undefined;
          try {
            // The lazy body starts only after the service authorizes its dataset.
            lease = await acquire(true);
            lease.onFailure(releaseAdmission);
            const { client } = lease;
            if (!anonymous) {
              const slots = await client.query<{ admitted: boolean }>(
                "select case when pg_try_advisory_xact_lock(hashtext('metrics_book.query_result_csv'), 0) then true else pg_try_advisory_xact_lock(hashtext('metrics_book.query_result_csv'), 1) end as admitted",
              );
              if (!slots.rows[0]?.admitted) throw busy(2);
            }
            const [stored] = (
              await client.query<Stored>(FIND, [id, owner.kind, owner.id])
            ).rows;
            if (stored === undefined)
              throw new ServiceError(
                409,
                "not_ready",
                "The stored result is no longer available.",
                undefined,
                { suggestion: "Run the query again." },
              );
            // Only an ordered index scan stops at the candidate limit regardless of statistics.
            await client.query("set local enable_seqscan = off");
            await client.query("set local enable_bitmapscan = off");
            const buffered: Buffer[] = [];
            const header = Buffer.from(
              csvLine(stored.columns.map((column) => column.name)),
            );
            let csvBytes = header.byteLength;
            if (anonymous) buffered.push(header);
            let last = -1,
              window = BATCH_ROWS;
            const columns = stored.columns.map((column) => ({
              name: column.name,
              semantic_type: column.type === "date" ? column.type : undefined,
            }));
            const fields = stored.columns.map((column) => column.name);
            for (;;) {
              const query = dialect.sqlToQuery(
                boundedRows(
                  sql`result_id = ${id} and ordinal < ${stored.total_rows} and ordinal > ${last}`,
                  [sql`ordinal`],
                  window,
                  CSV_CHUNK_BYTES - readBytes(BOUNDED_FIELDS, window),
                  boundedRowBytes(window),
                ),
              );
              const batch = await client.query<{
                cells: Cell[];
                ordinal: number;
              }>(query.sql, query.params);
              for (const row of batch.rows)
                validateQueryRows(
                  columns,
                  { fields, records: [row.cells] },
                  "stored CSV",
                  row.ordinal,
                );
              if (!anonymous && last === -1) yield header;
              const lastRow = batch.rows.at(-1);
              if (lastRow === undefined) break;
              last = lastRow.ordinal;
              window = Math.min(BATCH_ROWS, Math.max(1, batch.rows.length * 2));
              const chunk = Buffer.from(
                batch.rows
                  .map((row) => csvLine(row.cells, stored.columns))
                  .join(""),
              );
              csvBytes += chunk.byteLength;
              if (anonymous && csvBytes > ANONYMOUS_LIMITS.csvBytes)
                throw demoResultTooLarge(csvBytes, "csv_bytes");
              if (anonymous) buffered.push(chunk);
              else yield chunk;
            }
            if (anonymous) {
              // Slow visitors must not pin an MVCC snapshot and prevent vacuum reuse.
              await lease.rollback();
              lease = undefined;
              for (const chunk of buffered) yield chunk;
            }
          } finally {
            try {
              if (lease !== undefined) await lease.rollback();
            } finally {
              releaseAdmission();
            }
          }
        })(),
      };
    },
  };
}
