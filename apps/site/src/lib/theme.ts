// The site's colour theme: light unless the reader picked dark. The public
// docs (apps/docs) share it, so the choice lives under Starlight's own key and
// one pick holds on every page of metricsbook.io. A stored "auto", an empty
// value or no value at all means light; so does storage that cannot be read,
// as in some private windows. src/components/ThemeHead.astro applies the same
// rule before first paint, written out because an inline script cannot import.

export type Theme = "light" | "dark";

export const THEME_KEY = "starlight-theme";

/** The theme a stored value asks for. */
export function themeFrom(stored: string | null | undefined): Theme {
  return stored === "dark" ? "dark" : "light";
}

/** Keep the reader's pick. Storage that refuses it only loses the memory: the page keeps the theme. */
export function storeTheme(
  storage: Pick<Storage, "setItem"> | undefined,
  theme: Theme,
): void {
  try {
    storage?.setItem(THEME_KEY, theme);
  } catch {
    // Blocked storage, as in some private windows: the pick lasts for this page only.
  }
}
