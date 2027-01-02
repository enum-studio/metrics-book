/**
 * The navigation object every navigation draws
 * (docs/specs/2026-12-23-parts-and-templates.md, D2). Plain JSON, no React:
 * `packages/parts/nav.schema.json` says the same, and `schema.test.ts` holds
 * the two together.
 */

export const CONTRACT = "trial-1";

export const ENTRY_KINDS = [
  "home",
  "group",
  /** A section of the person's own space, drawn like a group. */
  "space",
  /** A saved thing or a sub-section inside a space section. */
  "item",
  "page",
  "tab",
  "app",
  "guide",
  "resource",
  "goals",
] as const;
export type NavEntryKind = (typeof ENTRY_KINDS)[number];

export const TOOL_IDS = ["search", "alerts", "help", "new_section"] as const;
export type NavToolId = (typeof TOOL_IDS)[number];

/** The host's own panels, which no template draws. */
export const PANEL_IDS = [
  "settings",
  "metrics",
  "datasets",
  "terms",
  "models",
  "data_sources",
  "reverse_etl",
  "policy_tags",
  "reports",
] as const;
export type NavPanelId = (typeof PANEL_IDS)[number];

export const CURRENT = [
  /** The entry's own address is open. */
  "page",
  /** A screen below the entry is open, and no entry stands for that screen. */
  "section",
  /**
   * What is open is inside it: an entry that is marked, a tab compact mode
   * leaves out, or a guide whose row is not read yet.
   */
  "parent",
] as const;
export type NavCurrent = (typeof CURRENT)[number];

/**
 * What a drawing writes in `aria-current`. One entry is the place a person is
 * in, also when their screen lies below it; what holds that entry is not.
 */
export const ARIA_CURRENT = {
  page: "page",
  section: "page",
  parent: "true",
} as const satisfies Record<NavCurrent, "page" | "true">;

/**
 * The lists a project may put in another order (`settings.order`), here in the
 * order a navigation draws them when the project names none.
 */
export const NAV_LISTS = [
  "search",
  "teams",
  "home",
  "space",
  "recent",
  "groups",
  "resources",
] as const;
export type NavList = (typeof NAV_LISTS)[number];

/** Where a navigation is drawn: beside the screen, over it, or opened on a phone. */
export const PLACES = ["side", "top", "menu"] as const;
export type NavPlace = (typeof PLACES)[number];

export type NavCount =
  | {
      value: number;
      short: string;
      full: string;
      /** What a screen reader hears. */
      says: string;
    }
  /** The number could not be read: a template marks the entry and says why. */
  | {
      unavailable: true;
      says: string;
      /** Hover text. */
      title?: string;
    };

/**
 * A folder of a group: some of its entries under one name that opens and
 * closes. It is no entry and holds none itself: each entry names the folder it
 * stands in, and a group's `entries` list every one of them, folded or not. So
 * a drawing that knows no folders still shows every page.
 */
export type NavFolder = {
  id: string;
  label: string;
  /** A lucide icon's name. */
  icon: string;
  /** Whether its entries are drawn. Also compact mode folds them. */
  open: boolean;
  /** What is open is one of its entries, or inside one. */
  current?: "parent";
  /**
   * It is folded, and something inside has a count: a mark, with its words. Never
   * in compact mode, which has no counts.
   */
  dot?: { says: string };
};

export type NavEntry = {
  id: string;
  kind: NavEntryKind;
  label: string;
  /** Hover text, where it says more than the label: a tab's whole name. */
  title?: string;
  /** A lucide icon's name. */
  icon?: string;
  /** Same-origin and relative. A group has none. */
  href?: string;
  current?: NavCurrent;
  /** Whether what it holds is unfolded. */
  open?: boolean;
  /** The row only says that the section above it holds nothing. */
  empty?: true;
  /** Absent in compact mode, which has no room for a number. */
  count?: NavCount;
  /** A word to know before it is opened, drawn at the end of the row: Paused. */
  note?: string;
  entries?: NavEntry[];
  /** The id of the folder of its group it stands in. Those of one folder follow each other. */
  folder?: string;
  /** The folders of a group, in the order their entries stand. */
  folders?: NavFolder[];
};

