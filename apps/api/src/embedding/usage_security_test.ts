import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:https";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { generateCertificate } from "../../test/certificate.js";
import { seedCatalog } from "../../test/catalog-fixture.js";
import { authenticate, resources, signIn } from "../../test/mcp-harness.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createGuardedFetch } from "../http/guarded-fetch.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createSearchService } from "../services/search.js";
import { createQueryEmbedder, EmbeddingUnavailable } from "./embedder.js";
import { recordQueryUsage } from "./usage.js";
import { costMicroUsd } from "./prices.js";

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const numberMatcher: unknown = expect.any(Number);
const stringMatcher: unknown = expect.any(String);
type UsageRow = {
  provider: string;
  model: string;
  purpose: string;
  tokens: number;
  tokens_estimated: boolean;
  duration_ms: number;
  cost: string;
  recent: boolean;
};
afterAll(() => pool.end());

/** Runs as api_rw in a transaction that is always rolled back. */
async function asApi<T>(work: (client: pg.PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    return await work(client);
  } finally {
    await client.query("rollback");
    client.release();
  }
}
const CAUSE = { request_id: randomUUID() };
const EMBEDDER = {
  provider: "openai",
  model: "text-embedding-3-large",
} as const;

describe("recordQueryUsage as api_rw", () => {
  it("counts a query at its model's price in integer micro-dollars, on the database's clock", async () => {
    const rows = await asApi(async (client) => {
      await recordQueryUsage(
        client,
        EMBEDDER,
        {
          tokens: 8,
          tokens_estimated: false,
          duration_ms: 7,
        },
        CAUSE,
      );
      await recordQueryUsage(
        client,
        { provider: "gemini", model: "gemini-embedding-2" },
        { tokens: 3, tokens_estimated: true, duration_ms: 12 },
        CAUSE,
      );
      return client.query<UsageRow>(
        `select provider, model, purpose, tokens, tokens_estimated, duration_ms, cost_micro_usd::text as cost,
                at >= now() - interval '1 minute' as recent
         from embedding_usage order by id`,
      );
    });

    expect(
      [1, 50, 51, 1_000_000].map((tokens) => costMicroUsd(tokens, 20_000n)),
    ).toEqual([1n, 1n, 2n, 20_000n]);
    expect(rows.rows).toEqual([
      {
        provider: "openai",
        model: "text-embedding-3-large",
        purpose: "query",
        tokens: 8,
        tokens_estimated: false,
        duration_ms: 7,
        cost: "2",
        recent: true,
      },
      {
        provider: "gemini",
        model: "gemini-embedding-2",
        purpose: "query",
        tokens: 3,
        tokens_estimated: true,
        duration_ms: 12,
        cost: "1",
        recent: true,
      },
    ]);
    expect(rows.rows.map((row) => row.duration_ms)).toEqual([7, 12]);
  });

  it("is refused an at or an id of its own on an insert", async () => {
    await asApi(async (client) => {
      for (const statement of [
        "insert into embedding_usage (provider, model, tokens, cost_micro_usd, purpose, tokens_estimated, at) values ('openai', 'm', 1, 1, 'query', false, now() - interval '10 years')",
        "insert into embedding_usage (provider, model, tokens, cost_micro_usd, purpose, tokens_estimated, id) values ('openai', 'm', 1, 1, 'query', false, 1)",
      ]) {
        await client.query("savepoint attempt");
        await expect(client.query(statement)).rejects.toMatchObject({
          code: "42501",
        });
        await client.query("rollback to savepoint attempt");
      }
    });
  });

  it.each([-1, 2.5])(
    "refuses a count of %s before it reaches the database",
    async (tokens) => {
      await asApi(async (client) => {
        await expect(
          recordQueryUsage(
            client,
            EMBEDDER,
            {
              tokens,
              tokens_estimated: false,
              duration_ms: 7,
            },
            CAUSE,
          ),
        ).rejects.toThrow(/tokens/);
      });
    },
  );

  it("counts a Gemini query at the longest length the embedder accepts, exactly once", async () => {
    const answer = readFileSync(
      new URL("./fixtures/gemini-query-answer.json", import.meta.url),
      "utf8",
    );
    const embedder = createQueryEmbedder({
      provider: "gemini",
      model: "gemini-embedding-2",
      apiKey: "throwaway",
      // 32739 characters and the 29 of the prefix are 8,192 tokens estimated.
      fetch: () => Promise.resolve(new Response(answer)),
    });

    const rows = await asApi(async (client) => {
      const result = await embedder.embed("a".repeat(32739));
      await recordQueryUsage(client, embedder, result, {
        ...CAUSE,
      });
      return client.query(
        "select tokens, tokens_estimated from embedding_usage",
      );
    });

    expect(rows.rows).toEqual([{ tokens: 8192, tokens_estimated: true }]);
  });

  it("records an oversized embedding only for a successful provider response", async () => {
    const certificate = generateCertificate(["api.openai.com"]);
    let reply: [number, Buffer] = [500, Buffer.alloc(65537)];
    const origin = createServer(certificate, (request, response) => {
      request.resume();
      request.on("end", () => response.writeHead(reply[0]).end(reply[1]));
    });
    try {
      await new Promise<void>((resolve) =>
        origin.listen(0, "127.0.0.1", resolve),
      );
      const address = origin.address();
      if (address === null || typeof address === "string")
        throw new Error("No provider port");
      const embedder = createQueryEmbedder({
        ...EMBEDDER,
        apiKey: "throwaway",
        fetch: createGuardedFetch({
          ca: certificate.cert,
          lookup: (_host, _options, callback) => {
            callback(null, [{ address: "8.8.8.8", family: 4 }]);
          },
          dial: () => ({ host: "127.0.0.1", port: address.port }),
        }),
      });

      const rows = await asApi(async (client) => {
        const failed = await embedder
          .embed("net sales")
          .catch((error: unknown) => error);
        expect(failed).toBeInstanceOf(EmbeddingUnavailable);
        if (!(failed instanceof EmbeddingUnavailable))
          throw new Error("not raised");
        expect([failed.status, failed.billed]).toEqual([500, null]);
        reply = [200, Buffer.alloc(65537)];
        const succeeded = await embedder
          .embed("net sales")
          .catch((error: unknown) => error);
        expect(succeeded).toBeInstanceOf(EmbeddingUnavailable);
        if (!(succeeded instanceof EmbeddingUnavailable))
          throw new Error("not raised");
        expect(succeeded.billed).toMatchObject({
          tokens: 3,
          tokens_estimated: true,
        });
        if (succeeded.billed !== null)
          await recordQueryUsage(client, embedder, succeeded.billed, CAUSE);
        return client.query(
          "select tokens, tokens_estimated from embedding_usage",
        );
      });
      expect(rows.rows).toEqual([{ tokens: 3, tokens_estimated: true }]);
    } finally {
      origin.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        origin.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    }
  });
});

