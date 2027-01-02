import { entryOn, uiOf } from "../shell/ui";
import {
  Activity,
  BookOpenText,
  Boxes,
  ChartColumnIncreasing,
  ChartNoAxesCombined,
  CircleDollarSign,
  Filter,
  LayoutDashboard,
  LayoutGrid,
  Package,
  Repeat2,
  ShoppingBag,
  UserRoundPlus,
} from "lucide-react";
import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useParams } from "@tanstack/react-router";
import { ownHomeQuery } from "../api/curation";
import { appHref, isAppEntry, type ShellAppEntry } from "../apps/contract";
import type { OwnHome } from "../home/data";
import { meQuery } from "../shell/theme";
import { navChoice } from "../shell/nav-contract/choice";
import { sentence } from "../shell/text";
import { pageAddress } from "../shell/sub-pages";
import { pageQuery, shellQuery, type Shell, type ShellPage } from "./data";
import { shellIcons } from "./shell-icons";
import { personViewer } from "./viewer";
import { otherPageSearch } from "../url-state";

// Use familiar destination symbols when a project's route describes that subject.
const routeIcons = new Map([
  ["overview", LayoutDashboard],
  ["profit", CircleDollarSign],
  ["acquisition", UserRoundPlus],
  ["retention", Repeat2],
  ["funnel", Filter],
  ["orders", ShoppingBag],
  ["performance", Activity],
  ["inventory", Boxes],
  ["merchandising", ChartColumnIncreasing],
  ["products", Package],
  ["guides", BookOpenText],
  ["reports", ChartNoAxesCombined],
]);

/** A project page's icon, the same in the sidebar and on the home. */
export function pageIcon({ path, kind, icon }: ShellPage) {
  if (kind === "guide") return BookOpenText;
  // A project's own choice in shell.yml wins over the guess from the route.
  const named = icon === null ? undefined : shellIcons.get(icon);
  if (named !== undefined) return named;
  const parts = path.split("/");
  return (
    routeIcons.get(parts.at(-1) ?? "") ??
    routeIcons.get(parts[0] ?? "") ??
    LayoutDashboard
  );
}

/** An app's icon as its file names it, else one that says it is an app. */
export const appIcon = ({ icon }: ShellAppEntry) =>
  (icon === null ? undefined : shellIcons.get(icon)) ?? LayoutGrid;

