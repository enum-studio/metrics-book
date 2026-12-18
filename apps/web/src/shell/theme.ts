import { useSyncExternalStore } from "react";
import type { Account } from "../api/account-reference";
export { meQuery } from "../api/account";

/** A person's choice, as PUT /api/v1/me/preferences stores it. */
export type ThemeChoice = Account["theme"];
export type Theme = "light" | "dark";
/** The themes a brand offers: one or both, never none. */
export type ThemeModes = readonly [Theme] | readonly [Theme, Theme];

const DARK_QUERY = "(prefers-color-scheme: dark)";

/**
 * Startup preserves the server's choice while the profile loads.
 */
let choice: ThemeChoice | undefined;
let modes: ThemeModes = ["light", "dark"];
let defaultMode: ThemeChoice = "system";
/**
 * The theme the server painted before startup, if any. The brand's
 * default_mode must not replace it, and until the brand says which modes it
 * offers it is the one shown: the server paints the one mode a brand offers
 * whatever a person stored, so a stored dark never turns a light only app dark.
 */
let painted: Theme | undefined;
let configured = false;
const listeners = new Set<() => void>();

export function shownTheme(): Theme {
  if (modes.length === 1) return modes[0];
  if (!configured && painted !== undefined) return painted;
  const selected = choice ?? defaultMode;
  if (selected !== "system") return selected;
  // Where nothing reports the system's setting (a test's DOM), it is light.
  return typeof matchMedia === "function" && matchMedia(DARK_QUERY).matches
    ? "dark"
    : "light";
}

/**
 * Puts the shown theme on <html> in both spellings the stylesheets read: the
 * tokens' `data-theme` and the palette's `.dark` (palette.css), then tells
 * every listener, the charts among them.
 */
function apply(): void {
  const root = document.documentElement;
  const shown = shownTheme();
  root.setAttribute("data-theme", shown);
  root.classList.toggle("dark", shown === "dark");
  for (const listener of listeners) listener();
}

export function chooseTheme(next: ThemeChoice | undefined): void {
  choice = next;
  apply();
}

/** Applies the theme once and follows the system's setting while the choice is "system". */
export function startTheme(): void {
  const stored = document.documentElement.getAttribute("data-theme");
  choice = undefined;
  modes = ["light", "dark"];
  configured = false;
  painted = stored === "light" || stored === "dark" ? stored : undefined;
  defaultMode = painted ?? "system";
  matchMedia(DARK_QUERY).addEventListener("change", () => {
    if ((choice ?? defaultMode) === "system") apply();
  });
  apply();
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useShownTheme(): Theme {
  return useSyncExternalStore(subscribeTheme, shownTheme);
}

/** The visitor's stored choice, or undefined when they have made none, so default_mode applies. */
export function demoTheme(): ThemeChoice | undefined {
  const stored = localStorage.getItem("mb-demo-theme");
  return stored === "light" || stored === "dark" || stored === "system"
    ? stored
    : undefined;
}
export function saveDemoTheme(theme: ThemeChoice): void {
  localStorage.setItem("mb-demo-theme", theme);
  chooseTheme(theme);
}

export function configureTheme(
  offered: ThemeModes,
  fallback: ThemeChoice,
): void {
  modes = offered;
  configured = true;
  if (painted === undefined) defaultMode = fallback;
  apply();
}
