import { shellIcons } from "../../pages/shell-icons";
import {
  appHref,
  currentEntry,
  isAppEntry,
  pagesOf,
  type ShellAppEntry,
} from "../../apps/contract";
import { segmentKey } from "@metrics-book/charts/page-filters";
import { noEntity } from "@metrics-book/charts/page-queries";
import type { OwnHome } from "../../home/data";
import {
  guideAddresses,
  guideForScreen,
  inGuides,
  shownSections,
} from "../../guides/place";
import { guidesOf } from "../../guides/types";
import type { MenuFolder, Shell, ShellPage } from "../../pages/data";
import { withEntity } from "../../pages/entity";
import { teamChoice } from "../../pages/rail";
import type { SavedFolder, SavedItem } from "../../saved/queries";
import { isSettingsPath } from "../../settings/navigation";
import { foldersIn, itemsIn } from "../../space/order";
import { brandFile, type Brand } from "../brand";
import { resourceSection, RESOURCE_SECTIONS } from "../section";
import { pageAddress } from "../sub-pages";
import { groupsOn, pathOn, sectionOn, uiOf } from "../ui";
import { navChoice } from "./choice";
import { folderId, foldersOf } from "./folders";
import { pageIconName, RESOURCE_ICONS, SAVED_ICONS } from "./icons";
import {
  CONTRACT,
  type NavBrand,
  type NavCount,
  type NavCurrent,
  type NavEntry,
  type NavObject,
  type NavPanel,
  type NavPanelId,
  type NavPlace,
  type NavTool,
} from "./types";
import { WORDS } from "./words";

type Group = Shell["groups"][number];
/** The Metrics Book's group: guides alone. */
type Book = Omit<Group, "pages"> & { pages: ShellPage[] };

export type NavInput = {
  /** The `/api/v1/shell` answer, or undefined before it has come. */
  shell: Shell | undefined;
  brand: Brand;
  /** `me.kind`, undefined before the profile has come. */
  person: "person" | "service_account" | "anonymous" | undefined;
  /** An administrator is viewing as someone; undefined until that is read. */
  viewing: boolean | undefined;
  /** The team the person chose last, or "". */
  team: string;
  /** The `team` search param. Only the home's address names one. */
  askedTeam?: unknown;
  /** The person's curated home, which adds teams. */
  home?: OwnHome;
  /** Folds the person made, by entry id. */
  open: Readonly<Record<string, boolean>>;
  /** The folders of groups the person folded or unfolded at this address, by id. */
  folds?: ReadonlyMap<string, boolean>;
  /** The open address as `useOpenAddress` writes it. */
  path: string;
  /** The `folder` search param of the person's space. */
  folder?: string;
  /**
   * The open page's definition, which names an entity page and its key. Until it
   * is read, the address and the shell's own paths say which entry is open.
   * Null where it could not be read: then none is.
   */
  entity?: {
    path: string;
    parameter?: { name: string; value: string } | null;
  } | null;
  compact: boolean;
  /** Where this navigation is drawn. */
  place: NavPlace;
  /** The host's panels stand beside the navigation, never in or in place of it. */
  beside?: boolean;
  /** The person's saved things, undefined until read. */
  space?: {
    folders: readonly SavedFolder[];
    items: readonly SavedItem[];
  };
  /** The pages the person opened last that they may still open, newest first. */
  recent?: readonly { target: string; label: string }[];
  /** The areas of the chosen team in the Metrics Book, once read. */
  bookAreas?: readonly { name: string; label: string }[];
  /** Counts by entry or tool id; one that is not there yet is left out. */
  counts?: Readonly<Record<string, NavCount>>;
};

/** A path of this origin, or nothing: never another host's address. */
const local = (href: string | null | undefined) =>
  href != null && /^\/(?![/\\])[^\\\p{Cc}]*$/u.test(href) ? href : undefined;

const pageHref = (path: string) =>
  pageAddress(path.split("/").map(encodeURIComponent).join("/"));

const marked = (current: NavCurrent | undefined) =>
  current === undefined ? {} : { current };

/** `parent` when something inside is the open one. */
const holding = (entries: readonly NavEntry[]) =>
  marked(
    entries.some((entry) => entry.current !== undefined) ? "parent" : undefined,
  );

