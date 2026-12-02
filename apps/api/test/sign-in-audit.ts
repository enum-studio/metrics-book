import pg from "pg";
import { afterAll } from "vitest";
import { createAuditLog } from "../src/audit/audit-log.js";
import { roleUrl } from "./database.js";
const pool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const accessPool = new pg.Pool({ connectionString: roleUrl("api_rw") });
export const signInAudit = createAuditLog(pool, accessPool);
afterAll(() => Promise.all([pool.end(), accessPool.end()]));
