/**
 * The engine anfra compiles with: ANFRA_AML_ENGINE, which compose sets from the
 * same ANFRA_NODE_ENV_ANFRA_AML_ENGINE as anfra's, else the one its image sets.
 * anfra's status names its version only, so the api is told, and SQL and
 * answers one engine made are never served for the other.
 */
export function anfraAmlEngine(
  environment: Readonly<Record<string, string | undefined>>,
): "rust" | "ts" {
  const raw = environment.ANFRA_AML_ENGINE ?? "rust";
  if (raw !== "rust" && raw !== "ts")
    throw new Error("ANFRA_AML_ENGINE must be rust or ts");
  return raw;
}

export const ANFRA_AML_ENGINE = anfraAmlEngine(process.env);
