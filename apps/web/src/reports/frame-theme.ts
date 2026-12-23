import type { Theme } from "../shell/theme";

/** The palette's roles as the SDK names a theme's tokens, for every sandboxed frame. */
export function reportTheme(scheme: Theme) {
  const styles = getComputedStyle(document.documentElement);
  const role = (name: string) => styles.getPropertyValue(`--mb-${name}`).trim();
  return {
    scheme,
    tokens: {
      "color-bg": role("surface"),
      "color-fg": role("ink"),
      "color-muted": role("ink-muted"),
      "color-border": role("border"),
      "color-accent": role("accent"),
      "color-bg-sunken": role("sunken"),
      "color-fg-weak": role("ink-secondary"),
      "color-danger": role("worse"),
      "color-hover": role("sunken"),
      "color-selected": role("accent-soft"),
    },
  };
}
