import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Link,
  useLocation,
  useNavigate,
  useParams,
} from "@tanstack/react-router";
import "./navigation.css";
import { DemoNotice } from "./demo-notice";
import type { LucideIcon } from "lucide-react";
import {
  ArrowLeft,
  Menu,
  ChevronsLeft,
  ChevronsRight,
  Search,
  Settings,
  UserRound,
  X,
} from "lucide-react";
import {
  type FocusEvent,
  type KeyboardEvent,
  lazy,
  type PointerEvent,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ThemeChoice as ThemeChoiceControl } from "../settings/theme-choice";
import { Select } from "./page";
import { api, read } from "../api/client";
import { takeProfile } from "../api/kept-answers";
import type { Brand } from "./brand";
import {
  chooseTheme,
  meQuery,
  saveDemoTheme,
  type ThemeChoice,
  useShownTheme,
} from "./theme";
import { HelpLink } from "../guides/help-link";
import { useGuidesPlace } from "../guides/place";
import { appAt } from "../apps/contract";
import { useAppTitle } from "../apps/title";
import { shellQuery } from "../pages/data";
import { CatalogTree, NAV_HEADING, ReportsTree } from "./tree";
import { PolicyTagsNav } from "../catalog/policy-tags/nav";
import { DataSourcesNav, ReverseEtlNav } from "./pipeline-navigation";
import { ModelFoldersNav } from "../catalog/models/folder-tree";
import { useViewing } from "./viewing";
import { pathOn, useSectionOn, useUi } from "./ui";
import { isSettingsPath, settingsGroups } from "../settings/navigation";
import { AlertsBell } from "./alerts-bell";
import { TopBarActions } from "./page-actions";
import {
  focusCurrentSearch,
  HostLink,
  ShowTabs,
  useDarkRail,
  useNavigation,
} from "./nav-host";
import { navChoice, ownSize, type OwnNav } from "./nav-contract/choice";
import { brandOf } from "./nav-contract/nav-object";
import { BrandLink } from "./nav-templates/brand";
import { CONTROL, ICON_ONLY, ITEM } from "./nav-templates/classes";
import { Side } from "./nav-templates/side";
import { resourceSection, sectionOf, sourceLineageNode } from "./section";

const MIN_WIDTH = 200;
const MAX_WIDTH = 480;
const WIDTH_KEY = "mb-nav-width";
const widthStep = 16;

/** The width goes on the root through the CSSOM, as the api's CSP refuses a style attribute. */
function applyWidth(width: number | undefined) {
  if (width === undefined)
    document.documentElement.style.removeProperty("--nav-width");
  else
    document.documentElement.style.setProperty(
      "--nav-width",
      `${String(width)}px`,
    );
}

function storedWidth(): number | undefined {
  const stored = Number(localStorage.getItem(WIDTH_KEY));
  return stored >= MIN_WIDTH && stored <= MAX_WIDTH ? stored : undefined;
}

/** Sets the remembered width before the first paint, so the column never changes size. */
function useStoredWidth() {
  useLayoutEffect(() => {
    applyWidth(storedWidth());
  }, []);
}

export const SIDE_COLUMN =
  "navigation-sidebar look-rail sticky top-(--viewing-bar) hidden h-[calc(100dvh-var(--viewing-bar))] shrink-0 bg-page lg:block";
const sideWidth = (collapsed: boolean) =>
  collapsed ? "w-13" : "w-(--nav-width)";
const PHONE_BAR =
  "look-rail sticky top-(--viewing-bar) z-20 flex h-(--top-bar) items-center gap-1.5 border-b border-border bg-surface px-2 pt-[var(--safe-top)] lg:hidden";

const sideListeners = new Set<() => void>();
function subscribeSide(listener: () => void) {
  sideListeners.add(listener);
  return () => {
    sideListeners.delete(listener);
  };
}

/**
 * Open or collapsed, remembered apart for the report page: a report starts with
 * the column out of its way, and stays as the reader last left it. The column,
 * its toggle, the `[` key and the command menu share it.
 */