export type NavTool = {
  id: NavToolId;
  label: string;
  icon: string;
  href?: string;
  /** The key that opens it from anywhere. */
  shortcut?: string;
  current?: "page";
  count?: NavCount;
};

export type NavBrand = {
  name: string;
  /** Where the logo leads; absent with the home section off. */
  href?: string;
  logo?: string;
  mark?: string;
  logo_dark?: string;
  mark_dark?: string;
};

export type NavTeam = { id: string; label: string };

export type NavPanel = {
  id: NavPanelId;
  /**
   * The panel stands in place of the entries, Search and the team switcher, as
   * the settings menu does at the side. The brand and the bell stay. On a phone
   * everything stays, and Settings has a picker of its own.
   */
  replaces_entries: boolean;
};

export type NavObject = {
  contract: typeof CONTRACT;
  brand: NavBrand;
  teams: NavTeam[];
  /** The chosen team's id, or "" for none. */
  team: string;
  /** The words of the choice with no team. */
  no_team: string;
  entries: NavEntry[];
  tools: NavTool[];
  /**
   * A narrow column of icons. The object is already resolved for it: every group
   * is open, and tabs, counts of entries, what was opened last and the catalog's
   * panels are left out. A folder still folds, so its icon can stand for its pages.
   */
  compact: boolean;
  place: NavPlace;
  panel?: NavPanel;
  /** The project lists pages or apps in groups, also when the person sees none. */
  grouped?: true;
  /** The person's own space is shown, also while it holds nothing. */
  own_space?: true;
  /**
   * The lists the project puts first, in this order. The others follow as
   * `NAV_LISTS` has them.
   */
  order?: NavList[];
};

/** Each field of a type and whether it may be left out, checked by the compiler. */
type Fields<T> = {
  [K in keyof Required<T>]: undefined extends T[K & keyof T]
    ? "optional"
    : "required";
};

type Counted = Extract<NavCount, { value: number }>;
type Uncounted = Extract<NavCount, { unavailable: true }>;

/** The types' fields as data, for the test that reads the schema. */
export const FIELDS = {
  object: {
    contract: "required",
    brand: "required",
    teams: "required",
    team: "required",
    no_team: "required",
    entries: "required",
    tools: "required",
    compact: "required",
    place: "required",
    panel: "optional",
    grouped: "optional",
    own_space: "optional",
    order: "optional",
  } satisfies Fields<NavObject>,
  brand: {
    name: "required",
    href: "optional",
    logo: "optional",
    mark: "optional",
    logo_dark: "optional",
    mark_dark: "optional",
  } satisfies Fields<NavBrand>,
  team: { id: "required", label: "required" } satisfies Fields<NavTeam>,
  entry: {
    id: "required",
    kind: "required",
    label: "required",
    title: "optional",
    icon: "optional",
    href: "optional",
    current: "optional",
    open: "optional",
    empty: "optional",
    count: "optional",
    note: "optional",
    entries: "optional",
    folder: "optional",
    folders: "optional",
  } satisfies Fields<NavEntry>,
  folder: {
    id: "required",
    label: "required",
    icon: "required",
    open: "required",
    current: "optional",
    dot: "optional",
  } satisfies Fields<NavFolder>,
  tool: {
    id: "required",
    label: "required",
    icon: "required",
    href: "optional",
    shortcut: "optional",
    current: "optional",
    count: "optional",
  } satisfies Fields<NavTool>,
  count: {
    value: "required",
    short: "required",
    full: "required",
    says: "required",
  } satisfies Fields<Counted>,
  uncounted: {
    unavailable: "required",
    says: "required",
    title: "optional",
  } satisfies Fields<Uncounted>,
  panel: {
    id: "required",
    replaces_entries: "required",
  } satisfies Fields<NavPanel>,
};
