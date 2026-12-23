/*
 * The classes of the navigation's rows, shared by our template, the host's own
 * panels and a section's trees. Colours are the palette's roles.
 */

// `nav-item` marks the rail's own items, whose selected one the look's nav_item style draws.
export const CONTROL =
  "nav-item flex h-8 min-w-0 items-center gap-2.5 rounded-nav-item px-2 text-ink-secondary hover:bg-state-hover hover:text-ink pointer-coarse:h-(--tap)";
export const ITEM =
  CONTROL +
  " aria-[current=page]:bg-nav-highlight aria-[current=page]:font-medium aria-[current=page]:text-ink";
// `nav-icon` marks an item that is only its icon, which a brand's large items never pad.
export const ICON_ONLY =
  "nav-icon w-8 justify-center px-0 pointer-coarse:w-(--tap)";

// `nav-row` lets the look's nav_item style fill the current row (navigation.css).
export const NAV_ROW =
  "nav-row flex min-h-8 items-center gap-2.5 rounded-nav-item px-2 py-1 leading-snug text-ink-secondary hover:bg-state-hover hover:text-ink aria-[current=page]:bg-nav-highlight aria-[current=page]:font-medium aria-[current=page]:text-ink pointer-coarse:min-h-(--tap)";
export const NAV_HEADING =
  "navigation-heading look-label px-2 pt-4 pb-1 text-meta font-medium text-ink-muted";