const listeners = new Set<() => void>();
const sessionPreferences = new Map<string, string>();
function subscribeRailPreferences(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

/** A preference as this browser saved it now, "" for none. */
export function railPreference(preference: string) {
  const key = `mb-page-rail:${preference}`;
  const session = sessionPreferences.get(key);
  if (session !== undefined) return session;
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

/** Saves a preference in this browser, or for the session when storage fails. */
export function saveRailPreference(preference: string, next: string) {
  const key = `mb-page-rail:${preference}`;
  try {
    if (next) localStorage.setItem(key, next);
    else localStorage.removeItem(key);
    sessionPreferences.delete(key);
  } catch {
    sessionPreferences.set(key, next);
  }
  for (const listener of listeners) listener();
}

export function useRailPreference(preference: string) {
  const value = useSyncExternalStore(subscribeRailPreferences, () =>
    railPreference(preference),
  );
  return [
    value,
    (next: string) => {
      saveRailPreference(preference, next);
    },
  ] as const;
}

/** Several preferences at once, in the order asked, read again when one changes. */
export function useRailPreferences(preferences: readonly string[]): string[] {
  const all = useSyncExternalStore(subscribeRailPreferences, () =>
    JSON.stringify(preferences.map(railPreference)),
  );
  return JSON.parse(all) as string[];
}

type ShellGroup = Shell["groups"][number];

/**
 * The definition of the page the address opens, once the page has read it: it
 * names the entity page, such as products/[product], an entity's address opens.
 * Null where it could not be read, so its address opens no page.
 */
export function useOpenPage() {
  const { _splat: path = "" } = useParams({ strict: false });
  const { data, isError } = useQuery({ ...pageQuery(path), enabled: false });
  return data ?? (isError ? null : undefined);
}

/**
 * The teams this person can pick, and which one is picked: the one `asked`
 * for in the home's address, else the `saved` one, else none. A team that is
 * gone counts as none picked. `saved/pin-metric.ts` reads it outside React.
 */
export function teamChoice(
  shell: Shell | undefined,
  person: boolean,
  home: OwnHome | undefined,
  saved: string,
  asked?: unknown,
) {
  const ui = uiOf(shell);
  const groups = (shell?.groups ?? [])
    .map((group) => ({
      ...group,
      pages: group.pages.filter(
        (page) => group.book === true || entryOn(ui, page),
      ),
    }))
    .filter((group) => group.pages.length > 0);
  // With the switcher hidden no team is chosen: nobody could leave one.
  const switching = navChoice(shell).shows("teams");
  const pageTeams = new Set(
    switching ? groups.flatMap((group) => group.teams ?? []) : [],
  );
  const curated =
    switching && person && !home?.fallback ? (home?.sections ?? []) : [];
  const headings = new Map(Object.entries(shell?.team_names ?? {}));
  for (const team of curated)
    if (team.heading !== null) headings.set(team.role, team.heading);
  // In the order the project declares them, as on the Teams page. A team whose
  // pages the person cannot see still has its home.
  const choices = new Map(
    [
      ...pageTeams,
      ...curated.filter((team) => team.declared).map((team) => team.role),
    ].map((team) => [team, headings.get(team) ?? sentence(team)]),
  );
  const selected =
    typeof asked === "string" && choices.has(asked)
      ? asked
      : choices.has(saved)
        ? saved
        : "";
  return { groups, curated, choices, selected };
}

/** Where a team switch takes the reader, or undefined to stay where they are. */
export type TeamDestination =
  | { to: "/"; search: { team?: string } }
  | { to: "/saved" }
  | { to: "/goals" }
  | { to: "/apps/$app/$"; params: { app: string; _splat: string } }
  | {
      to: "/pages/$";
      params: { _splat: string };
      search: Record<string, string | string[]>;
    };

/**
 * Where switching to `team` takes the reader. The open page stays when it is
 * one of the team's pages, a page for every team or a Metrics Book page.
 * Otherwise the team's home opens where it has one, else the first page of its
 * first group. All teams keeps the open page, and a person's own space opens
 * it. A page carries the open page's filters, which it reads where it declares
 * them; the home takes none.
 */
export function teamDestination({
  team,
  groups,
  curated,
  homeTeams,
  space,
  address,
  openPath,
  search,
}: {
  team: string;
  /** The groups `teamChoice` gives: only pages the reader may open. */
  groups: readonly ShellGroup[];
  curated: readonly { role: string }[];
  /** The teams whose own key numbers lead their home (`home_teams`). */
  homeTeams: readonly { team: string }[];
  /** Whether the first choice is the person's own space. */
  space: boolean;
  /** The open address, as `useOpenAddress` writes it. */
  address: string;
  /** The definition of the open page, which names an entity page's path. */
  openPath: string | undefined;
  search: Record<string, unknown>;
}): TeamDestination | undefined {
  const home = address === "/";
  if (team === "") {
    if (space) return { to: "/saved" };
    // A team the home's address names would outlast the switch.
    return home && search["team"] !== undefined
      ? { to: "/", search: {} }
      : undefined;
  }
  const here = (path: string) =>
    pageAddress(path) === address || path === openPath;
  const belongs = groups.some(
    (group) =>
      (group.book === true ||
        group.teams === undefined ||
        group.teams.includes(team)) &&
      group.pages.some((page) =>
        isAppEntry(page)
          ? address === appHref(page.app, "/") ||
            address.startsWith(`${appHref(page.app, "/")}/`)
          : page.app === "goals"
            ? address === "/goals"
            : here(page.path) ||
              page.subpages.some((subpage) => here(subpage.path)),
      ),
  );
  if (belongs) return undefined;
  if (
    curated.some(({ role }) => role === team) ||
    homeTeams.some((home) => home.team === team)
  )
    return { to: "/", search: { team } };
  const first = groups.find((group) => group.teams?.includes(team))?.pages[0];
  if (first === undefined) return undefined;
  if (isAppEntry(first))
    return {
      to: "/apps/$app/$",
      params: { app: first.app, _splat: first.path.slice(1) },
    };
  if (first.app === "goals") return { to: "/goals" };
  return {
    to: "/pages/$",
    params: { _splat: first.path },
    search: address.startsWith("/pages/") ? otherPageSearch(search) : {},
  };
}

/**
 * The team the Team switcher shows. The home's Your team, the sidebar's Pages
 * and the Metrics Book all follow it.
 */
export function useTeamChoice() {
  const shell = useQuery(shellQuery);
  const { data: me } = useQuery(meQuery);
  const home = useQuery({
    ...ownHomeQuery,
    enabled: me?.kind === "person",
  });
  const homeTeam = useLocation({
    select: (location) =>
      location.pathname === "/" ? location.search.team : undefined,
  });
  const viewer = me?.kind === "person" ? personViewer(me.id) : "anonymous";
  const [saved, saveTeam] = useRailPreference(`team:${viewer}`);
  return {
    shell,
    me,
    home: home.data,
    saved,
    ...teamChoice(
      shell.data,
      me?.kind === "person",
      home.data,
      saved,
      homeTeam,
    ),
    homeTeam,
    viewer,
    saveTeam,
  };
}
