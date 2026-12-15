const number = (value: number, digits = 1) =>
  new Intl.NumberFormat("en-GB", { maximumFractionDigits: digits }).format(
    value,
  );
export const dateTime = (value: string | number) =>
  new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "UTC",
  }).format(new Date(value));
export const shortDate = (value: number) =>
  new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(value);
export const clockTime = (value: number) =>
  new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "UTC",
  }).format(value);
export const duration = (value: number) => {
  if (value < 1000) return `${number(value)} ms`;
  if (value < 60_000) return `${number(value / 1000)} s`;
  const seconds = Math.round(value / 1000);
  const [large, small, units] =
    seconds < 3600
      ? [Math.floor(seconds / 60), seconds % 60, ["min", "s"]]
      : [
          Math.floor(seconds / 3600),
          Math.floor((seconds % 3600) / 60),
          ["h", "min"],
        ];
  return small === 0
    ? `${String(large)} ${String(units[0])}`
    : `${String(large)} ${String(units[0])} ${String(small)} ${String(units[1])}`;
};
export const bytes = (value: number) =>
  value >= 2 ** 30
    ? `${number(value / 2 ** 30)} GiB`
    : `${number(value / 2 ** 20)} MiB`;
export const money = (value: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    value / 1_000_000,
  );
const limit = (rule: string) => /([\d.]+) (micro_usd|bytes|ms)\b/.exec(rule);
const readableDurationLimit = (milliseconds: number) =>
  milliseconds % 3_600_000 === 0
    ? `${number(milliseconds / 3_600_000)} h`
    : milliseconds % 60_000 === 0
      ? `${number(milliseconds / 60_000)} min`
      : duration(milliseconds);
export const readableRule = (rule: string) =>
  rule.replace(
    /([\d.]+) (micro_usd|bytes|ms)\b/g,
    (_, value: string, unit: string) =>
      unit === "bytes"
        ? bytes(Number(value))
        : unit === "micro_usd"
          ? money(Number(value))
          : readableDurationLimit(Number(value)),
  );
export function measured(check: {
  field: string;
  value?: string | number | boolean | null;
  evidence?: string;
  rule: string;
}): string {
  const value = check.value;
  if (check.field === "host_inventory" && check.evidence === "measured")
    return "Fresh";
  if (value === null || value === undefined) return check.evidence ?? "missing";
  if (typeof value === "boolean")
    return check.field === "anfra"
      ? value
        ? "Healthy"
        : "Unhealthy"
      : value
        ? "Available"
        : "Unavailable";
  if (typeof value === "string")
    return /^\d{4}-\d{2}-\d{2}T/.test(value) ? dateTime(value) : value;
  const match = limit(check.rule);
  return match?.[2] === "micro_usd"
    ? `${money(value)} of ${money(Number(match[1]))}`
    : match?.[2] === "bytes"
      ? bytes(value)
      : match?.[2] === "ms"
        ? duration(value)
        : number(value);
}