export function useSideCollapsed() {
  const onReport = useLocation({
    select: (location) =>
      location.pathname.startsWith("/reports/") &&
      location.pathname !== "/reports/",
  });
  const key = onReport ? "mb-nav-collapsed-report" : "mb-nav-collapsed";
  const fallback = onReport ? "1" : "0";
  const value = useSyncExternalStore(
    subscribeSide,
    () => localStorage.getItem(key) ?? fallback,
  );
  return [
    value === "1",
    useCallback(
      (collapsed: boolean) => {
        localStorage.setItem(key, collapsed ? "1" : "0");
        for (const listener of sideListeners) listener();
      },
      [key],
    ),
  ] as const;
}

/** The drag handle on the column's right edge: a pointer or the arrow keys. */
function ResizeHandle() {
  const [width, setWidth] = useState(storedWidth);
  const dragging = useRef(false);
  const change = (next: number) => {
    const clamped = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, next));
    setWidth(clamped);
    applyWidth(clamped);
    localStorage.setItem(WIDTH_KEY, String(clamped));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowLeft: -widthStep, ArrowRight: widthStep }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const shown = event.currentTarget.parentElement?.offsetWidth ?? MIN_WIDTH;
    change(shown + step);
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the navigation"
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
      aria-valuenow={width}
      tabIndex={0}
      title="Drag to resize. Double-click to reset."
      className="group absolute inset-y-0 right-0 z-30 hidden w-1.5 cursor-col-resize touch-none justify-end lg:flex"
      onKeyDown={onKeyDown}
      onPointerDown={(event) => {
        event.preventDefault();
        dragging.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (dragging.current) change(event.clientX);
      }}
      onPointerUp={() => {
        dragging.current = false;
      }}
      onDoubleClick={() => {
        localStorage.removeItem(WIDTH_KEY);
        setWidth(undefined);
        applyWidth(undefined);
      }}
    >
      <span className="w-0.5 group-hover:bg-accent group-focus-visible:bg-accent group-active:bg-accent" />
    </div>
  );
}

/** One row of the Settings menu. */
function NavItem({
  icon: Icon,
  label,
  compact,
  current,
  children,
}: {
  icon: LucideIcon;
  label: string;
  compact: boolean;
  current: boolean;
  children: (props: {
    className: string;
    title: string | undefined;
    "aria-label": string | undefined;
    "aria-current": "page" | undefined;
    content: ReactNode;
  }) => ReactNode;
}) {
  return children({
    // A named row of the column: `nav-item` is what a brand's large items size.
    className: `${ITEM} ${compact ? ICON_ONLY : "nav-item"}`,
    title: compact ? label : undefined,
    "aria-label": compact ? label : undefined,
    "aria-current": current ? "page" : undefined,
    content: (
      <>
        <Icon
          size={16}
          strokeWidth={1.75}
          aria-hidden="true"
          className="shrink-0"
        />
        {!compact && <span className="min-w-0 flex-1 truncate">{label}</span>}
      </>
    ),
  });
}

/**
 * The navigation of the section the reader is in, and of no other. What belongs
 * to the catalog as a whole has none: its own page, which lists every area
 * itself, a metric's or a dataset's lineage, and a report's page in the catalog.
 */
export function SectionNav() {
  const path = useLocation({ select: ({ pathname }) => pathname });
  const { node, source } = useParams({ strict: false });
  const ui = useUi();
  if (!pathOn(ui, path)) return null;
  switch (resourceSection(path, node)?.to) {
    case "/catalog/metrics":
      return <CatalogTree section="metrics" />;
    case "/catalog/datasets":
      return <CatalogTree section="datasets" />;
    case "/catalog/terms":
      return <CatalogTree section="terms" />;
    case "/catalog/models":
      return <ModelFoldersNav />;
    case "/catalog/data-sources":
      return <DataSourcesNav node={sourceLineageNode(node) ?? source} />;
    case "/catalog/reverse-etl":
      return <ReverseEtlNav />;
    case "/catalog/policy-tags":
      return <PolicyTagsNav />;
  }
  if (path === "/reports" || path.startsWith("/reports/"))
    return <ReportsTree />;
  return null;
}

function useSettingsLinks() {
  const pathname = useLocation({
    select: (location) => location.pathname.replace(/\/$/u, ""),
  });
  const { data: me } = useQuery(meQuery);
  const ui = useUi();
  return {
    pathname,
    groups: settingsGroups(
      me?.may_admin === true || me?.kind === "anonymous",
      me?.kind === "anonymous",
      me?.may_open_secrets === true,
      me?.ask_in_search === true,
    )
      .map((group) => ({
        ...group,
        pages: group.pages.filter(({ to }) => pathOn(ui, to)),
      }))
      .filter((group) => group.pages.length > 0),
  };
}

