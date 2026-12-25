import { NAV_LISTS, type NavList, type NavObject } from "../nav-contract/types";

/** The order the lists are drawn in: the project's first, then the usual. */
export function listOrder({ order = [] }: Pick<NavObject, "order">): NavList[] {
  return [...new Set([...order, ...NAV_LISTS])];
}
