import type { NavList, NavObject } from "../nav-contract/types";

/*
 * The order the lists are drawn in: the project's first, then the others as
 * they usually stand. The contract's `NAV_LISTS` holds the same usual order;
 * a test holds the two equal, since a template reads the contract's types alone.
 */
const USUAL: readonly NavList[] = [
  "search",
  "teams",
  "home",
  "space",
  "groups",
  "resources",
];

export function listOrder({ order = [] }: Pick<NavObject, "order">): NavList[] {
  return [...new Set([...order, ...USUAL])];
}
