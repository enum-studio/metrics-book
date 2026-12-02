// The names WorksWith may show, each with its default line: what it does in
// Metrics Book. A page picks the ones its part runs on.
export const WORKS_WITH = {
  dlt: "Loads your sources",
  "dbt Core": "Models and tests them",
  DuckDB: "The default warehouse",
  Postgres: "The app database, and a warehouse",
  anfra: "Holds the governed metrics",
  Cerbos: "Decides every request",
  "Claude Code": "Set up by mb init",
  Codex: "Set up by mb init",
  Cursor: "Set up by mb init",
  GitHub: "Pull requests and review",
} as const;

export type WorksWithName = keyof typeof WORKS_WITH;
