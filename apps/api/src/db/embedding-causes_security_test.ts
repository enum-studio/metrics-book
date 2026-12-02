import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";

const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
afterAll(() => Promise.all([api.end(), jobs.end()]));

it("database refuses a missing or wrong embedding cause", async () => {
  for (const [role, pool] of [
    ["api_rw", api],
    ["jobs_rw", jobs],
  ] as const) {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const cause =
        role === "api_rw"
          ? randomUUID()
          : (
              await client.query<{ id: string }>(
                "insert into run (job, trigger, git_sha, status) values ('catalog', 'manual', 'test', 'running') returning id",
              )
            ).rows[0]?.id;
      if (cause === undefined) throw new Error("No cause recorded");
      const insert =
        role === "api_rw"
          ? "insert into embedding_usage (provider, model, tokens, cost_micro_usd, tokens_estimated, purpose, duration_ms, request_id) values ('openai', 'test', 1, 1, false, $1, $2, $3)"
          : "insert into embedding_usage (provider, model, tokens, cost_micro_usd, tokens_estimated, purpose, duration_ms, run_id) values ('openai', 'test', 1, 1, false, $1, $2, $3)";
      const purpose = role === "api_rw" ? "query" : "document";
      expect((await client.query(insert, [purpose, 0, cause])).rowCount).toBe(
        1,
      );
      for (const [values, expected] of [
        [
          [purpose, 1, null],
          { code: "23514", constraint: "embedding_usage_cause_check" },
        ],
        [
          [purpose === "query" ? "document" : "query", 1, cause],
          { code: "23514", constraint: "embedding_usage_cause_check" },
        ],
        [
          [purpose, -1, cause],
          { code: "23514", constraint: "embedding_usage_duration_ms_check" },
        ],
        [[purpose, null, cause], { code: "23502", column: "duration_ms" }],
      ] as const) {
        await client.query("savepoint attempt");
        await expect(client.query(insert, [...values])).rejects.toMatchObject(
          expected,
        );
        await client.query("rollback to savepoint attempt");
      }
      await client.query("savepoint attempt");
      await expect(
        client.query(
          "insert into embedding_usage (provider, model, tokens, cost_micro_usd, tokens_estimated, purpose, duration_ms, run_id, request_id) values ('openai', 'test', 1, 1, false, $1, 1, $2, $3)",
          [purpose, randomUUID(), randomUUID()],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await client.query("rollback to savepoint attempt");
    } finally {
      await client.query("rollback");
      client.release();
    }
  }
});
