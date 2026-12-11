// The integration test kills this process while its publication is waiting in PostgreSQL.
import pg from "pg";
import { createQueryResultStore } from "../src/services/query-results-store.js";

const pool = new pg.Pool({
  connectionString: process.env.MB_TEST_PUBLICATION_DB,
  // The writer and receipt each need a slot, plus the reserved reader slot.
  max: 3,
});
const writer = await createQueryResultStore(pool).create(
  {
    kind: "person",
    id: "process-restart",
    roles: [],
    attributes: {},
    via: "mcp",
    client_id: null,
  },
  {
    dataset: "restart",
    aqlHash: "a",
    columns: [{ name: "n", type: "number" }],
    allowHandoff: true,
    firstPageSize: 1,
  },
);
await writer.append([["1"], ["2"]]);
const result = await writer.finish("sql", { pool, pageSize: 1 });
process.send?.({ id: result.id, first: result.firstPage });
