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
  Book,
  BookMarked,
  BookOpen,
  ChevronRight,
  FileCode2,
  House,
  Layers,
  Menu,
  ChevronsLeft,
  ChevronsRight,
  Search,
  Settings,
  Sigma,
  Database,
  Send,
  Tags,
  UserRound,
  X,
} from "lucide-react";
import {
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useId,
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
import { brandFile, type Brand } from "./brand";
import {
  chooseTheme,
  meQuery,
  saveDemoTheme,
  type ThemeChoice,
  useShownTheme,
} from "./theme";
import { HelpLink } from "../guides/help-link";
import { GUIDES_TITLE, useGuidesPlace } from "../guides/place";
import { appAt } from "../apps/contract";
import { useAppTitle } from "../apps/title";
import { shellQuery } from "../pages/data";
import { ShellPages, TeamMenu, useRailPreference } from "../pages/rail";
import { CatalogTree, NAV_HEADING, ReportsTree } from "./tree";
import { PolicyTagsNav } from "../catalog/policy-tags/nav";
import { DataSourcesNav, ReverseEtlNav } from "./pipeline-navigation";
import { ModelFoldersNav } from "../catalog/models/folder-tree";
import { useViewing } from "./viewing";
import { pathOn, sectionOn, useGroupsOn, useSectionOn, useUi } from "./ui";
import { isSettingsPath, settingsGroups } from "../settings/navigation";
import { AlertsBell } from "./alerts-bell";
import { TopBarActions } from "./page-actions";
import {
  RESOURCE_SECTIONS,
  type ResourceSection,
  resourceSection,
  sectionOf,
  sourceLineageNode,
} from "./section";

// `nav-item` marks the rail's own items, whose selected one the look's nav_item style draws.
const CONTROL =
  "nav-item flex h-8 min-w-0 items-center gap-2.5 rounded-nav-item px-2 text-ink-secondary hover:bg-state-hover hover:text-ink pointer-coarse:h-(--tap)";
const ITEM =
  CONTROL +
  " aria-[current=page]:bg-nav-highlight aria-[current=page]:font-medium aria-[current=page]:text-ink";
// `nav-icon` marks an item that is only its icon, which a brand's large items never pad.
const ICON_ONLY = "nav-icon w-8 justify-center px-0 pointer-coarse:w-(--tap)";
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

const SIDE_COLUMN =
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
const useDarkRail = () => useSyncExternalStore(subscribeRail, readDarkRail);

function Logo({
  brand,
  compact,
  phone = false,
}: {
  brand: Brand;
  compact: boolean;
  /** In the top bar: below 480 px only the mark, so the section and buttons fit. */
  phone?: boolean;
}) {
  const darkRail = useDarkRail();
  const dark = useShownTheme() === "dark" || darkRail;
  const logo = brandFile(brand, "logo", dark);
  const mark = brandFile(brand, "mark", dark);
  const full = phone ? "max-[30rem]:hidden" : "";
  const small = phone ? "hidden max-[30rem]:inline" : "";
  const homeOn = useSectionOn("home");
  // In the column the logo gives way, so its buttons stay inside at any width.
  const className = `flex h-8 min-w-0 items-center text-ink ${compact ? "rail-head justify-center" : ""} ${phone ? "topbar-logo shrink-0" : ""}`;
  const frame = (children: ReactNode) =>
    homeOn ? (
      <Link to="/" aria-label={`${brand.name} home`} className={className}>
        {children}
      </Link>
    ) : (
      <span className={className}>{children}</span>
    );
  return frame(
    <>
      {logo === undefined || mark === undefined ? (
        compact ? (
          <span className="truncate font-semibold">{brand.name.charAt(0)}</span>
        ) : (
          <>
            <span className={`truncate font-semibold ${full}`}>
              {brand.name}
            </span>
            {phone && (
              <span className={`font-semibold ${small}`}>
                {brand.name.charAt(0)}
              </span>
            )}
          </>
        )
      ) : compact ? (
        <img src={mark} alt={brand.name} className="size-6" />
      ) : (
        <>
          <img
            src={logo}
            alt={brand.name}
            className={`h-(--logo-height) w-auto min-w-0 object-contain object-left ${full}`}
          />
          {phone && <img src={mark} alt="" className={`size-6 ${small}`} />}
        </>
      )}
    </>,
  );
}

function NavItem({
  icon: Icon,
  label,
  compact,
  current,
  shortcut,
  children,
}: {
  icon: LucideIcon;
  label: string;
  compact: boolean;
  current: boolean;
  /** The key that opens this page from anywhere. */
  shortcut?: string;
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
    className: `${shortcut ? CONTROL : ITEM} ${compact ? ICON_ONLY : shortcut ? "" : "nav-item"}`,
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
        {!compact && shortcut !== undefined && (
          <kbd className="kbd nav-key pointer-coarse:hidden">{shortcut}</kbd>
        )}
      </>
    ),
  });
}

