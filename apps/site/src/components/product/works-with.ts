// The projects and agents a product page may name under "Works with"
// (Foundations.astro). A page picks the ones its part runs on.
export const WORKS_WITH = [
  "dlt",
  "dbt Core",
  "DuckDB",
  "Postgres",
  "anfra",
  "Cerbos",
  "Claude Code",
  "Codex",
  "Cursor",
  "GitHub",
] as const;

export type WorksWithName = (typeof WORKS_WITH)[number];
