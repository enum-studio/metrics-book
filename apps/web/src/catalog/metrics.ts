import type { Tree } from "../api/catalog";
import { nestedDomains, type Domain } from "../shell/tree";

export type Metric = Tree["domains"][number]["metrics"][number] & {
  area: string;
};
export const TIERS: Readonly<Record<string, string>> = {
  north_star: "North star",
  driver: "Driver",
  guardrail: "Guardrail",
  diagnostic: "Diagnostic",
};
export function allMetrics(source: Domain | Tree): Metric[] {
  const domains = "key" in source ? [source] : nestedDomains(source.domains);
  return domains.flatMap((domain) => [
    ...domain.metrics.map((metric) => ({
      ...metric,
      area: domain.key.slice("domain:".length).split(".")[0] ?? "",
    })),
    ...domain.domains.flatMap(allMetrics),
  ]);
}
export const counted = (count: number, what: string) =>
  `${String(count)} ${what}${count === 1 ? "" : "s"}`;
