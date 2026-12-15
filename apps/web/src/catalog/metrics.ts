import type { Tree } from "../api/catalog";
import { sentence } from "../shell/text";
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
    ...domain.items.map((metric) => ({
      ...metric,
      area: domain.key.slice("domain:".length).split(".")[0] ?? "",
    })),
    ...domain.domains.flatMap(allMetrics),
  ]);
}
/** A folder's place in the catalog, as an address names it: `sales.orders`, or `other`. */
export const folderOf = (domain: Pick<Domain, "key">) =>
  domain.key.slice("domain:".length) || "other";
/** A folder's names from the outermost in, as the lists' headings show them. */
export const folderPath = (folder: string) =>
  folder.split(".").filter(Boolean).map(sentence).join(" / ");
export const counted = (count: number, what: string) =>
  `${String(count)} ${what}${count === 1 ? "" : "s"}`;
