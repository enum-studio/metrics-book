import { entryOn, uiOf } from "../shell/ui";
import {
  Activity,
  BookOpenText,
  Boxes,
  ChartColumnIncreasing,
  ChartNoAxesCombined,
  ChevronRight,
  CircleDollarSign,
  Filter,
  LayoutDashboard,
  LayoutGrid,
  Minus,
  Package,
  Repeat2,
  ShoppingBag,
  Target,
  UserRoundPlus,
  UsersRound,
} from "lucide-react";
import {
  type ChangeEvent,
  type ReactNode,
  useId,
  useSyncExternalStore,
} from "react";
import { formatValue } from "@metrics-book/charts";
import { noEntity } from "@metrics-book/charts/page-queries";
import { useQuery } from "@tanstack/react-query";
import {
  Link,
  useLinkProps,
  useLocation,
  useNavigate,
  useParams,
} from "@tanstack/react-router";
import { ownHomeQuery } from "../api/curation";
import {
  appHref,
  currentEntry,
  isAppEntry,
  type ShellAppEntry,
} from "../apps/contract";
import type { OwnHome } from "../home/data";
import { metricQuery } from "../catalog/values/queries";
import { brandQuery } from "../shell/brand";
import { Select } from "../shell/page";
import { meQuery } from "../shell/theme";
import { sentence } from "../shell/text";
import {
  pageAddress,
  SubPages,
  subPageOpen,
  SubPagesToggle,
  useOpenAddress,
  useSubPageFolds,
} from "../shell/sub-pages";
import { NAV_HEADING, NAV_ROW } from "../shell/tree";
import {
  badgeQuery,
  pageQuery,
  shellQuery,
  type Badge,
  type Shell,
  type ShellPage,
} from "./data";
import { withEntity } from "./entity";
import type { PageFilters } from "./filters";
import { shellIcons } from "./shell-icons";
import { usePageFilters } from "./use-filters";
import { personViewer } from "./viewer";
import { SpaceGroups, useOwnSpace } from "../space/rail";
import { SPACE_TITLE } from "../space/title";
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

/** One screen of an app: the app draws it, so it has no tabs and no badge. */
function AppRow({
  entry,
  current,
  compact,
}: {
  entry: ShellAppEntry;
  current: boolean;
  compact: boolean;
}) {
  const Icon = appIcon(entry);
  const link = useLinkProps({
    to: "/apps/$app/$",
    params: { app: entry.app, _splat: entry.path.slice(1) },
    // Hovering a page reads it ahead; nothing of an app is asked before it opens.
    preload: false,
    title: compact ? entry.label : undefined,
    className: `${NAV_ROW} flex-1 ${compact ? "justify-center" : "nav-item"}`,
    activeProps: {},
  });
  return (
    <li className="flex items-center">
      {/* A Link marks every row that leads to the address. Two may lead to one
          screen, and only the caller knows which of them is the open one. */}
      <a {...link} aria-current={current ? "page" : undefined}>
        <Icon
          size={16}
          strokeWidth={1.75}
          aria-hidden="true"
          className="shrink-0"
        />
        <span className={compact ? "sr-only" : "min-w-0 flex-1 truncate"}>
          {entry.label}
        </span>
      </a>
    </li>
  );
}

/** A badge waits for its metric's format before it draws the number. */
function Count({
  badge,
  filters,
  children,
}: {
  badge: Badge;
  filters: PageFilters;
  children: (count: ReactNode) => ReactNode;
}) {
  const { data: brand } = useQuery(brandQuery);
  const { data, error } = useQuery(badgeQuery(badge, filters));
  const metric = useQuery(metricQuery(`${badge.dataset}.${badge.metric}`));
  const failure = error ?? metric.error;
  // Why it failed is said on the page itself: the entry only marks it.
  if (failure !== null)
    return children(
      <span
        data-badge-unavailable
        title="This number is not available right now"
        className="ml-auto text-ink-muted"
      >
        <Minus size={12} strokeWidth={1.75} aria-hidden="true" />
        <span className="sr-only">Number not available</span>
      </span>,
    );
  if (
    data === undefined ||
    data === null ||
    brand === undefined ||
    metric.data === undefined
  )
    return children(null);
  return children(
    <span data-badge className="badge ml-auto tabular-nums">
      {formatValue(data, metric.data.format, brand)}
    </span>,
  );
}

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

export function useRailPreference(preference: string) {
  const key = `mb-page-rail:${preference}`;
  const value = useSyncExternalStore(subscribeRailPreferences, () =>
    railPreference(preference),
  );
  return [
    value,
    (next: string) => {
      try {
        if (next) localStorage.setItem(key, next);
        else localStorage.removeItem(key);
        sessionPreferences.delete(key);
      } catch {
        sessionPreferences.set(key, next);
      }
      for (const listener of listeners) listener();
    },
  ] as const;
}