it("search usage has its audit request cause and no cache-hit spend", async () => {
  let clock = 100;
  const clockSpy = vi.spyOn(performance, "now").mockImplementation(() => clock);
  onTestFinished(() => {
    clockSpy.mockRestore();
  });
  const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
  const audit = new pg.Pool({ connectionString: roleUrl("audit_writer") });
  const fixture = await seedCatalog(migrator);
  const client = await pool.connect();
  const certificate = generateCertificate(["api.openai.com"]);
  let attempts = 0;
  const origin = createServer(certificate, (request, response) => {
    request.resume();
    request.on("end", () => {
      attempts++;
      clock += 37;
      setTimeout(
        () =>
          response.end(
            readFileSync(
              new URL("./fixtures/openai-query-answer.json", import.meta.url),
              "utf8",
            ),
          ),
        25,
      );
    });
  });
  let principalId: string | undefined;
  try {
    await client.query("begin");
    await fixture.db.query(
      "update catalog_node set embedding = $2::vector, embedding_model = $3, embedding_hash = $4 where id = $1",
      [
        fixture.id.netSales,
        JSON.stringify(Array<number>(1536).fill(0.25)),
        EMBEDDER.model,
        "a".repeat(64),
      ],
    );
    await new Promise<void>((resolve) =>
      origin.listen(0, "127.0.0.1", resolve),
    );
    const address = origin.address();
    if (address === null || typeof address === "string")
      throw new Error("No provider port");
    const embedder = createQueryEmbedder({
      ...EMBEDDER,
      apiKey: "throwaway",
      fetch: createGuardedFetch({
        ca: certificate.cert,
        lookup: (_host, _options, callback) => {
          callback(null, [{ address: "8.8.8.8", family: 4 }]);
        },
        dial: () => ({ host: "127.0.0.1", port: address.port }),
      }),
    });
    const service = createSearchService({
      pool: {
        connect: () => fixture.pool.connect(),
        query: client.query.bind(client),
      },
      authorizer: createAuthorizer(cerbosUrl()),
      catalog: fixture.datasetCatalog,
      reports: { names: () => [], attributes: () => Promise.resolve(null) },
      audit: createAuditLog(audit, pool),
      limiter: createRateLimiter(pool),
      embedder,
    });
    const route = new Hono();
    route.get("/search", async (context) => {
      const principal = await authenticate(context, resources.api);
      principalId = principal.id;
      return context.json(
        await service.search(principal, { query: "net sales" }),
      );
    });
    const { cookie } = await signIn();
    route.get("/fixture-identity", async (context) => {
      principalId = (await authenticate(context, resources.api)).id;
      return context.text("ok");
    });
    expect(
      (await route.request("/fixture-identity", { headers: { cookie } }))
        .status,
    ).toBe(200);
    // This measurement covers search auditing after the audited sign-in.
    await migrator.query(
      "delete from audit_event where principal_id in (select id from \"user\" where id=$1 union select email from \"user\" where id=$1) and action in ('sign_in','access_accept')",
      [principalId],
    );
    const first = await route.request("/search", { headers: { cookie } });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ mode: "hybrid" });
    const measured = await client.query<
      Pick<UsageRow, "duration_ms" | "tokens" | "tokens_estimated" | "cost"> & {
        request_id: string;
        run_id: string | null;
      }
    >(
      "select request_id, run_id, duration_ms, tokens, tokens_estimated, cost_micro_usd::text as cost from embedding_usage where xmin = pg_current_xact_id()::text::xid",
    );
    expect(measured.rows).toEqual([
      {
        request_id: stringMatcher,
        run_id: null,
        duration_ms: numberMatcher,
        tokens: 8,
        tokens_estimated: false,
        cost: "2",
      },
    ]);
    expect(measured.rows[0]?.duration_ms).toBe(37);
    expect(
      (
        await migrator.query(
          "select request_id, decision, status from audit_event where principal_id = $1",
          [principalId],
        )
      ).rows,
    ).toEqual([
      {
        request_id: measured.rows[0]?.request_id,
        decision: "allow",
        status: "hybrid",
      },
    ]);
    expect(
      (await route.request("/search", { headers: { cookie } })).status,
    ).toBe(200);
    expect(
      (
        await client.query(
          "select count(*)::int as count from embedding_usage where xmin = pg_current_xact_id()::text::xid",
        )
      ).rows,
    ).toEqual([{ count: 1 }]);
    expect(attempts).toBe(1);
  } finally {
    origin.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      origin.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
    await client.query("rollback");
    client.release();
    await fixture.remove();
    await migrator.query("delete from audit_event where principal_id = $1", [
      principalId,
    ]);
    await migrator.query("delete from query_rate where principal_id = $1", [
      principalId,
    ]);
    await Promise.all([migrator.end(), audit.end()]);
  }
});
