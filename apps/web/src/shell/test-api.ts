import { resolve } from "node:path";

type TestApi = { origin: string; close(): Promise<void> };
function isFactory(
  value: unknown,
): value is { startPreferencesWeb(): Promise<unknown> } {
  return (
    typeof value === "object" &&
    value !== null &&
    "startPreferencesWeb" in value &&
    typeof value.startPreferencesWeb === "function"
  );
}
function isApi(value: unknown): value is TestApi {
  return (
    typeof value === "object" &&
    value !== null &&
    "origin" in value &&
    typeof value.origin === "string" &&
    "close" in value &&
    typeof value.close === "function"
  );
}

export async function startTestApi(): Promise<TestApi> {
  // Load the Node fixture at runtime so the SPA's DOM types do not compile the API's Node streams.
  const loaded: unknown = await import(
    resolve("../api/test/preferences-web.ts")
  );
  if (!isFactory(loaded)) throw new Error("No test API factory");
  const api = await loaded.startPreferencesWeb();
  if (!isApi(api)) throw new Error("No test API address or cleanup");
  return api;
}
