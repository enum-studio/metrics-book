// The Govern page's access check, in small. Two people and one service
// account ask for a metric; the decision follows the sample project's
// policies (access/policies/dataset_readers.yaml): viewer reads a declared
// domain that is not restricted, and <domain>_viewer reads its own domain,
// restricted or not. The page marks the profit domain restricted, which the
// sample leaves open, and says so under the panel. A denied metric answers
// with the api's own words (apps/api/src/services/codes.ts), the same as a
// metric that does not exist. The audit rows use audit_event's principal_kind,
// via, dataset and decision.

export interface Asker {
  name: string;
  id: string;
  kind: "person" | "service_account";
  via: string;
  through: string;
  roles: string[];
}

export interface Ask {
  label: string;
  metric: string;
  dataset: string;
  domain: string;
  restricted: boolean;
}

export const ASKERS: Asker[] = [
  {
    name: "Maya, finance",
    id: "maya",
    kind: "person",
    via: "mcp",
    through: "Claude Code",
    roles: ["viewer", "profit_viewer"],
  },
  {
    name: "Sam, marketing",
    id: "sam",
    kind: "person",
    via: "mcp",
    through: "Codex",
    roles: ["viewer"],
  },
  {
    name: "report_preview",
    id: "report_preview",
    kind: "service_account",
    via: "api",
    through: "its own key",
    roles: ["viewer"],
  },
];

export const ASKS: Ask[] = [
  {
    label: "Net sales",
    metric: "total_net_sales_excl_vat",
    dataset: "ecommerce_sales",
    domain: "sales",
    restricted: false,
  },
  {
    label: "Contribution profit",
    metric: "total_expected_contribution_profit_excl_vat",
    dataset: "ecommerce_profit",
    domain: "profit",
    restricted: true,
  },
];

/** The first state: Sam asks for contribution profit. */
export const FIRST = { asker: 1, ask: 1 };

export const DENIED = "No metric by that name is available to you.";

export interface Decision {
  allowed: boolean;
  rule: string;
  answer: string;
}

export function decide(asker: Asker, ask: Ask): Decision {
  const own = `${ask.domain}_viewer`;
  if (asker.roles.includes(own))
    return {
      allowed: true,
      rule: `${own} reads the ${ask.domain} domain, restricted or not.`,
      answer: "anfra runs the query, and the answer goes out.",
    };
  if (!ask.restricted && asker.roles.includes("viewer"))
    return {
      allowed: true,
      rule: `viewer reads the ${ask.domain} domain, which is not restricted.`,
      answer: "anfra runs the query, and the answer goes out.",
    };
  return {
    allowed: false,
    rule: `The ${ask.domain} domain is restricted, which keeps viewer out.`,
    answer: DENIED,
  };
}

/** Who signs in, as the panel's first line says it. */
export function signsIn(asker: Asker): string {
  const kind =
    asker.kind === "person"
      ? `through ${asker.through}`
      : `a service account with ${asker.through}`;
  return `${asker.name}, ${kind}, with ${asker.roles.join(" and ")}.`;
}

/** One line of the audit log, as audit_event records the decision. */
export function auditLine(id: number, asker: Asker, ask: Ask): string {
  const decision = decide(asker, ask).allowed ? "allow" : "deny";
  return `audit_event ${String(id)} · ${asker.kind} ${asker.id} · ${asker.via} · ${ask.dataset} · ${decision}`;
}
