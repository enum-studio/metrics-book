// The product screenshots come in both themes (scripts/capture-shots.py), and
// the site's theme is data-theme, which a <picture> media query cannot read.
// So each screenshot is drawn once per theme and site.css shows the one that
// matches: <name><suffix>-1280.webp, <name>-phone<suffix>-390.webp.
export const SHOT_THEMES = [
  { suffix: "", class: "for-light" },
  { suffix: "-dark", class: "for-dark" },
] as const;
