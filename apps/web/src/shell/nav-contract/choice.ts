import type { Shell } from "../../pages/data";
import { NAV_LISTS, type NavList } from "./types";

/** A project's own drawing of the navigation, `template: shell/<name>.js`. */
export type OwnNav = {
  template: string;
  place: "side" | "top";
  /** The width at the side, or the height over the screen, in px. */
  size: number;
  hide: readonly string[];
  order: readonly string[];
  code: { text: string; sha256: string };
};

/** What each place may take, and what it takes when nothing is said. */
const SIZES = {
  side: { least: 56, most: 480, usual: 256 },
  top: { least: 40, most: 120, usual: 56 },
} as const;

/** The size held to its place: a remembered or an odd one never breaks the layout. */
export function ownSize(place: OwnNav["place"], size: unknown): number {
  const { least, most, usual } = SIZES[place];
  return typeof size === "number" && Number.isFinite(size)
    ? Math.min(most, Math.max(least, Math.round(size)))
    : usual;
}

/** The project's drawing as the shell answer carries it, or nothing for one of ours. */
function ownNav(chosen: object): OwnNav | undefined {
  const read = (key: string): unknown => Reflect.get(chosen, key);
  const names = (key: string) => {
    const list = read(key);
    return Array.isArray(list)
      ? list.filter((name): name is string => typeof name === "string")
      : [];
  };
  const template = read("template");
  const code = read("code");
  if (
    typeof template !== "string" ||
    !template.startsWith("shell/") ||
    typeof code !== "object" ||
    code === null
  )
    return undefined;
  const text: unknown = Reflect.get(code, "text");
  const sha256: unknown = Reflect.get(code, "sha256");
  if (typeof text !== "string" || typeof sha256 !== "string") return undefined;
  const place = read("place") === "top" ? "top" : "side";
  return {
    template,
    place,
    size: ownSize(place, read("size")),
    hide: names("hide"),
    order: names("order"),
    code: { text, sha256 },
  };
}

/**
 * What the project chose for the navigation in `shell.yml`, `parts.nav`
 * (docs/specs/2026-12-23-parts-and-templates.md, D1). A project that says
 * nothing gets ours, with everything shown.
 */
export function navChoice(shell: Shell | undefined) {
  const chosen = shell?.parts?.nav;
  const own = chosen === undefined ? undefined : ownNav(chosen);
  const ours =
    chosen?.template === "top" || chosen?.template === "none"
      ? chosen.template
      : "side";
  const hidden: readonly string[] = chosen?.hide ?? [];
  return {
    /** Ours, by name; for a project's own drawing, ours of the same place. */
    template: own?.place ?? ours,
    own,
    /** `none` is the logo and the account button: no list and no button. */
    shows: (what: NavList | "alerts" | "help") =>
      (own !== undefined || ours !== "none") && !hidden.includes(what),
    order: (chosen?.order ?? []).filter((list): list is NavList =>
      (NAV_LISTS as readonly string[]).includes(list),
    ),
  };
}