type ShellGroup = Shell["groups"][number];

/**
 * The definition of the page the address opens, once the page has read it: it
 * names the entity page, such as products/[product], an entity's address opens.
 */
function useOpenPage() {
  const { _splat: path = "" } = useParams({ strict: false });
  return useQuery({ ...pageQuery(path), enabled: false }).data;
}

function PageGroup({
  group,
  openApp,
  compact,
  filters,
  first,
  viewer,
}: {
  group: ShellGroup;
  /** The app's screen that is open, of all the groups. */
  openApp: ShellAppEntry | undefined;
  compact: boolean;
  filters: PageFilters | undefined;
  first: boolean;
  viewer: string;
}) {
  const path = useOpenAddress();
  const open = useOpenPage();
  const lists = useId();
  const folds = useSubPageFolds();
  const [collapsed, setCollapsed] = useRailPreference(
    `group:${viewer}:${group.name}`,
  );
  // The fold lives in the open column only: the rail shows every
  // destination, with a line between groups, and keeps the fold for later.
  const expanded = compact || collapsed !== "closed";
  return (
    <section
      aria-label={group.name}
      className={
        compact && !first ? "mt-1.5 border-t border-border pt-3" : undefined
      }
    >
      {!compact && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={lists}
          className={`${NAV_HEADING} flex w-full cursor-pointer items-center justify-between gap-2 rounded-nav-item text-left hover:text-ink pointer-coarse:min-h-(--tap) ${first ? "pt-0" : ""}`}
          onClick={() => {
            setCollapsed(expanded ? "closed" : "");
          }}
        >
          <span className="min-w-0 truncate">{group.name}</span>
          <ChevronRight
            size={16}
            strokeWidth={1.75}
            aria-hidden="true"
            className={expanded ? "shrink-0 rotate-90" : "shrink-0"}
          />
        </button>
      )}
      <ul
        id={lists}
        hidden={!expanded}
        className={expanded ? "flex flex-col" : undefined}
      >
        {expanded &&
          group.pages.map((page, index) => {
            if (isAppEntry(page))
              return (
                <AppRow
                  key={`app:${page.app}/${page.screen ?? ""}`}
                  entry={page}
                  current={page === openApp}
                  compact={compact}
                />
              );
            if (page.app === "goals")
              return (
                <li key="app:goals" className="flex items-center">
                  <Link
                    to="/goals"
                    title={compact ? "Goals" : undefined}
                    className={`${NAV_ROW} flex-1 ${compact ? "justify-center" : "nav-item"}`}
                    activeProps={{ "aria-current": "page" }}
                  >
                    <Target
                      size={16}
                      strokeWidth={1.75}
                      aria-hidden="true"
                      className="shrink-0"
                    />
                    <span
                      className={
                        compact ? "sr-only" : "min-w-0 flex-1 truncate"
                      }
                    >
                      Goals
                    </span>
                  </Link>
                </li>
              );
            const Icon = pageIcon(page);
            // An entity page's tabs are read for the open entity, so they
            // show while one is open.
            const entity = page.path.includes("[");
            const key = entity ? open?.parameter : null;
            const tabs = !entity
              ? page.subpages
              : key != null && !noEntity(key)
                ? page.subpages.map((tab) => ({
                    ...tab,
                    path: withEntity(tab.path, key.name, key.value),
                  }))
                : [];
            const here =
              path === pageAddress(page.path) || open?.path === page.path;
            const current = here || subPageOpen(tabs, path);
            const subpages = `${lists}-${String(index)}`;
            const unfolded = folds.isOpen(page.path, current);
            const link = (count: ReactNode) => (
              <Link
                to="/pages/$"
                params={{ _splat: page.path }}
                title={compact ? page.title : undefined}
                className={`${NAV_ROW} flex-1 aria-[current=true]:font-medium aria-[current=true]:text-ink ${compact ? "justify-center aria-[current=true]:bg-sunken" : "nav-item"}`}
                aria-current={here ? "page" : current ? "true" : undefined}
                activeOptions={{ exact: true }}
                activeProps={{}}
                onClick={() => {
                  if (tabs.length > 0) folds.show(page.path);
                }}
              >
                <Icon
                  size={16}
                  strokeWidth={1.75}
                  aria-hidden="true"
                  className="shrink-0"
                />
                <span
                  className={compact ? "sr-only" : "min-w-0 flex-1 truncate"}
                >
                  {page.title}
                </span>
                {count}
              </Link>
            );
            return (
              <li key={page.path} className="flex flex-wrap items-center">
                {!compact && page.badge !== null && filters !== undefined ? (
                  <Count badge={page.badge} filters={filters}>
                    {link}
                  </Count>
                ) : (
                  link(null)
                )}
                {!compact && tabs.length > 0 && (
                  <SubPagesToggle
                    title={page.title}
                    controls={subpages}
                    open={unfolded}
                    onToggle={() => {
                      folds.toggle(page.path, current);
                    }}
                  />
                )}
                <SubPages
                  subpages={tabs}
                  compact={compact}
                  id={subpages}
                  open={unfolded}
                />
              </li>
            );
          })}
      </ul>
    </section>
  );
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
  const pageTeams = new Set(groups.flatMap((group) => group.teams ?? []));
  const curated = person && !home?.fallback ? (home?.sections ?? []) : [];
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

