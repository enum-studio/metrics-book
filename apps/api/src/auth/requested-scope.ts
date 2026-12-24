export const PERSONAL_ALERTS_WRITE_SCOPE = "alerts:write";
export const QUESTIONS_WRITE_SCOPE = "questions:write";
/**
 * The optional writes a person grants an MCP connector on the consent screen:
 * never a default, never through the device flow, only for the MCP resource.
 */
export const MCP_WRITE_SCOPES: readonly string[] = [
  PERSONAL_ALERTS_WRITE_SCOPE,
  QUESTIONS_WRITE_SCOPE,
];
/**
 * Says that a connector may have choices at all: which apps its person lets it use
 * (services/assistant-choices.ts). It opens nothing by itself, since every app is Off
 * until the person chooses, so a client that names no scope gets it too.
 */
export const APPS_USE_SCOPE = "apps:use";
/** What a connector alone may hold: only on the consent screen, only for the MCP resource. */
export const CONNECTOR_SCOPES: readonly string[] = [
  ...MCP_WRITE_SCOPES,
  APPS_USE_SCOPE,
];

export function requestedScope(input: unknown): string {
  const scope: unknown =
    typeof input === "object" && input !== null
      ? Reflect.get(input, "scope")
      : undefined;
  return typeof scope === "string" ? scope.trim().replaceAll(/\s+/g, " ") : "";
}
