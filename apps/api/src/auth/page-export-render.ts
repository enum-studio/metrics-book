import {
  exportFilters,
  permitsAttachment,
} from "../services/page-export-scope.js";
import { readRecordKeys } from "../services/record-keys.js";
import { exportReadPath, parseOwnerReadPath } from "./page-export-path.js";
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { drizzle } from "drizzle-orm/node-postgres";
import { and, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import { pageExport, queryResult, record } from "../db/schema.js";
import type { Auth } from "./auth.js";
import { credentialPrincipal } from "./authenticate.js";
import type { Principal } from "../access/principal.js";
import { queryInput } from "../rest/validation.js";
import { pageReadInput } from "../services/page-read.js";

// Hono's `validate("json")` pattern, exactly: the route parses a body as
// JSON only when its Content-Type matches this.
const jsonContentType =
  /^application\/([a-z-.]+\+)?json(;\s*[a-zA-Z0-9-]+=([^;]+))*$/iu;
const digest = (token: string) => createHash("sha256").update(token).digest();
const refused = () =>
  new HTTPException(401, {
    res: Response.json(
      { error: "unauthorized" },
      {
        status: 401,
        headers: { "cache-control": "no-store", "www-authenticate": "Bearer" },
      },
    ),
  });

export function createPageExportRender(auth: Auth) {
  const database = drizzle(auth.deadlinePool);
  return {
    async exchange(grant: string) {
      if (!/^mb_pg_[a-f0-9]{64}$/u.test(grant)) throw refused();
      const token = `mb_pr_${randomBytes(32).toString("hex")}`;
      const [row] = await database
        .update(pageExport)
        .set({
          grantDigest: null,
          bearerDigest: digest(token),
          bearerExpiresAt: sql`least(grant_expires_at, now() + interval '3 minutes')`,
        })
        .where(
          and(
            eq(pageExport.grantDigest, digest(grant)),
            eq(pageExport.status, "running"),
            gt(pageExport.grantExpiresAt, sql`now()`),
          ),
        )
        .returning({ id: pageExport.id });
      if (row === undefined) throw refused();
      return { access_token: token, token_type: "Bearer", expires_in: 180 };
    },
    async authenticate(c: Context, token: string): Promise<Principal> {
      if (!/^mb_pr_[a-f0-9]{64}$/u.test(token)) throw refused();
      const [row] = await database
        .select()
        .from(pageExport)
        .where(
          and(
            eq(pageExport.bearerDigest, digest(token)),
            eq(pageExport.status, "running"),
            gt(pageExport.bearerExpiresAt, sql`now()`),
            gt(pageExport.expiresAt, sql`now()`),
          ),
        );
      if (row === undefined) throw refused();
      const scopes = exportFilters.parse(row.requiredFilters);
      const catalog = scopes.find((scope) => "catalog_datasets" in scope);
      if (!catalog) throw refused();
      // Hono routes on a path where %2F and %5C stay encoded, so a guard that
      // decodes them would judge a different path than the router serves.
      if (/%2f|%5c/iu.test(c.req.path)) throw refused();
      let path: string;
      try {
        path = decodeURIComponent(c.req.path);
      } catch {
        throw refused();
      }
      if (
        !exportReadPath(
          c.req.method,
          path,
          row.page,
          catalog.query_datasets,
          row.connection.kind === "session" ? catalog.owner_metrics : [],
          catalog.explained_metrics,
        )
      )
        throw refused();
      if (path === "/page-preview") {
        const input = new URL(c.req.url).searchParams;
        let filters: unknown;
        try {
          filters = JSON.parse(input.get("filters") ?? "{}");
        } catch {
          throw refused();
        }
        if (
          input.get("path") !== row.page ||
          input.get("theme") !== row.theme ||
          input.get("export") !== row.format ||
          // A picture names its one block and its width; every other file neither.
          input.get("block") !== row.block ||
          input.get("width") !== (row.width?.toString() ?? null) ||
          !isDeepStrictEqual(filters, row.filters)
        )
          throw refused();
      }
      if (path === "/api/v1/query") {
        const input = queryInput
          .extend({
            page_size: z.number().int().min(1).max(1000).optional(),
            sort: z.string().optional(),
          })
          .safeParse(await c.req.json<unknown>());
        if (
          !input.success ||
          !catalog.query_datasets.includes(input.data.dataset)
        )
          throw refused();
        const required = scopes.filter((entry) => "field" in entry);
        if (
          !required.every((filter) =>
            input.data.input?.filters.some((actual) =>
              isDeepStrictEqual(actual, filter),
            ),
          )
        )
          throw refused();
      }
      if (path === `/api/v1/pages/${row.page}/read`) {
        // The export's own read reads the export's filters and entity only:
        // the page answers it with the export's own principal below, so
        // Cerbos, the audit and the pinned periods apply as to a block's query.
        // The route reads the body only under a JSON Content-Type and reads
        // any other as no filters, so the check refuses what it would skip.
        if (!jsonContentType.test(c.req.header("content-type") ?? ""))
          throw refused();
        let body: unknown;
        try {
          body = await c.req.json<unknown>();
        } catch {
          throw refused();
        }
        const input = pageReadInput.safeParse(body);
        if (
          !input.success ||
          // An export reads its whole page: a space's block read is not its own.
          input.data.blocks !== undefined ||
          !isDeepStrictEqual(input.data.filters ?? {}, row.filters) ||
          (input.data.parameter !== undefined &&
            input.data.parameter !== row.parameter)
        )
          throw refused();
      }
      if (path.startsWith("/api/v1/query-results/")) {
        const [result] = await database
          .select({ dataset: queryResult.dataset })
          .from(queryResult)
          .where(
            and(
              eq(queryResult.id, path.slice("/api/v1/query-results/".length)),
              eq(queryResult.pageExportId, row.id),
              eq(queryResult.principalKind, "person"),
              eq(queryResult.principalId, row.requestedBy),
              gt(queryResult.expiresAt, sql`now()`),
            ),
          );
        if (!result || !catalog.query_datasets.includes(result.dataset))
          throw refused();
      }
      if (path === "/api/v1/alerts") {
        const asked = new URL(c.req.url).searchParams.get("rules")?.split(",");
        const allowed = scopes.flatMap((entry) =>
          "alert_rules" in entry ? entry.alert_rules : [],
        );
        if (
          !asked?.length ||
          asked.some(
            (rule) =>
              !allowed.includes(rule) || !catalog.alert_receipts?.[rule],
          )
        )
          throw refused();
      }
      if (path.startsWith("/api/v1/records/")) {
        const [type, id] = path.slice("/api/v1/records/".length).split("/");
        const params = new URL(c.req.url).searchParams;
        const scope = scopes.find(
          (entry) =>
            "record_type" in entry &&
            entry.record_type === type &&
            (entry.attachment
              ? id === undefined && permitsAttachment(params, entry.attachment)
              : !params.has("metric") &&
                (id === undefined || entry.history === true)),
        );
        if (!scope || !("record_type" in scope)) throw refused();
        if (id !== undefined) {
          // History is allowed only for a declared history block's exact entity.
          if (scope.entity_key === undefined || type === undefined)
            throw refused();
          const [target] = await database
            .select({ id: record.id })
            .from(record)
            .where(
              and(
                eq(record.id, id),
                eq(record.type, type),
                eq(record.entityKey, scope.entity_key),
              ),
            );
          if (!target) throw refused();
        } else if (scope.entity_key !== undefined) {
          const keys = readRecordKeys(params);
          if (!keys?.length || keys.some((key) => key !== scope.entity_key))
            throw refused();
        }
      }
      const principal = await credentialPrincipal(
        auth,
        {
          kind: "person",
          id: row.requestedBy,
          via:
            row.connection.kind === "session" &&
            c.req.method === "GET" &&
            parseOwnerReadPath(path) !== undefined
              ? "browser"
              : "api",
        },
        row.connection,
        null,
      );
      if (principal === null) throw refused();
      return {
        ...principal,
        scopes: [],
        page_export: {
          id: row.id,
          format: row.format,
          ...(row.block !== null && { block: row.block }),
          ...catalog,
          alert_rules: scopes.flatMap((scope) =>
            "alert_rules" in scope ? scope.alert_rules : [],
          ),
          conditions: scopes.flatMap((entry) =>
            "condition" in entry ? [entry] : [],
          ),
          filters: scopes.flatMap((entry) => ("field" in entry ? [entry] : [])),
        },
      };
    },
  };
}
