export function readRecordKeys(
  query: URLSearchParams,
  maxKeys = 200,
): string[] | null {
  const legacy = query.getAll("keys");
  const encoded = query.getAll("keys_json");
  if (legacy.length + encoded.length !== 1) return null;
  const encodedValue = encoded[0];
  const legacyValue = legacy[0];
  let keys: unknown;
  if (encodedValue !== undefined) {
    if (encodedValue.length > 200 * (1024 * 6 + 3) + 2) return null;
    try {
      keys = JSON.parse(encodedValue);
    } catch {
      return null;
    }
  } else if (legacyValue !== undefined) {
    if (legacyValue.length > 1024 * 201) return null;
    keys = legacyValue.split(",");
  }
  if (
    !Array.isArray(keys) ||
    keys.length === 0 ||
    keys.length > maxKeys ||
    !keys.every(
      (key): key is string =>
        typeof key === "string" &&
        key.length > 0 &&
        key.length <= 1024 &&
        key.isWellFormed(),
    )
  )
    return null;
  return keys;
}