function SettingsLinks({
  compact,
  pathname,
  groups,
}: ReturnType<typeof useSettingsLinks> & { compact: boolean }) {
  return (
    <nav aria-label="Settings sections" className="flex flex-col gap-4">
      {groups.map(({ heading, pages }) => (
        <section key={heading} aria-label={heading}>
          {!compact && <p className={NAV_HEADING}>{heading}</p>}
          <ul className="flex flex-col gap-0.5">
            {pages.map(({ icon, label, to }) => (
              <li key={to}>
                <NavItem
                  icon={icon}
                  label={label}
                  compact={compact}
                  current={pathname === to}
                >
                  {({ content, ...props }) => (
                    <Link to={to} activeOptions={{ exact: true }} {...props}>
                      {content}
                    </Link>
                  )}
                </NavItem>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </nav>
  );
}

export function SettingsRail({ compact }: { compact: boolean }) {
  const navigation = useSettingsLinks();
  return (
    <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-3">
      <NavItem
        icon={ArrowLeft}
        label="Back to workspace"
        compact={compact}
        current={false}
      >
        {({ content, ...props }) => (
          <Link to="/" {...props}>
            {content}
          </Link>
        )}
      </NavItem>
      <div className="mt-2 border-t border-border pt-2">
        <SettingsLinks {...navigation} compact={compact} />
      </div>
    </div>
  );
}

/** On a narrow screen the Settings menu is a page picker at the top. */
function PhoneSettingsNav() {
  const navigation = useSettingsLinks();
  const navigate = useNavigate();
  const pages = navigation.groups.flatMap(({ pages }) => [...pages]);
  const current = pages.find(({ to }) => to === navigation.pathname);
  return (
    <div className="phone-settings border-b border-border bg-surface px-4 py-2 lg:hidden">
      <Select
        className="w-full"
        aria-label="Settings page"
        value={current?.to ?? ""}
        onChange={(event) => {
          const page = pages.find(({ to }) => to === event.target.value);
          if (page !== undefined) void navigate({ to: page.to });
        }}
      >
        {current === undefined && <option value="">Settings</option>}
        {navigation.groups.map(({ heading, pages }) => (
          <optgroup key={heading} label={heading}>
            {pages.map(({ to, label }) => (
              <option key={to} value={to}>
                {label}
              </option>
            ))}
          </optgroup>
        ))}
      </Select>
    </div>
  );
}

/**
 * Saves a theme as the account menu does: a person's through PUT
 * /api/v1/me/preferences, the demo visitor's in this browser. Viewing as
 * someone changes nothing of theirs, their theme included.
 */
export function useThemeChoice({
  onError,
}: { onError?: (error: Error) => void } = {}) {
  const { data: me } = useQuery(meQuery);
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: (theme: ThemeChoice) =>
      read(
        api.PUT("/api/v1/me/preferences", {
          baseUrl: location.origin,
          body: { theme },
        }),
      ),
    onSuccess: (person) => {
      takeProfile(queryClient, person);
    },
    onError,
  });
  const { data: viewing = null } = useViewing();
  const viewingOther = viewing !== null;
  const choose = (theme: ThemeChoice) => {
    if (me?.kind === "anonymous") saveDemoTheme(theme);
    else if (viewingOther) chooseTheme(theme);
    else save.mutate(theme);
  };
  return { me, save, viewingOther, choose };
}

/**
 * The person's name opens Settings; the theme toggle sits beside it, and
 * from 1024 px "Help for this page" on a screen a guide names.
 */
export function Account({
  compact,
  brand,
  inSettings,
  desktop,
  inline = false,
}: {
  compact: boolean;
  brand: Brand;
  inSettings: boolean;
  /** From 1024 px "Help for this page" sits here; below, the top bar has it. */
  desktop: boolean;
  /** The icons side by side, at the end of a bar over the screen. */
  inline?: boolean;
}) {
  const help = useNavChoice().shows("help");
  const { me, save, choose } = useThemeChoice();
  const settingsOn = useSectionOn("settings");
  const dark = useShownTheme() === "dark";
  const person = me !== undefined && me.kind !== "anonymous";
  const name = person ? me.name || me.email : "Settings";
  return (
    <>
      {/* Only a theme that was not saved: the person just asked for it. */}
      {save.error !== null && !compact && (
        <p role="alert" className="px-2 pb-1 text-meta text-worse">
          {save.error.message}
        </p>
      )}
      <div
        className={`flex items-center gap-1 ${compact && !inline ? "flex-col-reverse" : ""}`}
      >
        {settingsOn && (
          <Link
            to="/settings"
            data-settings-link
            title={person ? `Settings for ${me.email}` : "Settings"}
            aria-label={compact ? "Settings" : undefined}
            aria-current={inSettings ? "page" : undefined}
            activeProps={{}}
            className={`${ITEM} nav-account ${compact ? ICON_ONLY : "h-10 min-w-0 flex-1 pointer-coarse:h-(--tap)"}`}
          >
            {person ? (
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-sunken text-meta font-medium text-ink">
                {name.slice(0, 1).toLocaleUpperCase()}
              </span>
            ) : (
              <UserRound
                className="size-6 shrink-0 p-0.5 text-ink-muted"
                strokeWidth={1.75}
                aria-hidden="true"
              />
            )}
            {!compact && (
              <span className="flex min-w-0 flex-1 flex-col leading-tight">
                <span className="truncate font-medium text-ink">{name}</span>
                {person && (
                  <span className="truncate text-meta text-ink-muted">
                    Settings
                  </span>
                )}
              </span>
            )}
            {!compact && (
              <Settings
                size={16}
                strokeWidth={1.75}
                aria-hidden="true"
                className="shrink-0 text-ink-muted"
              />
            )}
          </Link>
        )}
        {desktop && help && (
          <HelpLink
            className={`${ITEM} ${ICON_ONLY} shrink-0 cursor-pointer`}
            size={16}
          />
        )}
        <ThemeChoiceControl
          modes={brand.modes}
          dark={dark}
          disabled={me === undefined || save.isPending}
          className={`${ITEM} ${ICON_ONLY} shrink-0 cursor-pointer`}
          onChange={choose}
        />
      </div>
    </>
  );
}

/** Below a column, and at the foot of the drawer: the account and the sample data notice. */
export function AccountFoot({
  compact,
  ...props
}: {
  compact: boolean;
  brand: Brand;
  inSettings: boolean;
  desktop: boolean;
}) {
  return (
    <div className="shrink-0 border-t border-border px-2 pt-2 pb-[calc(var(--space-2)+var(--safe-bottom))]">
      <Account compact={compact} {...props} />
      <DemoNotice placement={compact ? "compact" : "rail"} />
    </div>
  );
}

/** The whole column's contents: from laptop width beside the page, on a tablet or phone in the drawer. */
export function NavContent({
  brand,
  compact,
  edge,
  desktop = false,
}: {
  brand: Brand;
  compact: boolean;
  edge: ReactNode;
  desktop?: boolean;
}) {
  const inSettings = useLocation({
    select: ({ pathname }) => isSettingsPath(pathname),
  });
  const { nav, mb, show } = useNavigation(
    brand,
    compact,
    desktop ? "side" : "menu",
  );
  return (
    <div
      className={`flex h-full min-h-0 flex-col ${compact ? "items-center" : ""}`}
    >
      <ShowTabs value={show}>
        <Side
          nav={nav}
          mb={mb}
          edge={edge}
          // The host's own panel of the open screen: no template draws one.
          panel={
            nav.panel?.replaces_entries === true ? (
              <SettingsRail compact={compact} />
            ) : (
              <SectionNav />
            )
          }
        />
      </ShowTabs>
      <AccountFoot
        compact={compact}
        brand={brand}
        inSettings={inSettings}
        desktop={desktop}
      />
    </div>
  );
}

/**
 * The compact rail's tooltip: each icon's label beside it, on hover and on
 * focus. The label comes from the icon's aria-label, title or hidden text; a
 * title moves to `data-rail-tip` so the browser's own tooltip does not show
 * twice. Placed through the CSSOM, as the CSP refuses a style attribute.
 */
function useRailTips(compact: boolean) {
  const tip = useRef<HTMLDivElement>(null);
  const [label, setLabel] = useState<string>();
  const show = (target: EventTarget) => {
    if (!compact || !(target instanceof Element)) return;
    const control = target.closest("a, button, select");
    const element = tip.current;
    if (control === null || element === null) return;
    const title = control.getAttribute("title");
    if (title) {
      control.setAttribute("data-rail-tip", title);
      control.removeAttribute("title");
    }
    const text = (
      control.getAttribute("data-rail-tip") ??
      control.getAttribute("aria-label") ??
      control.textContent
    ).trim();
    if (text === "") return;
    const box = control.getBoundingClientRect();
    element.style.setProperty("left", `${String(box.right + 10)}px`);
    element.style.setProperty("top", `${String(box.top + box.height / 2)}px`);
    setLabel(text);
  };
  const hide = () => {
    setLabel(undefined);
  };
  useEffect(() => {
    if (!compact) setLabel(undefined);
  }, [compact]);
  const shown = label !== undefined;
  useLayoutEffect(() => {
    const element = tip.current;
    // The top layer, as the page's sticky headings would cover the column's own.
    if (!shown || element === null || !("showPopover" in element)) return;
    element.showPopover();
    return () => {
      element.hidePopover();
    };
  }, [shown]);
  return {
    handlers: {
      onPointerOver: (event: PointerEvent<HTMLElement>) => {
        show(event.target);
      },
      onPointerLeave: hide,
      onFocus: (event: FocusEvent<HTMLElement>) => {
        show(event.target);
      },
      onBlur: hide,
    },
    tip: (
      <div
        ref={tip}
        popover="manual"
        className="rail-tip"
        aria-hidden="true"
        hidden={!shown}
      >
        {label}
      </div>
    ),
  };
}

/** What the project chose for the navigation, once the shell has answered. */
export function useNavChoice() {
  return navChoice(useQuery(shellQuery).data);
}

/** Whether there is a column to collapse: not with a navigation over the screen. */
export function useHasSidebar() {
  const ours = useSyncExternalStore(watchStanding, () => standing > 0);
  return useNavChoice().template === "side" || ours;
}

/** The left column on a wide screen: collapsible to a rail of icons and resizable by its edge. */
export function SideNav({ brand }: { brand: Brand }) {
  const darkRail = useDarkRail();
  const [collapsed, setCollapsed] = useSideCollapsed();
  useStoredWidth();
  const Toggle = collapsed ? ChevronsRight : ChevronsLeft;
  const label = collapsed ? "Expand the navigation" : "Collapse the navigation";
  const tips = useRailTips(collapsed);
  return (
    <aside
      aria-label="Navigation"
      data-compact={collapsed ? "" : undefined}
      className={`${SIDE_COLUMN} ${sideWidth(collapsed)} ${darkRail ? "dark" : ""}`}
      {...tips.handlers}
    >
      <NavContent
        brand={brand}
        compact={collapsed}
        desktop
        edge={
          <button
            type="button"
            aria-label={label}
            aria-expanded={!collapsed}
            aria-keyshortcuts="["
            title={collapsed ? undefined : `${label} ([)`}
            className={`${ITEM} ${ICON_ONLY} side-toggle rail-head shrink-0 cursor-pointer text-ink-muted`}
            onClick={() => {
              setCollapsed(!collapsed);
            }}
          >
            <Toggle size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
        }
      />
      {!collapsed && <ResizeHandle />}
      {tips.tip}
    </aside>
  );
}

const TEMPLATE_KEY = "mb-nav-template";
const NoNav = lazy(() => import("./nav-none"));

/** Said to an administrator alone: everyone else just sees ours. */
function DidNotStart({ className }: { className: string }) {
  const { data: me } = useQuery(meQuery);
  if (me?.kind !== "person" || !me.may_admin) return null;
  return (
    <p
      role="status"
      className={`rounded-md border border-border bg-surface px-3 py-2 text-xs ${className}`}
    >
      Your own navigation did not start, so the standard one is shown. Only
      administrators see this.
    </p>
  );
}

// Where ours stands in the place of a drawing over the screen, the column is
// there to collapse, whatever the project chose.
let standing = 0;
const standingChanged = new Set<() => void>();
const watchStanding = (listener: () => void) => {
  standingChanged.add(listener);
  return () => {
    standingChanged.delete(listener);
  };
};
const stand = (by: number) => {
  standing += by;
  for (const listener of standingChanged) listener();
};

/** Ours where a project's own drawing should stand, from 1024 px: at the side. */
export function OursInstead({ brand }: { brand: Brand }) {
  useEffect(() => {
    stand(1);
    return () => {
      stand(-1);
    };
  }, []);
  return (
    <>
      <SideNav brand={brand} />
      <DidNotStart className="fixed right-3 bottom-3 z-40 hidden max-w-sm shadow-md lg:block" />
    </>
  );
}

/** Ours in the phone's drawer, where the project's drawing should be. */
export function OursInDrawer({
  brand,
  edge,
}: {
  brand: Brand;
  edge: ReactNode;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <DidNotStart className="m-2 shrink-0" />
      <div className="min-h-0 flex-1">
        <NavContent brand={brand} compact={false} edge={edge} />
      </div>
    </div>
  );
}

// A project's own drawing, with the frame it runs in: only for one that has it.
// Code that does not load gives ours back, as a drawing that fails does.
const OwnNavigation = lazy(() =>
  import("./nav-frame/own").catch(() => ({
    default: (props: { brand: Brand; own: OwnNav }) => (
      <OursInstead brand={props.brand} />
    ),
  })),
);
const OwnMenu = lazy(() =>
  import("./nav-frame/own").then(
    ({ OwnMenu }) => ({ default: OwnMenu }),
    () => ({
      default: (props: { brand: Brand; own: OwnNav; edge: ReactNode }) => (
        <OursInDrawer brand={props.brand} edge={props.edge} />
      ),
    }),
  ),
);

/**
 * The navigation from 1024 px, as the project chose it. The choice is kept, so
 * the next load holds the right space before the shell has answered.
 */
export function DeskNav({ brand }: { brand: Brand }) {
  const { data: shell, errorUpdatedAt } = useQuery(shellQuery);
  const { template, own } = navChoice(shell);
  const kept =
    own === undefined ? template : `own:${own.place}:${String(own.size)}`;
  useEffect(() => {
    if (shell === undefined) return;
    if (kept === "side") localStorage.removeItem(TEMPLATE_KEY);
    else localStorage.setItem(TEMPLATE_KEY, kept);
  }, [shell, kept]);
  if (own !== undefined)
    return (
      <Suspense fallback={<OwnSpace place={own.place} size={own.size} />}>
        <OwnNavigation brand={brand} own={own} />
      </Suspense>
    );
  const remembered = shell === undefined ? rememberedSpace() : undefined;
  // A shell that cannot be read leaves no script to draw with: ours then. Asked
  // by errorUpdatedAt, which the refetch of a newly mounted reader keeps.
  if (remembered?.size !== undefined && errorUpdatedAt === 0)
    return <OwnSpace place={remembered.place} size={remembered.size} />;
  if (
    remembered?.size !== undefined ||
    (remembered?.place ?? template) === "side"
  )
    return <SideNav brand={brand} />;
  return (
    <Suspense fallback={<TopSpace />}>
      <NoNav brand={brand} />
    </Suspense>
  );
}

/** The space the last navigation took; a size only for a project's own drawing. */
function rememberedSpace(): { place: "side" | "top"; size?: number } {
  const kept = localStorage.getItem(TEMPLATE_KEY);
  const own = /^own:(side|top):(\d+)$/u.exec(kept ?? "");
  if (own === null) return { place: kept === null ? "side" : "top" };
  const place = own[1] === "top" ? "top" : "side";
  return { place, size: ownSize(place, Number(own[2])) };
}

/** A narrow column of a project's own drawing is as wide as ours. */
const NARROW = 52;
export const ownWidth = (collapsed: boolean, size: number) =>
  collapsed ? NARROW : size;

/** The space of a project's own drawing, while its code loads. */
export function OwnSpace({
  place,
  size,
}: {
  place: "side" | "top";
  size: number;
}) {
  const darkRail = useDarkRail();
  const [collapsed] = useSideCollapsed();
  const dark = darkRail ? "dark" : "";
  return place === "top" ? (
    <div
      aria-hidden="true"
      className={`navigation-sidebar top-nav look-rail box-content hidden lg:block ${dark}`}
      style={{ height: size }}
    />
  ) : (
    <div
      aria-hidden="true"
      className={`${SIDE_COLUMN} box-content ${dark}`}
      style={{ width: ownWidth(collapsed, size) }}
    />
  );
}

function TopSpace() {
  const darkRail = useDarkRail();
  return (
    <div
      aria-hidden="true"
      className={`top-nav look-rail hidden h-13 border-b border-border bg-surface lg:block ${darkRail ? "dark" : ""}`}
    />
  );
}

/**
 * The navigation's space while the brand loads: the bar's height on a phone,
 * and the column's width or the top bar's height on a wide screen, so the
 * screen never moves sideways or down when the navigation arrives.
 */
export function NavigationSpace() {
  const darkRail = useDarkRail();
  const [collapsed] = useSideCollapsed();
  useStoredWidth();
  const { place, size } = rememberedSpace();
  return (
    <>
      <div
        aria-hidden="true"
        className={`${PHONE_BAR} ${darkRail ? "dark" : ""}`}
      >
        <span className={`${ITEM} ${ICON_ONLY}`} />
      </div>
      {size !== undefined ? (
        <OwnSpace place={place} size={size} />
      ) : place === "side" ? (
        <div
          aria-hidden="true"
          className={`${SIDE_COLUMN} ${sideWidth(collapsed)} ${darkRail ? "dark" : ""}`}
        />
      ) : (
        <TopSpace />
      )}
    </>
  );
}

/**
 * "Sources" or "Guides / Read a data app": the section the page belongs
 * to, a link to its own page, and on a guide the guide's title. On that page
 * the bar carries the name and the page's large heading steps aside
 * (`shell.tsx` marks the root when they match).
 */
function TopBarSection() {
  const { node } = useParams({ strict: false });
  const path = useLocation({ select: (location) => location.pathname });
  const guides = useGuidesPlace();
  const ui = useUi();
  const apps = useQuery(shellQuery).data?.apps;
  const app = appAt(apps, path);
  const appTitle = useAppTitle();
  // The app's own name stays in the bar whatever title the app sets, which
  // gives way first where the two do not fit.
  if (app !== undefined)
    return (
      <>
        <span data-topbar-section className="topbar-section" title={app.label}>
          <span>{app.label}</span>
        </span>
        {appTitle !== "" && (
          <span
            data-topbar-title
            aria-current="page"
            className="topbar-section min-w-16! shrink-[1000000]"
            title={appTitle}
          >
            <bdi className="truncate">{appTitle}</bdi>
          </span>
        )}
      </>
    );
  // A guide is a project page, so only the shell knows it is in Guides.
  const section = sectionOf(path, node, guides.addresses);
  if (section === undefined || !pathOn(ui, section.to)) return null;
  const here = path.replace(/(.)\/$/u, "$1") === section.to;
  const guide = guides.guide;
  if (guide !== undefined)
    return (
      <>
        <Link
          to={section.to}
          data-topbar-section
          activeOptions={{ exact: true, includeSearch: false }}
          activeProps={{}}
          className="topbar-section shrink-0"
        >
          <span>{section.label}</span>
        </Link>
        <span
          data-topbar-title
          aria-current="page"
          className="topbar-section"
          title={guide.title}
        >
          <span>{guide.title}</span>
        </span>
      </>
    );
  return (
    <Link
      to={section.to}
      data-topbar-section
      aria-current={here ? "page" : undefined}
      activeOptions={{ exact: true, includeSearch: false }}
      activeProps={{}}
      className="topbar-section"
    >
      <span>{section.label}</span>
    </Link>
  );
}

/** The bar on a tablet or phone: the drawer's button, the logo and the section, the page's buttons, the bell and search. */
export function PhoneBar({ brand }: { brand: Brand }) {
  const darkRail = useDarkRail();
  const [open, setOpen] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);
  const path = useLocation({ select: (location) => location.pathname });
  const search = useLocation({ select: (location) => location.searchStr });
  const hash = useLocation({ select: (location) => location.hash });
  const choice = useNavChoice();
  const searchOn = useSectionOn("search") && choice.shows("search");
  const homeOn = useSectionOn("home");
  const dark = useShownTheme() === "dark";
  useEffect(() => {
    setOpen(false);
  }, [path, search, hash]);
  useEffect(() => {
    if (open) {
      drawer.current?.showModal();
      // Not the logo, the first link in it: a phone would draw the focus frame around that.
      drawer.current?.focus({ preventScroll: true });
    } else if (drawer.current?.open) drawer.current.close();
  }, [open]);
  const closeButton = (
    <button
      type="button"
      aria-label="Close the navigation"
      className={`${ITEM} ${ICON_ONLY} shrink-0 cursor-pointer`}
      onClick={() => {
        setOpen(false);
      }}
    >
      <X size={18} strokeWidth={1.75} aria-hidden="true" />
    </button>
  );
  return (
    <>
      <header
        className={`${PHONE_BAR} ${darkRail ? "dark" : ""}`}
        data-material-layer="bar"
      >
        <button
          type="button"
          aria-label="Open the navigation"
          className={`${ITEM} ${ICON_ONLY} cursor-pointer`}
          onClick={() => {
            setOpen(true);
          }}
        >
          <Menu size={18} strokeWidth={1.75} aria-hidden="true" />
        </button>
        <BrandLink
          brand={brandOf(brand, homeOn)}
          compact={false}
          phone
          mb={{ Link: HostLink, dark: dark || darkRail }}
        />
        <TopBarSection />
        <DemoNotice placement="mobile" />
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {choice.shows("help") && (
            <HelpLink
              className={`${ITEM} ${ICON_ONLY} cursor-pointer`}
              size={18}
            />
          )}
          <TopBarActions className={`${ITEM} ${ICON_ONLY} cursor-pointer`} />
          {choice.shows("alerts") && (
            <AlertsBell size={18} className={`${ITEM} ${ICON_ONLY}`} />
          )}
          {searchOn && (
            <Link
              to="/search"
              aria-label="Search"
              onClick={focusCurrentSearch}
              className={`${CONTROL} ${ICON_ONLY}`}
            >
              <Search size={18} strokeWidth={1.75} aria-hidden="true" />
            </Link>
          )}
        </div>
        <dialog
          ref={drawer}
          aria-label="Navigation"
          tabIndex={-1}
          className={`navigation-sidebar look-rail m-0 outline-none h-dvh max-h-dvh w-72 max-w-[85vw] border-r border-border bg-page text-ink backdrop:bg-(--scrim) ${darkRail ? "dark" : ""}`}
          onClose={() => {
            setOpen(false);
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) setOpen(false);
          }}
        >
          {open &&
            (choice.own === undefined ? (
              <NavContent brand={brand} compact={false} edge={closeButton} />
            ) : (
              <Suspense
                fallback={
                  <div className="flex justify-end p-2">{closeButton}</div>
                }
              >
                <OwnMenu
                  brand={brand}
                  own={choice.own}
                  edge={closeButton}
                  onClose={() => {
                    setOpen(false);
                  }}
                />
              </Suspense>
            ))}
        </dialog>
      </header>
      {isSettingsPath(path) && <PhoneSettingsNav />}
    </>
  );
}

/**
 * `/` when not typing: the shortcut for the search page. ⌘K (Ctrl+K) opens
 * the command menu instead (`keys.tsx`), whose last row opens search.
 */
export function isSearchShortcut(
  event: KeyboardEvent | globalThis.KeyboardEvent,
) {
  const typing =
    event.target instanceof HTMLElement &&
    (event.target.isContentEditable ||
      ["INPUT", "TEXTAREA", "SELECT"].includes(event.target.tagName));
  return (
    event.key === "/" &&
    !typing &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey
  );
}

/** Opens the search page from anywhere but a dialog; the page puts the caret in its own field. */
export function useSearchShortcut() {
  const navigate = useNavigate();
  const path = useLocation({ select: (location) => location.pathname });
  const searchOn = useSectionOn("search");
  useEffect(() => {
    const open = (event: globalThis.KeyboardEvent) => {
      if (!searchOn || !isSearchShortcut(event) || path === "/search") return;
      if (document.querySelector("dialog:modal") !== null) return;
      event.preventDefault();
      void navigate({ to: "/search", search: { q: "" } });
    };
    window.addEventListener("keydown", open);
    return () => {
      window.removeEventListener("keydown", open);
    };
  }, [path, navigate, searchOn]);
}
