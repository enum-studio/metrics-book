import type { Shell } from "../../pages/data";
import { NAV_LISTS, type NavList } from "./types";

/**
 * What the project chose for the navigation in `shell.yml`, `parts.nav`
 * (docs/specs/2026-12-23-parts-and-templates.md, D1). A project that says
 * nothing gets ours, with everything shown.
 */
export function navChoice(shell: Shell | undefined) {
  const chosen = shell?.parts?.nav;
  const template = chosen?.template ?? "side";
  const hidden: readonly string[] = chosen?.hide ?? [];
  return {
    template,
    /** `none` is the logo and the account button: no list and no button. */
    shows: (what: NavList | "alerts" | "help") =>
      template !== "none" && !hidden.includes(what),
    order: (chosen?.order ?? []).filter((list): list is NavList =>
      (NAV_LISTS as readonly string[]).includes(list),
    ),
  };
}
