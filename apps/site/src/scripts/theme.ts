// The theme switch: every [data-theme-switch] button on the page, in the
// header and in the docs' phone menu, flips light and dark, keeps the pick
// under the key the docs share, and shows it pressed while the page is dark.
// A pick in another tab applies here too.
import { storeTheme, THEME_KEY, themeFrom, type Theme } from "../lib/theme";

const root = document.documentElement;

function storage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function shown(): Theme {
  return themeFrom(root.dataset.theme);
}

function show(theme: Theme): void {
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  for (const button of document.querySelectorAll("[data-theme-switch]"))
    button.setAttribute("aria-pressed", String(theme === "dark"));
}

show(shown());

document.addEventListener("click", (event) => {
  if (
    !(event.target instanceof Element) ||
    !event.target.closest("[data-theme-switch]")
  )
    return;
  const next = shown() === "dark" ? "light" : "dark";
  show(next);
  storeTheme(storage(), next);
});

window.addEventListener("storage", (event) => {
  if (event.key === THEME_KEY) show(themeFrom(event.newValue));
});