const SECTION_ICONS = {
  "/catalog": BookOpen,
  "/catalog/metrics": Sigma,
  "/catalog/datasets": Layers,
  "/catalog/models": FileCode2,
  "/catalog/data-sources": Database,
  "/catalog/reverse-etl": Send,
  "/catalog/terms": BookMarked,
  "/catalog/policy-tags": Tags,
} satisfies Record<ResourceSection["to"], LucideIcon>;

const workspaceLinks = RESOURCE_SECTIONS.map((section) => ({
  ...section,
  icon: SECTION_ICONS[section.to],
}));

/** Open unless the reader closed it; remembered in this browser, or for the session when storage fails. */
function useResourcesOpen() {
  const [value, save] = useRailPreference("resources");
  return [
    value !== "closed",
    (open: boolean) => {
      save(open ? "" : "closed");
    },
  ] as const;
}

/** The project's resources: a group the reader can fold away, like the Pages groups. */
function PrimaryLinks({ compact }: { compact: boolean }) {
  const { node } = useParams({ strict: false });
  const active = useLocation({
    select: ({ pathname }) => resourceSection(pathname, node)?.to,
  });
  const [openInColumn, setOpen] = useResourcesOpen();
  const list = useId();
  const guides = useGuidesPlace();
  const ui = useUi();
  const catalogOn = sectionOn(ui, "catalog");
  // The core's guides always exist, so Guides shows in every project that
  // serves pages: every guide is a page.
  const guidesOn = sectionOn(ui, "pages");
  // As with page groups, the fold lives in the open column only: the rail
  // shows every resource under a line and keeps the fold for later.
  const open = compact || openInColumn;
  if (!catalogOn && !guidesOn) return null;
  const guidesItem = (
    <li key="/guides">
      <NavItem
        icon={Book}
        label={GUIDES_TITLE}
        compact={compact}
        current={guides.path === "/guides"}
      >
        {({ content, ...props }) => (
          <Link
            to="/guides"
            activeOptions={{ exact: true, includeSearch: false }}
            activeProps={{}}
            {...props}
            aria-current={
              props["aria-current"] ?? (guides.inGuides ? "true" : undefined)
            }
            className={`${props.className} aria-[current=true]:font-medium aria-[current=true]:text-ink ${compact ? "aria-[current=true]:bg-sunken" : ""}`}
          >
            {content}
          </Link>
        )}
      </NavItem>
    </li>
  );
  return (
    <nav
      aria-label="Main"
      className={compact ? "mt-1.5 border-t border-border pt-3" : undefined}
    >
      {!compact && (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={list}
          className={`${NAV_HEADING} flex w-full cursor-pointer items-center justify-between gap-2 rounded-nav-item text-left hover:text-ink pointer-coarse:min-h-(--tap)`}
          onClick={() => {
            setOpen(!open);
          }}
        >
          <span className="min-w-0 truncate">Resources</span>
          <ChevronRight
            size={16}
            strokeWidth={1.75}
            aria-hidden="true"
            className={open ? "shrink-0 rotate-90" : "shrink-0"}
          />
        </button>
      )}
      <ul id={list} hidden={!open} className="flex flex-col gap-0.5">
        {open &&
          (catalogOn ? workspaceLinks : []).flatMap((item) => [
            <li key={item.to}>
              <NavItem
                icon={item.icon}
                label={item.label}
                compact={compact}
                current={active === item.to}
              >
                {({ content, ...props }) => (
                  <Link
                    to={item.to}
                    activeOptions={{ exact: true }}
                    activeProps={{}}
                    {...props}
                  >
                    {content}
                  </Link>
                )}
              </NavItem>
            </li>,
            // Guides, which holds the Metrics Book, comes right after Terms.
            item.to === "/catalog/terms" && guidesOn && guidesItem,
          ])}
        {open && !catalogOn && guidesOn && guidesItem}
      </ul>
    </nav>
  );
}

/**
 * The navigation of the section the reader is in, and of no other. What belongs
 * to the catalog as a whole has none: its own page, which lists every area
 * itself, a metric's or a dataset's lineage, and a report's page in the catalog.
 */
