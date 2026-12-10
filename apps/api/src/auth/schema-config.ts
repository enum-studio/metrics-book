import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import pg from "pg";
import { createLogger } from "../log.js";
import { createAuth } from "./auth.js";

/*
 * What Better Auth's CLI loads to write src/db/auth-schema.ts. It never
 * connects: the pool opens a connection only on a query, and generate runs
 * none. Every plugin is on, so every table they need is in the schema. From
 * apps/api, after a change to createAuth:
 *
 *   pnpm exec auth generate --adapter drizzle --dialect postgresql \
 *     --config src/auth/schema-config.ts --output src/db/auth-schema.ts -y
 *   pnpm db:generate --name <what changed>
 *
 * then add the grants api_rw needs below what drizzle-kit wrote.
 */
const pool = new pg.Pool();
export const auth = createAuth({
  authorizer: createAuthorizer(new URL("http://127.0.0.1:1")),
  audit: createAuditLog(pool, pool),
  pool,
  deadlinePool: pool,
  rateLimitPool: pool,
  baseUrl: new URL("http://localhost:3000"),
  secret: "only-for-generating-the-schema-never-used-to-sign",
  devSignIn: true,
  trustedProxies: [],
  logger: createLogger("error"),
  access: { assignments: [], serviceAccounts: new Map(), apps: new Map() },
  // generic-oauth adds no table, and would fetch its issuer's discovery.
  providers: {},
});
