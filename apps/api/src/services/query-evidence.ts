import pg, { type Pool } from "pg";

export interface QueryEvidence {
  record(input: { request_id: string; sql: string }): Promise<void>;
}

export class QueryEvidenceUnavailable extends Error {
  constructor(
    readonly code:
      | "query_evidence_unavailable"
      | "query_evidence_too_large" = "query_evidence_unavailable",
  ) {
    super(code);
    this.name = "QueryEvidenceUnavailable";
  }
}

const INSERT =
  "insert into query_execution (request_id, sql, git_sha) values ($1, $2, $3)";

export function createQueryEvidence(pool: Pool, gitSha: string): QueryEvidence {
  return {
    async record({ request_id, sql }) {
      try {
        await pool.query(INSERT, [request_id, sql, gitSha]);
      } catch (error) {
        // Postgres errors can include the failing row, including compiled SQL.
        // Keep only the named constraint's safe code, never the original cause.
        throw new QueryEvidenceUnavailable(
          error instanceof pg.DatabaseError &&
            error.code === "23514" &&
            error.constraint === "query_execution_sql_bytes_check"
            ? "query_evidence_too_large"
            : "query_evidence_unavailable",
        );
      }
    },
  };
}