/**
 * The Team switcher, above Home: the team it names decides what Home and the
 * Pages below it show.
 */
export function TeamMenu({ compact = false }: { compact?: boolean }) {
  const navigate = useNavigate();
  const { shell, me, groups, curated, choices, selected, saveTeam } =
    useTeamChoice();
  const space = useOwnSpace();
  const address = useOpenAddress();
  const open = useOpenPage();
  const search = useLocation({ select: (location) => location.search });
  if (me === undefined || choices.size === 0) return null;
  return (
    <TeamSwitcher
      // A native select keeps the shown text of its chosen option from
      // when it was drawn; a new first choice draws it afresh.
      key={space ? "space" : "all"}
      compact={compact}
      teams={choices}
      selected={selected}
      first={space ? SPACE_TITLE : "All teams"}
      onChange={(team) => {
        saveTeam(team);
        const destination = teamDestination({
          team,
          groups,
          curated,
          homeTeams: shell.data?.home_teams ?? [],
          space,
          address,
          openPath: open?.path,
          search,
        });
        // A new history entry, so Back returns to the page before.
        if (destination !== undefined) void navigate(destination);
      }}
    />
  );
}

/** Team preferences change how the server-provided Pages links are grouped. */
export function ShellPages({ compact = false }: { compact?: boolean }) {
  const filters = usePageFilters();
  const { groups: all, selected, viewer } = useTeamChoice();
  const space = useOwnSpace();
  const address = useLocation({ select: (location) => location.pathname });
  const apps = useQuery(shellQuery).data?.apps;
  // The Metrics Book sits at the bottom of the sidebar, below Pages.
  const groups = all.filter((group) => group.book !== true);
  // A person's first choice is their own space: the groups for everyone
  // follow it, and a team's groups wait for that team. Anyone else, and a
  // person viewing as another, still sees every group under All teams; the
  // catalog's Pages lists every page either way.
  const shown = groups.filter(
    (group) =>
      (selected === "" && !space) ||
      group.teams === undefined ||
      group.teams.includes(selected),
  );
  const openApp = currentEntry(
    shown.flatMap(({ pages }) => pages.filter(isAppEntry)),
    apps,
    address.replace(/\/$/u, ""),
  )?.entry;
  return (
    <>
      {space && selected === "" && (
        <SpaceGroups compact={compact} viewer={viewer} />
      )}
      {shown.length > 0 && (
        <nav aria-label="Pages" className={compact ? "space-y-1" : undefined}>
          {shown.map((group, index) => (
            <PageGroup
              key={group.name}
              group={group}
              openApp={openApp}
              compact={compact}
              filters={filters}
              first={index === 0}
              viewer={viewer}
            />
          ))}
        </nav>
      )}
    </>
  );
}

function TeamSwitcher({
  compact,
  teams,
  selected,
  first,
  onChange,
}: {
  compact: boolean;
  teams: Map<string, string>;
  selected: string;
  /** The choice with no team: Your space for a person, else All teams. */
  first: string;
  onChange: (team: string) => void;
}) {
  const options = (
    <optgroup label="Switch team">
      <option value="">{first}</option>
      {[...teams].map(([id, label]) => (
        <option key={id} value={id}>
          {label}
        </option>
      ))}
    </optgroup>
  );
  const change = (event: ChangeEvent<HTMLSelectElement>) => {
    onChange(event.target.value);
  };
  if (!compact)
    return (
      <div className="team-switcher relative mb-1">
        <span className="team-label" aria-hidden="true">
          Team
        </span>
        <Select
          className="w-full"
          aria-label="Team"
          value={selected}
          onChange={change}
        >
          {options}
        </Select>
      </div>
    );
  return (
    <Select
      className={`team-switcher ${NAV_ROW} w-full justify-center`}
      triggerIcon={<UsersRound size={16} strokeWidth={1.75} />}
      aria-label="Team"
      title={teams.get(selected) ?? first}
      value={selected}
      onChange={change}
    >
      {options}
    </Select>
  );
}