function SectionNav() {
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

function SettingsRail({ compact }: { compact: boolean }) {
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
function Account({
  compact,
  brand,
  inSettings,
  desktop,
}: {
  compact: boolean;
  brand: Brand;
  inSettings: boolean;
  /** From 1024 px "Help for this page" sits here; below, the top bar has it. */
  desktop: boolean;
}) {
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
        className={`flex items-center gap-1 ${compact ? "flex-col-reverse" : ""}`}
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
        {desktop && (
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

/** The whole column's contents: from laptop width beside the page, on a tablet or phone in the drawer. */
function focusCurrentSearch(event: MouseEvent<HTMLAnchorElement>) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const field = document.getElementById("catalog-search-query");
  if (!field) return;
  event.preventDefault();
  event.currentTarget.closest("dialog")?.close();
  field.focus();
}

function NavContent({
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
  const section = useLocation({
    select: (location) => location.pathname.split("/")[1],
  });
  const ui = useUi();
  const withGroups = useGroupsOn();
  return (
    <div
      className={`flex h-full min-h-0 flex-col ${compact ? "items-center" : ""}`}
    >
      <div
        className={`flex shrink-0 items-center gap-2 px-2 pt-[calc(var(--space-2)+var(--safe-top))] pb-3 ${compact ? "flex-col" : "justify-between pl-4"}`}
      >
        <Logo brand={brand} compact={compact} />
        <div
          className={`flex shrink-0 items-center gap-1 ${compact ? "flex-col" : "ml-auto"}`}
        >
          {desktop && (
            <AlertsBell
              className={`${ITEM} ${ICON_ONLY} rail-head text-ink-secondary`}
            />
          )}
          {edge}
        </div>
      </div>
      {desktop && inSettings ? (
        <SettingsRail compact={compact} />
      ) : (
        <>
          {sectionOn(ui, "search") && (
            <div className="shrink-0 px-2 pb-2">
              <NavItem
                icon={Search}
                label="Search"
                compact={compact}
                current={section === "search"}
                shortcut="/"
              >
                {({ content, ...props }) => (
                  <Link
                    to="/search"
                    onClick={focusCurrentSearch}
                    activeProps={{}}
                    {...props}
                    className={`${props.className} nav-search rail-head ${compact ? "" : "border border-border bg-surface"} ${desktop ? "" : "drawer-search"}`}
                  >
                    {content}
                  </Link>
                )}
              </NavItem>
            </div>
          )}
          <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-2">
            {withGroups && (
              <div className="pt-2 empty:hidden">
                <TeamMenu compact={compact} />
              </div>
            )}
            <ul className="flex flex-col pt-2">
              {sectionOn(ui, "home") && (
                <li>
                  <NavItem
                    icon={House}
                    label="Home"
                    compact={compact}
                    current={section === ""}
                  >
                    {({ content, ...props }) => (
                      <Link
                        to="/"
                        activeOptions={{ exact: true, includeSearch: false }}
                        activeProps={{}}
                        {...props}
                      >
                        {content}
                      </Link>
                    )}
                  </NavItem>
                </li>
              )}
            </ul>
            {withGroups && (
              <div className="flex flex-col gap-2 py-2">
                <ShellPages compact={compact} />
              </div>
            )}
            <PrimaryLinks compact={compact} />
            {!compact && (
              <div className="mt-2 border-t border-border pt-2 pb-3 empty:hidden">
                <SectionNav />
              </div>
            )}
          </div>
        </>
      )}
      <div className="shrink-0 border-t border-border px-2 pt-2 pb-[calc(var(--space-2)+var(--safe-bottom))]">
        <Account
          compact={compact}
          brand={brand}
          inSettings={inSettings}
          desktop={desktop}
        />
        <DemoNotice placement={compact ? "compact" : "rail"} />
      </div>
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

/**
 * The navigation's space while the brand loads: the bar's height on a phone
 * and the column's width on a wide screen, so the screen never moves sideways
 * or down when the navigation arrives.
 */
export function NavigationSpace() {
  const darkRail = useDarkRail();
  const [collapsed] = useSideCollapsed();
  useStoredWidth();
  return (
    <>
      <div
        aria-hidden="true"
        className={`${PHONE_BAR} ${darkRail ? "dark" : ""}`}
      >
        <span className={`${ITEM} ${ICON_ONLY}`} />
      </div>
      <div
        aria-hidden="true"
        className={`${SIDE_COLUMN} ${sideWidth(collapsed)} ${darkRail ? "dark" : ""}`}
      />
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
  const searchOn = useSectionOn("search");
  useEffect(() => {
    setOpen(false);
  }, [path, search, hash]);
  useEffect(() => {
    if (open) drawer.current?.showModal();
    else if (drawer.current?.open) drawer.current.close();
  }, [open]);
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
        <Logo brand={brand} compact={false} phone />
        <TopBarSection />
        <DemoNotice placement="mobile" />
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <HelpLink
            className={`${ITEM} ${ICON_ONLY} cursor-pointer`}
            size={18}
          />
          <TopBarActions className={`${ITEM} ${ICON_ONLY} cursor-pointer`} />
          <AlertsBell size={18} className={`${ITEM} ${ICON_ONLY}`} />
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
          className={`navigation-sidebar look-rail m-0 h-dvh max-h-dvh w-72 max-w-[85vw] border-r border-border bg-page text-ink backdrop:bg-(--scrim) ${darkRail ? "dark" : ""}`}
          onClose={() => {
            setOpen(false);
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) setOpen(false);
          }}
        >
          {open && (
            <NavContent
              brand={brand}
              compact={false}
              edge={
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
              }
            />
          )}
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
