/*
 * What the core does for every navigation
 * (docs/specs/2026-12-23-parts-and-templates.md, D2 and D3): it builds the
 * navigation object from what it already knows, fills the counts through the
 * same governed queries as the pages, and opens what a template asks for.
 */
import { formatValue } from "@metrics-book/charts";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  type LinkOptions,
  useLinkProps,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import type { LucideIcon } from "lucide-react";
import {
  createContext,
  type MouseEvent,
  useContext,
  useLayoutEffect,
  useSyncExternalStore,
} from "react";
import { isAppEntry } from "../apps/contract";
import { useOwnWork, workCounts } from "../apps/work";
import { metricQuery } from "../catalog/values/queries";
import { guidesOf } from "../guides/types";
import { useAlertsCount } from "../inbox/data";
import { badgeQuery, type Badge, type Shell } from "../pages/data";
import {
  saveRailPreference,
  teamDestination,
  useOpenPage,
  useRailPreferences,
  useTeamChoice,
} from "../pages/rail";
import { usePageFilters } from "../pages/use-filters";
import { NewFolder } from "../saved/new-folder";
import { savedQuery } from "../saved/queries";
import { useOwnSpace } from "../space/rail";
import type { Brand } from "./brand";
import { navIcon } from "./nav-icons";
import { navChoice } from "./nav-contract/choice";
import { folderId, keptFold, passedFolds } from "./nav-contract/folders";
import { navObject, type NavInput } from "./nav-contract/nav-object";
import {
  ARIA_CURRENT,
  type NavCount,
  type NavEntry,
  type NavObject,
  type NavPlace,
} from "./nav-contract/types";
import { WORDS } from "./nav-contract/words";
import type { NavHost, NavLinkProps, NavTarget } from "./nav-templates/host";
import { Select } from "./page";
import { useOpenAddress, useSubPageFolds } from "./sub-pages";
import { sentence } from "./text";
import { useShownTheme } from "./theme";
import { groupsOn, sectionOn, useUi } from "./ui";
import { useViewing } from "./viewing";
import { isSettingsPath } from "../settings/navigation";

const readDarkRail = () => document.documentElement.dataset.rail === "dark";
function subscribeRail(listener: () => void) {
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-rail"],
  });
  return () => {
    observer.disconnect();
  };
}
/** Whether the brand draws the navigation on a dark ground of its own. */
export const useDarkRail = () =>
  useSyncExternalStore(subscribeRail, readDarkRail);

/** The search page's own field takes the caret, where the reader is on it. */
export function focusCurrentSearch(event: MouseEvent<HTMLAnchorElement>) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const field = document.getElementById("catalog-search-query");
  if (!field) return;
  event.preventDefault();
  event.currentTarget.closest("dialog")?.close();
  field.focus();
}

const decoded = (path: string) => path.split("/").map(decodeURIComponent);

