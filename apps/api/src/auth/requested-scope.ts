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

export function requestedScope(input: unknown): string {
  const scope: unknown =
    typeof input === "object" && input !== null
      ? Reflect.get(input, "scope")
      : undefined;
  return typeof scope === "string" ? scope.trim().replaceAll(/\s+/g, " ") : "";
}
