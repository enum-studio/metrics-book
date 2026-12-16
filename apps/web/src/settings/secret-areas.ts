/** Project areas first, then the core's, each in the order a person meets them. */
export const SECRET_AREAS = {
  pipelines: "Pipelines",
  warehouse: "Warehouse",
  syncs: "Syncs",
  connections: "Connections",
  dbt: "dbt models",
  notifications: "Notifications",
  sign_in: "Sign-in",
  search: "Search",
  app_database: "App database and sessions",
  monitoring: "Monitoring",
  delivery: "Delivery",
  backups: "Backups",
  provider: "Secrets provider",
} as const;

export type SecretArea = keyof typeof SECRET_AREAS;
export const isSecretArea = (value: unknown): value is SecretArea =>
  typeof value === "string" && Object.hasOwn(SECRET_AREAS, value);