const at = (path: string, to: string): NavCurrent | undefined =>
  path === to ? "page" : path.startsWith(`${to}/`) ? "section" : undefined;

const decoded = (path: string) => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

/**
 * Whether an address opens what is open. An address is encoded; the open one is
 * not under /pages/, and only in part elsewhere.
 */
function opens(href: string, path: string) {
  const to = decoded(href.split(/[?#]/u)[0] ?? "");
  const here = path.replace(/(.)\/$/u, "$1");
  return to === (here.startsWith("/pages/") ? here : decoded(here));
}

function counted(counts: NavInput["counts"], id: string) {
  const count = counts?.[id];
  // A number a screen reader would hear bare is not shown.
  return count === undefined || count.says.trim() === "" ? {} : { count };
}

/**
 * One app's screen as an entry. An app's name and count tell that it exists, so
 * only a person on their own account gets one; the api leaves them out too.
 */
export function appEntry(
  app: ShellAppEntry,
  input: NavInput,
  open?: ReturnType<typeof currentEntry>,
): NavEntry {
  // An entry with no screen opens the app's first; no screen's name is empty.
  const id = `app:${app.app}${app.screen === null ? "" : `/${app.screen}`}`;
  return {
    id,
    kind: "app",
    label: app.label,
    icon:
      app.icon !== null && shellIcons.has(app.icon) ? app.icon : "layout-grid",
    href: appHref(app.app, app.path),
    ...marked(open?.entry === app ? open.as : undefined),
    // Nothing waits in a paused app. Who paused it is said on its own screen: a
    // project's drawing gets this object, and is told no person's name.
    ...(app.paused === undefined
      ? counted(input.counts, id)
      : { note: WORDS.paused }),
  };
}

function goalsEntry(input: NavInput): NavEntry {
  const id = "resource:goals";
  return {
    id,
    kind: "goals",
    label: WORDS.goals,
    icon: "target",
    href: "/goals",
    ...marked(at(input.path, "/goals")),
    ...counted(input.counts, id),
  };
}

/**
 * The entity page or tab an address opens, such as `products/[product]` for
 * /pages/products/shoes, as the api picks it: a page of that very address comes
 * first, then the one whose other segments are the same.
 */
function entityAt(
  shell: Shell | undefined,
  path: string,
): NonNullable<NavInput["entity"]> | undefined {
  const paths = (shell?.groups ?? []).flatMap(({ pages }) =>
    pagesOf<ShellPage>(pages).flatMap((page) => [
      page.path,
      ...page.subpages.map((tab) => tab.path),
    ]),
  );
  if (
    !path.startsWith("/pages/") ||
    paths.some((to) => path === pageAddress(to))
  )
    return undefined;
  const parts = path.slice(pageAddress("").length).split("/");
  for (const to of paths) {
    const segments = to.split("/");
    const at = segments.findIndex((segment) => /^\[[^\]]+\]$/u.test(segment));
    const key = parts[at];
    if (
      key !== undefined &&
      key !== "" &&
      segments.length === parts.length &&
      segments.every(
        (segment, index) => index === at || segment === parts[index],
      )
    )
      return {
        path: to,
        parameter: {
          name: segments[at]?.slice(1, -1) ?? "",
          value: segmentKey(key),
        },
      };
  }
  return undefined;
}

function pageEntry(page: ShellPage, input: NavInput): NavEntry {
  const { path, entity } = input;
  // An entity page's tabs are read for the open entity, so they show while
  // one is open.
  const templated = page.path.includes("[");
  const key = templated ? entity?.parameter : null;
  const tabs = (
    !templated
      ? page.subpages.map((tab) => ({ tab, to: tab.path }))
      : key != null && !noEntity(key)
        ? page.subpages.map((tab) => ({
            tab,
            to: withEntity(tab.path, key.name, key.value),
          }))
        : []
  ).map(({ tab, to }): NavEntry => {
    const id = `page:${tab.path}`;
    return {
      id,
      kind: "tab",
      label: tab.tab,
      title: tab.title,
      href: pageHref(to),
      ...marked(path === pageAddress(to) ? "page" : undefined),
      ...counted(input.counts, id),
    };
  });
  const current =
    path === pageAddress(page.path) || entity?.path === page.path
      ? "page"
      : holding(tabs).current;
  const id = `page:${page.path}`;
  return {
    id,
    kind: "page",
    label: page.title,
    icon: pageIconName(page),
    href: pageHref(page.path),
    ...marked(current),
    ...counted(input.counts, id),
    ...(tabs.length > 0 &&
      !input.compact && {
        open: input.open[id] ?? current !== undefined,
        entries: tabs,
      }),
  };
}

const savedId = (kind: string, target: string) => `saved:${kind}/${target}`;

function spaceEntries(input: NavInput): NavEntry[] {
  const folders = input.space?.folders ?? [];
  const items = input.space?.items ?? [];
  const inSpace = input.path.replace(/\/$/u, "") === "/saved";
  const inFolder = (folder: string) =>
    marked(inSpace && input.folder === folder ? "page" : undefined);
  const spaceHref = (folder: string | null) =>
    folder === null ? "/saved" : `/saved?folder=${encodeURIComponent(folder)}`;
  const section = (folder: string | null, label: string): NavEntry => {
    const id = folder === null ? "core:loose" : `space:${folder}`;
    const rows: NavEntry[] = [
      ...itemsIn(items, folder).map((item): NavEntry => {
        // A block draws only in the space, and a link out of this origin is
        // not one the navigation opens: both open their section.
        const href = item.kind === "block" ? undefined : local(item.href);
        return {
          id: savedId(item.kind, item.target),
          kind: "item",
          label: item.label,
          icon: SAVED_ICONS[item.kind],
          href: href ?? spaceHref(folder),
          ...marked(
            href !== undefined && opens(href, input.path) ? "page" : undefined,
          ),
        };
      }),
      ...(folder === null ? [] : foldersIn(folders, folder)).map(
        (sub): NavEntry => ({
          id: `space:${sub.id}`,
          kind: "item",
          label: sub.name,
          icon: "folder",
          href: spaceHref(sub.id),
          ...inFolder(sub.id),
        }),
      ),
    ];
    if (folder !== null && rows.length === 0)
      rows.push({
        id: `core:empty/${folder}`,
        kind: "item",
        label: input.compact ? WORDS.emptyOf(label) : WORDS.empty,
        icon: "folder",
        href: spaceHref(folder),
        empty: true,
        ...inFolder(folder),
      });
    return {
      id,
      kind: "space",
      label,
      open: input.open[id] ?? true,
      ...holding(rows),
      entries: rows,
    };
  };
  return [
    ...foldersIn(folders, null).map((folder) =>
      section(folder.id, folder.name),
    ),
    ...(itemsIn(items, null).length > 0 ? [section(null, WORDS.loose)] : []),
  ];
}

/** This many of the pages opened last stand in the navigation. */
const RECENT_SHOWN = 5;

/**
 * The pages the person opened before the open one, without those drawn in their
 * own space just above, so that no page is marked or listed twice for it.
 */
function recentEntry(
  input: NavInput,
  groups: readonly Group[],
  space: readonly NavEntry[],
): NavEntry | undefined {
  const drawn = new Set(
    space.flatMap(({ open, entries = [] }) =>
      open === false ? [] : entries.map(({ id }) => id),
    ),
  );
  const icons = new Map(
    groups.flatMap(({ pages }) =>
      pagesOf<ShellPage>(pages).flatMap((page) =>
        [page, ...page.subpages].map((each): [string, string] => [
          each.path,
          pageIconName(page),
        ]),
      ),
    ),
  );
  const rows = (input.recent ?? [])
    .filter(
      ({ target }) =>
        input.path !== pageAddress(target) &&
        !drawn.has(savedId("page", target)),
    )
    .slice(0, RECENT_SHOWN)
    .map(({ target, label }): NavEntry => ({
      id: `recent:${target}`,
      kind: "item",
      label,
      icon: icons.get(target) ?? SAVED_ICONS.page,
      href: pageHref(target),
    }));
  const id = "core:recent";
  return rows.length === 0
    ? undefined
    : {
        id,
        kind: "space",
        label: WORDS.recent,
        open: input.open[id] ?? true,
        entries: rows,
      };
}

/** The Guides row and the tree under it, in the order `useGuideTree` draws. */
function guidesEntry(
  input: NavInput,
  book: Book | undefined,
  addresses: ReadonlySet<string>,
): NavEntry {
  const here = input.path.replace(/(.)\/$/u, "$1");
  const guide = (
    id: string,
    label: string,
    href: string,
    address: string = href,
  ): NavEntry => ({
    id,
    kind: "guide",
    label,
    href,
    ...marked(here === address ? "page" : undefined),
  });
  const page = ({ path, title }: { path: string; title: string }) =>
    guide(`guide:${path}`, title, pageHref(path), pageAddress(path));
  const [start, ...rest] = book?.pages ?? [];
  const sections = shownSections(guidesOf(input.shell), book).map(
    (section, index): NavEntry => {
      const entries = [
        ...(index === 0
          ? [guide("core:guides", WORDS.overview, "/guides")]
          : []),
        ...(section.key === "book"
          ? [
              ...(book === undefined
                ? []
                : [guide("core:book", WORDS.overview, "/book")]),
              ...(start === undefined ? [] : [page(start)]),
              ...(input.bookAreas ?? []).map((area) =>
                guide(
                  `area:${area.name}`,
                  area.label,
                  `/book/areas/${encodeURIComponent(area.name)}`,
                  `/book/areas/${area.name}`,
                ),
              ),
              ...rest.map(page),
            ]
          : []),
        ...section.pages.map(page),
      ];
      const id = `guides:${section.key}`;
      const held = holding(entries);
      return {
        id,
        kind: "group",
        label: section.title,
        // The section holding the open guide never folds.
        open: held.current !== undefined || (input.open[id] ?? true),
        ...held,
        entries,
      };
    },
  );
  const id = "resource:guides";
  return {
    id,
    kind: "resource",
    label: WORDS.guides,
    icon: "book",
    href: "/guides",
    ...marked(
      here === "/guides"
        ? "page"
        : inGuides(here, addresses)
          ? // Also for a guide without a row, such as an area of the book
            // before the areas are read: the person is in it, not in Guides.
            "parent"
          : undefined,
    ),
    ...counted(input.counts, id),
    ...(sections.length > 0 && { entries: sections }),
  };
}

/** The lineage node the address shows, which decides the resource it is in. */
function lineageNode(path: string) {
  const segment = /^\/catalog\/lineage\/([^/]+)/u.exec(path)?.[1];
  if (segment === undefined) return undefined;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function resourcesGroup(
  input: NavInput,
  book: Book | undefined,
  addresses: ReadonlySet<string>,
): NavEntry | undefined {
  const ui = uiOf(input.shell);
  const catalogOn = sectionOn(ui, "catalog");
  const guidesOn = sectionOn(ui, "pages");
  if (!catalogOn && !guidesOn) return undefined;
  const active = resourceSection(input.path, lineageNode(input.path))?.to;
  const guides = guidesOn ? [guidesEntry(input, book, addresses)] : [];
  const entries = !catalogOn
    ? guides
    : RESOURCE_SECTIONS.flatMap((section): NavEntry[] => {
        const id = `resource:${section.to === "/catalog" ? "catalog" : section.to.slice("/catalog/".length)}`;
        const resource: NavEntry = {
          id,
          kind: "resource",
          label: section.label,
          icon: RESOURCE_ICONS[section.to],
          href: section.to,
          ...marked(
            active !== section.to
              ? undefined
              : input.path === section.to
                ? "page"
                : "section",
          ),
          ...counted(input.counts, id),
        };
        // Guides, which holds the Metrics Book, comes right after Terms.
        return section.to === "/catalog/terms"
          ? [resource, ...guides]
          : [resource];
      });
  const id = "core:resources";
  return {
    id,
    kind: "group",
    label: WORDS.resources,
    open: input.open[id] ?? true,
    ...holding(entries),
    entries,
  };
}

function panelOf(input: NavInput): NavPanel | undefined {
  const { path } = input;
  const beside = input.beside === true;
  if (isSettingsPath(path))
    return {
      id: "settings",
      replaces_entries: input.place === "side" && !beside,
    };
  // A narrow column has no room for a list.
  if ((input.compact && !beside) || !pathOn(uiOf(input.shell), path))
    return undefined;
  const panels: Partial<Record<string, NavPanelId>> = {
    "/catalog/metrics": "metrics",
    "/catalog/datasets": "datasets",
    "/catalog/terms": "terms",
    "/catalog/models": "models",
    "/catalog/data-sources": "data_sources",
    "/catalog/reverse-etl": "reverse_etl",
    "/catalog/policy-tags": "policy_tags",
  };
  const section = resourceSection(path, lineageNode(path))?.to;
  const id =
    (section === undefined ? undefined : panels[section]) ??
    (path === "/reports" || path.startsWith("/reports/")
      ? "reports"
      : undefined);
  return id === undefined ? undefined : { id, replaces_entries: false };
}

/** The brand as the object carries it; the phone's top bar draws it too. */
export function brandOf(brand: Brand, homeOn: boolean): NavBrand {
  const files = {
    logo: local(brandFile(brand, "logo", false)),
    mark: local(brandFile(brand, "mark", false)),
    logo_dark: local(brand.paths["logo_dark"]),
    mark_dark: local(brand.paths["mark_dark"]),
  };
  return {
    name: brand.name,
    ...(homeOn && { href: "/" }),
    ...Object.fromEntries(
      Object.entries(files).filter(([, file]) => file !== undefined),
    ),
  };
}

function frozen<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    Object.values(value).forEach(frozen);
    Object.freeze(value);
  }
  return value;
}

/**
 * The navigation as one object (D2), from what the host already knows.
 *
 * An id's prefix says who named the rest of it. `core:`, `resource:`, `guides:`
 * and the bare `home` are the core's own rows, so a project's group, page or
 * guide can never take one of their ids.
 */
export function navObject(given: NavInput): NavObject {
  const entity =
    given.entity === undefined
      ? entityAt(given.shell, given.path)
      : given.entity;
  // The narrow column shows every group and no number, and keeps the folds for
  // later. Only the bell's count stays, and a folder's fold: its icon stands for
  // the pages in it.
  const input: NavInput = {
    ...given,
    ...(given.compact && { open: {}, counts: {} }),
    ...(entity !== undefined && { entity }),
  };
  // The api already leaves apps out for anyone but a person on their own
  // account, so a person or a view not yet read hides none. An open demo's
  // visitor keeps those it lists for a guest.
  const forGuests = new Set(
    input.shell?.apps?.flatMap(({ name, guest }) => (guest ? [name] : [])),
  );
  const own = (input.person ?? "person") === "person" && input.viewing !== true;
  // App entries leave before anything counts a group's pages or teams.
  const shell = input.shell && {
    ...input.shell,
    groups: input.shell.groups.map((group) => ({
      ...group,
      pages: own
        ? group.pages
        : group.pages.filter(
            (page) => !isAppEntry(page) || forGuests.has(page.app),
          ),
    })),
  };
  const ui = uiOf(shell);
  const withGroups = groupsOn(shell);
  const { shows, order } = navChoice(shell);
  const section = input.path.split("/")[1] ?? "";
  const { groups, choices, selected } = teamChoice(
    shell,
    input.person === "person",
    input.home,
    input.team,
    section === "" ? input.askedTeam : undefined,
  );
  // Their own space waits until it is known that this is their own view.
  const space =
    input.person === "person" &&
    input.viewing === false &&
    sectionOn(ui, "saved") &&
    shows("space");
  const bookGroup = sectionOn(ui, "book")
    ? groups.find((group) => group.book === true)
    : undefined;
  const book = bookGroup && { ...bookGroup, pages: pagesOf(bookGroup.pages) };
  const sections = guidesOf(shell);
  const addresses = guideAddresses(sections, book);

  const shownGroups = groups.filter(
    (group) =>
      group.book !== true &&
      shows("groups") &&
      // With no switcher every group is here, a team's too.
      ((selected === "" && (!space || !shows("teams"))) ||
        group.teams === undefined ||
        group.teams.includes(selected)),
  );
  // Of all the groups, so one address marks one row.
  const openApp = currentEntry(
    shownGroups.flatMap(({ pages }) => pages.filter(isAppEntry)),
    shell?.apps,
    input.path,
  );
  const pageGroups = shownGroups.map((group): NavEntry => {
    const id = `group:${group.name}`;
    const named = new Map<string, MenuFolder>();
    const entries = group.pages.map((page): NavEntry => {
      const entry = isAppEntry(page)
        ? appEntry(page, input, openApp)
        : page.app === "goals"
          ? goalsEntry(input)
          : pageEntry(page, input);
      if (page.folder === undefined) return entry;
      const folder = folderId(group.name, page.folder.name);
      named.set(folder, page.folder);
      return { ...entry, folder };
    });
    return {
      id,
      kind: "group",
      label: group.name,
      open: input.open[id] ?? true,
      ...holding(entries),
      entries,
      ...(named.size > 0 && {
        folders: foldersOf(named, entries, input.folds),
      }),
    };
  });
  const spaces =
    withGroups && space && selected === "" ? spaceEntries(input) : [];
  // A narrow column has no room for it. Where the person's own space is drawn it
  // waits until that is read, so a page saved there never shows twice.
  const recent =
    input.person === "person" &&
    input.viewing === false &&
    sectionOn(ui, "pages") &&
    shows("recent") &&
    !input.compact &&
    (!space || selected !== "" || input.space !== undefined)
      ? recentEntry(input, groups, spaces)
      : undefined;

  const home: NavEntry = {
    id: "home",
    kind: "home",
    label: WORDS.home,
    icon: "house",
    href: "/",
    ...marked(section === "" ? "page" : undefined),
    ...counted(input.counts, "home"),
  };
  // What this person sent through actions. The api says that they may, or have.
  const sent: NavEntry[] =
    shell?.sends === true && input.person === "person" && sectionOn(ui, "pages")
      ? [
          {
            id: "resource:sent",
            kind: "resource",
            label: WORDS.sent,
            icon: "history",
            href: "/sent",
            ...marked(section === "sent" ? "page" : undefined),
          },
        ]
      : [];
  const resources = shows("resources")
    ? resourcesGroup({ ...input, shell }, book, addresses)
    : undefined;
  const entries: NavEntry[] = [
    ...(sectionOn(ui, "home") && shows("home") ? [home] : []),
    ...sent,
    ...(withGroups
      ? [...spaces, ...(recent === undefined ? [] : [recent]), ...pageGroups]
      : []),
    ...(resources === undefined ? [] : [resources]),
  ];

  const tools: NavTool[] = [];
  if (sectionOn(ui, "search") && shows("search"))
    tools.push({
      id: "search",
      label: WORDS.search,
      icon: "search",
      href: "/search",
      shortcut: "/",
      ...(section === "search" && { current: "page" }),
    });
  // Only a signed-in person has alerts.
  if (input.person === "person" && sectionOn(ui, "inbox") && shows("alerts"))
    tools.push({
      id: "alerts",
      label: WORDS.alerts,
      icon: "bell",
      href: "/inbox",
      ...((input.path === "/inbox" || input.path.startsWith("/requests/")) && {
        current: "page",
      }),
      ...counted(given.counts, "alerts"),
    });
  const guide = guideForScreen(sections, input.path, addresses);
  if (guide !== undefined && shows("help"))
    tools.push({
      id: "help",
      label: WORDS.help,
      icon: "circle-question-mark",
      href: pageHref(guide.path),
    });
  if (
    withGroups &&
    space &&
    selected === "" &&
    input.space !== undefined &&
    !input.compact
  )
    tools.push({
      id: "new_section",
      label: WORDS.newSection,
      icon: "folder-plus",
    });

  const teams =
    withGroups && input.person !== undefined
      ? [...choices].map(([id, label]) => ({ id, label }))
      : [];
  const panel = panelOf({ ...input, shell });

  return frozen({
    contract: CONTRACT,
    brand: brandOf(input.brand, sectionOn(ui, "home")),
    teams,
    team: teams.length > 0 ? selected : "",
    no_team: space ? WORDS.space : WORDS.allTeams,
    entries,
    tools,
    compact: input.compact,
    place: input.place,
    ...(panel !== undefined && { panel }),
    ...(withGroups &&
      (shows("groups") || (space && selected === "")) && { grouped: true }),
    ...(withGroups && space && selected === "" && { own_space: true }),
    ...(order.length > 0 && { order }),
  } satisfies NavObject);
}
