import type { Tree } from "../api/catalog";
import { sentence } from "../shell/text";

type Metric = Tree["domains"][number]["metrics"][number];
/** A folder of the catalog, with the metrics or the terms directly in it. */
export type Domain<Item = Metric> = {
  key: string;
  label: string;
  domains: Domain<Item>[];
  items: Item[];
};

/** The folder of everything that names no folder of its own. */
export const REST = "domain:";

/**
 * Domains nest by a dot, to any depth: the tag domain:sales.orders is Orders
 * inside Sales. The api lists names in order and the null domain last, which
 * stays last here as Other.
 */
export function nested<Item>(
  folders: readonly { name: string | null; items: readonly Item[] }[],
): Domain<Item>[] {
  const top: Domain<Item>[] = [];
  for (const { name, items } of folders) {
    const parts = name?.split(".").filter(Boolean) ?? [];
    let level = top;
    let domain: Domain<Item> | undefined;
    for (const [depth, part] of (parts.length > 0
      ? parts
      : ["Other"]
    ).entries()) {
      const key = `domain:${parts.slice(0, depth + 1).join(".")}`;
      domain = level.find((each) => each.key === key);
      if (domain === undefined) {
        domain = { key, label: sentence(part), domains: [], items: [] };
        level.push(domain);
      }
      level = domain.domains;
    }
    domain?.items.push(...items);
  }
  return top;
}

/** The metrics' folders. */
export const nestedDomains = (domains: Tree["domains"]) =>
  nested(domains.map(({ name, metrics }) => ({ name, items: metrics })));
