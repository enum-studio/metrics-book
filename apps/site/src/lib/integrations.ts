// The integrations page's data and its filter. src/data/integrations.json
// holds dlt's half, written by scripts/integrations.py from the pinned dlt,
// and ours, written by hand. The page renders every entry; the filter only
// decides which ones show.
import data from "../data/integrations.json";

export interface Integration {
  id: string;
  name: string;
  category: string;
  line: string;
  href: string;
}

export interface Group {
  /** The section's id and the filter chip's anchor. */
  id: "sources" | "warehouses" | "agents" | "destinations" | "built-on";
  label: string;
}

export const GROUPS: Group[] = [
  { id: "sources", label: "Sources" },
  { id: "warehouses", label: "Warehouses" },
  { id: "agents", label: "Agents and clients" },
  { id: "destinations", label: "Destinations" },
  { id: "built-on", label: "Built on" },
];

export const DLT = data.dlt;
export const OURS = data.ours;

/** Entries in their file's order, split by category in first-seen order. */
export function byCategory<T extends { category: string }>(
  items: T[],
): [string, T[]][] {
  const groups = new Map<string, T[]>();
  for (const item of items)
    groups.set(item.category, [...(groups.get(item.category) ?? []), item]);
  return [...groups];
}

/** The letter on a card's tile: the name's first letter, so "30+ SQL databases" reads S. */
export function letter(name: string): string {
  return (/[A-Za-z]/.exec(name)?.[0] ?? name.charAt(0)).toUpperCase();
}

/** What a card's search matches: its name, category, line and group, folded. */
export function haystack(...parts: string[]): string {
  return fold(parts.join(" "));
}

function fold(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Whether a card shows under a group filter ("all" or a group id) and a query. */
export function matches(
  card: { group: string; text: string },
  group: string,
  query: string,
): boolean {
  if (group !== "all" && card.group !== group) return false;
  return fold(query)
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => card.text.includes(word));
}
