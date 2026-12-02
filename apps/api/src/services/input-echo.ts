/** The same bounded, JSON-safe echo on every input refusal. */
export function inputEcho(value: unknown): string {
  const echo =
    value === undefined
      ? ""
      : typeof value === "string"
        ? value
        : JSON.stringify(value);
  return echo.slice(0, 120);
}