/** The route an entry's address opens, as the router knows it. */
export function routeOf(target: NavTarget): LinkOptions {
  if (target === "home") return { to: "/" };
  const href = target.href ?? "/";
  const kind = "kind" in target ? target.kind : undefined;
  if (kind === "page" || kind === "tab")
    return {
      to: "/pages/$",
      params: { _splat: decoded(href.slice("/pages/".length)).join("/") },
    };
  if (kind === "app") {
    const [app = "", ...path] = decoded(href.slice("/apps/".length));
    // Hovering a page reads it ahead; nothing of an app is asked before it opens.
    return {
      to: "/apps/$app/$",
      params: { app, _splat: path.join("/") },
      preload: false,
    };
  }
  const folder = /^\/saved\?folder=([^&#]*)$/u.exec(href)?.[1];
  if (folder !== undefined)
    return { to: "/saved", search: { folder: decodeURIComponent(folder) } };
  return { to: href } as LinkOptions;
}

/** Opening a page shows its tabs, also where the reader had folded them. */
export const ShowTabs = createContext<(entry: NavEntry) => void>(
  () => undefined,
);

export function HostLink({ to, onClick, ...props }: NavLinkProps) {
  const show = useContext(ShowTabs);
  const link = useLinkProps({
    ...routeOf(to),
    ...props,
    // The object says which entry is current; the brand's link keeps the router's.
    ...(to !== "home" && { activeProps: {} }),
    onClick: (event: MouseEvent<HTMLAnchorElement>) => {
      onClick?.(event);
      if (to === "home") return;
      if (to.id === "search") focusCurrentSearch(event);
      if ("kind" in to && to.entries?.some(({ kind }) => kind === "tab"))
        show(to);
    },
  } as Parameters<typeof useLinkProps>[0]);
  if (to === "home") return <a {...link} />;
  return (
    <a
      {...link}
      aria-current={
        to.current === undefined ? undefined : ARIA_CURRENT[to.current]
      }
    />
  );
}

function NewSection({
  label,
  className,
  icon,
}: {
  label: string;
  className: string;
  icon: LucideIcon;
}) {
  const saved = useQuery(savedQuery);
  return (
    <NewFolder
      parent={null}
      folders={saved.data?.folders ?? []}
      label={label}
      className={className}
      icon={icon}
    />
  );
}

/** The badge of each page row the object shows, by entry id. */
function shownBadges(nav: NavObject, shell: Shell | undefined) {
  const badges = new Map(
    (shell?.groups ?? []).flatMap((group) =>
      group.pages.flatMap((page): [string, Badge][] =>
        isAppEntry(page) || page.badge === null
          ? []
          : [[`page:${page.path}`, page.badge]],
      ),
    ),
  );
  return nav.entries.flatMap((group) =>
    group.id.startsWith("group:") && group.open === true
      ? (group.entries ?? []).flatMap((entry): [string, Badge][] => {
          const badge = badges.get(entry.id);
          return badge === undefined ? [] : [[entry.id, badge]];
        })
      : [],
  );
}

/**
 * The counts of the rows shown: a page's badge under the filters of the open
 * page, what waits for the person behind an app's entry, and the bell's unread
 * alerts. A number waits for its metric's format.
 */
function useCounts(
  nav: NavObject,
  shell: Shell | undefined,
  brand: Brand,
  alerts: boolean,
): Record<string, NavCount> {
  const open = usePageFilters();
  // A badge reads the open page's filters, so it shows none while a filter
  // that takes one value holds several.
  const several = shell?.filters.some(
    ({ name, pick }) =>
      pick === "one" && (open?.dimensions[name]?.length ?? 0) > 1,
  );
  const filters = several === true ? undefined : open;
  // Numbers no one sees are not read: a narrow column shows none, and a panel
  // that takes the entries' place covers them.
  const badged =
    nav.compact || nav.panel?.replaces_entries === true || filters === undefined
      ? []
      : shownBadges(nav, shell);
  const named = new Map(
    badged.map(([, badge]) => [`${badge.dataset}.${badge.metric}`, badge]),
  );
  const names = [...named.keys()];
  const values = useQueries({
    queries:
      filters === undefined
        ? []
        : [...named.values()].map((badge) => badgeQuery(badge, filters)),
  });
  const metrics = useQueries({ queries: names.map(metricQuery) });
  const behindBell = useAlertsCount(alerts);
  const appEntries =
    nav.compact || nav.panel?.replaces_entries === true
      ? []
      : nav.entries
          .flatMap(({ open, entries }) =>
            open === true ? (entries ?? []) : [],
          )
          .flatMap(({ id, kind }) => (kind === "app" ? [id] : []));
  const work = useOwnWork(appEntries.length > 0);

  const counts: Record<string, NavCount> = {};
  // An old number may be wrong by now, so a failed read marks the entries.
  if (work !== undefined && work.error !== null)
    for (const id of appEntries)
      counts[id] = {
        unavailable: true,
        says: WORDS.countUnavailable,
        title: WORDS.countUnavailableTitle,
      };
  else if (work?.data !== undefined)
    Object.assign(counts, workCounts(appEntries, work.data.counts));
  for (const [id, badge] of badged) {
    const name = `${badge.dataset}.${badge.metric}`;
    const value = values[names.indexOf(name)];
    const metric = metrics[names.indexOf(name)];
    // Why it failed is said on the page itself: the entry only marks it.
    if ((value?.error ?? metric?.error) != null) {
      counts[id] = {
        unavailable: true,
        says: WORDS.countUnavailable,
        title: WORDS.countUnavailableTitle,
      };
      continue;
    }
    if (value?.data == null || metric?.data === undefined) continue;
    const text = formatValue(value.data, metric.data.format, brand);
    counts[id] = {
      value: value.data,
      short: text,
      full: text,
      says: metric.data.label ?? sentence(badge.metric),
    };
  }
  if (alerts && behindBell.all > 0)
    counts["alerts"] = {
      value: behindBell.all,
      short: behindBell.all > 99 ? "99+" : String(behindBell.all),
      full: String(behindBell.all),
      says: WORDS.alertsUnread(behindBell.unread, behindBell.waiting),
    };
  return counts;
}

/**
 * The navigation as one object, and what a template asks of the host. `show`
 * goes in `ShowTabs`, so a press on a page shows its tabs. `beside` says the
 * host's panels have a column of their own.
 */
export function useNavigation(
  brand: Brand,
  compact: boolean,
  place: NavPlace,
  beside = false,
) {
  const {
    shell: { data: shell },
    me,
    home,
    groups,
    curated,
    selected,
    saved: savedTeam,
    saveTeam,
    homeTeam,
    viewer,
  } = useTeamChoice();
  const viewing = useViewing().data;
  const ownSpace = useOwnSpace();
  const ui = useUi();
  const address = useOpenAddress();
  const search = useLocation({ select: (location) => location.search });
  const folder = (search as { folder?: unknown }).folder;
  const page = useOpenPage();
  const folds = useSubPageFolds();
  const navigate = useNavigate();
  const reads =
    ownSpace &&
    selected === "" &&
    groupsOn(shell) &&
    // Settings takes the whole column, so nothing behind it is read.
    !(place === "side" && !beside && isSettingsPath(address));
  // Only ever turned off, as the count above: `enabled: true` would override a
  // client whose queries are off and ask again for one that had failed.
  const own = useQuery({
    ...savedQuery,
    ...(!reads && { enabled: false }),
  }).data;

  // Each fold the object asks about, with the name it is remembered under.
  const preferences: [id: string, preference: string][] = [
    ...(shell?.groups ?? []).map(({ name }): [string, string] => [
      `group:${name}`,
      `group:${viewer}:${name}`,
    ]),
    ["core:resources", "resources"],
    ...(own?.folders ?? []).map(({ id }): [string, string] => [
      `space:${id}`,
      `space:${viewer}:${id}`,
    ]),
    ["core:loose", `space:${viewer}:loose`],
    ["core:recent", `recent:${viewer}`],
    ...guidesOf(shell).map(({ key }): [string, string] => [
      `guides:${key}`,
      `guides:${viewer}:${key}`,
    ]),
  ];
  const stored = useRailPreferences(preferences.map(([, name]) => name));
  const open = Object.fromEntries([
    ...preferences.map(([id], index) => [id, stored[index] !== "closed"]),
    ...[...folds.folds].map(([path, unfolded]) => [`page:${path}`, unfolded]),
  ]) as Record<string, boolean>;

  // A folder keeps more than open or closed (nav-contract/folders.ts).
  const folders = [
    ...new Set(
      (shell?.groups ?? []).flatMap(({ name, pages }) =>
        pages.flatMap(({ folder }) =>
          folder === undefined ? [] : [folderId(name, folder.name)],
        ),
      ),
    ),
  ];
  const folderFold = (id: string) => `${id}:${viewer}`;
  const keptFolds = useRailPreferences(folders.map(folderFold));
  const folderFolds = Object.fromEntries(
    folders.map((id, index) => [id, keptFolds[index] ?? ""]),
  );

  const input: NavInput = {
    shell,
    brand,
    person: me?.kind,
    viewing: viewing === undefined ? undefined : viewing !== null,
    team: savedTeam,
    askedTeam: homeTeam,
    home,
    open,
    folds: folderFolds,
    path: address,
    folder: typeof folder === "string" ? folder : undefined,
    entity: page && { path: page.path, parameter: page.parameter },
    compact,
    place,
    beside,
    space: own,
    recent: home?.recent?.items.filter(({ kind }) => kind === "page"),
  };
  const uncounted = navObject(input);
  // Which page is open is not known before an entity page is read.
  const passed =
    page === undefined && address.startsWith("/pages/")
      ? []
      : passedFolds(uncounted, folderFolds).map(folderFold);
  const left = JSON.stringify(passed);
  useLayoutEffect(() => {
    for (const fold of JSON.parse(left) as string[])
      saveRailPreference(fold, "");
  }, [left]);
  const counts = useCounts(
    uncounted,
    shell,
    brand,
    // The drawer draws no bell; on a phone the top bar has its own.
    place !== "menu" &&
      me?.kind === "person" &&
      sectionOn(ui, "inbox") &&
      navChoice(shell).shows("alerts"),
  );
  const dark = useShownTheme() === "dark";
  const darkRail = useDarkRail();

  const mb: NavHost = {
    Link: HostLink,
    fold: (id, unfolded) => {
      const name = preferences.find(([each]) => each === id)?.[1];
      if (name !== undefined)
        saveRailPreference(name, unfolded ? "" : "closed");
      else if (folders.includes(id))
        saveRailPreference(folderFold(id), keptFold(uncounted, id, unfolded));
      else if (id.startsWith("page:")) folds.set(id.slice(5), unfolded);
    },
    team: (team) => {
      saveTeam(team);
      const destination = teamDestination({
        team,
        groups,
        curated,
        homeTeams: shell?.home_teams ?? [],
        space: ownSpace,
        address,
        openPath: page?.path,
        search,
      });
      // A new history entry, so Back returns to the page before.
      if (destination !== undefined) void navigate(destination);
    },
    dark: dark || darkRail,
    icon: navIcon,
    Select,
    NewSection,
  };
  return {
    nav: navObject({ ...input, counts }),
    mb,
    show: (entry: NavEntry) => {
      folds.set(entry.id.slice("page:".length), true);
    },
  };
}
