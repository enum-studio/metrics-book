/*
 * The template `side`: our navigation beside the screen and in the phone's
 * menu. It draws the object of D2 and asks the host by id. It imports the
 * contract, the icons and this folder, and nothing else: the lint refuses
 * another import (docs/specs/2026-12-23-parts-and-templates.md, D3).
 */
import { ChevronRight, Minus, UsersRound } from "lucide-react";
import { type ReactNode, useId } from "react";
import {
  ARIA_CURRENT,
  type NavCount,
  type NavEntry,
  type NavFolder,
  type NavList,
  type NavObject,
  type NavTool,
} from "../nav-contract/types";
import { WORDS } from "../nav-contract/words";
import { BrandLink } from "./brand";
import { CONTROL, ICON_ONLY, ITEM, NAV_HEADING, NAV_ROW } from "./classes";
import { groupRows } from "./folders";
import type { NavHost } from "./host";
import { listOrder } from "./order";

type Drawn = { mb: NavHost; compact: boolean };

/** A number beside a label, with its words for a screen reader. */
function Count({ count }: { count: NavCount }) {
  if ("unavailable" in count)
    return (
      <span
        data-badge-unavailable
        title={count.title}
        className="ml-auto text-ink-muted"
      >
        <Minus size={12} strokeWidth={1.75} aria-hidden="true" />
        <span className="sr-only">{count.says}</span>
      </span>
    );
  return (
    <>
      <span data-badge className="badge ml-auto tabular-nums">
        {count.short}
      </span>
      <span className="sr-only">{count.says}</span>
    </>
  );
}

function Chevron({ open, size = 16 }: { open: boolean; size?: number }) {
  return (
    <ChevronRight
      size={size}
      strokeWidth={1.75}
      aria-hidden="true"
      className={open ? "shrink-0 rotate-90" : "shrink-0"}
    />
  );
}

/** A heading that folds what is under it. */
function Heading({
  label,
  open,
  controls,
  first = false,
  chevron,
  onToggle,
}: {
  label: string;
  open: boolean;
  controls: string;
  first?: boolean;
  chevron?: number;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      className={`${NAV_HEADING} flex w-full cursor-pointer items-center justify-between gap-2 rounded-nav-item text-left hover:text-ink pointer-coarse:min-h-(--tap) ${first ? "pt-0" : ""}`}
      onClick={onToggle}
    >
      <span className="min-w-0 truncate">{label}</span>
      <Chevron open={open} size={chevron} />
    </button>
  );
}

/** A row under a heading: a page with its tabs, an app, Goals or a saved thing. */
function Row({ entry, mb, compact }: Drawn & { entry: NavEntry }) {
  const list = useId();
  const Icon = mb.icon(entry.icon ?? "");
  const tabs = entry.entries ?? [];
  const open = entry.open === true;
  return (
    <li className="flex flex-wrap items-center">
      <mb.Link
        to={entry}
        title={
          !compact || entry.note === undefined
            ? entry.label
            : `${entry.label}, ${entry.note}`
        }
        className={`${NAV_ROW} min-w-0 flex-1 aria-[current=true]:font-medium aria-[current=true]:text-ink ${compact ? "justify-center aria-[current=true]:bg-sunken" : "nav-item"} ${entry.empty ? "text-ink-muted" : ""}`}
      >
        <Icon
          size={16}
          strokeWidth={1.75}
          aria-hidden="true"
          className="shrink-0"
        />
        <span className={compact ? "sr-only" : "min-w-0 flex-1 truncate"}>
          {entry.label}
        </span>
        {entry.count && <Count count={entry.count} />}
        {entry.note !== undefined && (
          <span
            className={
              compact
                ? "sr-only"
                : "ml-auto shrink-0 text-meta font-normal text-ink-secondary"
            }
          >
            {entry.note}
          </span>
        )}
      </mb.Link>
      {tabs.length > 0 && (
        <>
          {/* Shows or folds the tabs without opening the page. */}
          <button
            type="button"
            aria-expanded={open}
            aria-controls={list}
            aria-label={WORDS.showPagesOf(entry.label)}
            className="flex min-h-8 w-7 shrink-0 cursor-pointer items-center justify-center rounded-nav-item text-ink-muted hover:bg-state-hover hover:text-ink pointer-coarse:min-h-(--tap) pointer-coarse:w-(--tap)"
            onClick={() => {
              mb.fold(entry.id, !open);
            }}
          >
            <Chevron open={open} />
          </button>
          {open ? (
            <ul
              id={list}
              className="mt-px mb-1 ml-2.5 flex basis-full flex-col gap-px border-l border-border pl-1"
            >
              {tabs.map((tab) => (
                <li key={tab.id}>
                  <mb.Link to={tab} title={tab.title} className={NAV_ROW}>
                    <span className="min-w-0 flex-1 truncate">{tab.label}</span>
                    {tab.count && <Count count={tab.count} />}
                  </mb.Link>
                </li>
              ))}
            </ul>
          ) : (
            // Folded, the list stays for the button to name, hidden and empty.
            <ul id={list} hidden />
          )}
        </>
      )}
    </li>
  );
}

/**
 * A folder of a group: its icon and name, and its entries under it while it is
 * open. In the narrow column its icon stands for them the same way.
 */
function Folder({
  folder,
  entries,
  mb,
  compact,
}: Drawn & { folder: NavFolder; entries: readonly NavEntry[] }) {
  const list = useId();
  const Icon = mb.icon(folder.icon);
  const { open } = folder;
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={list}
        aria-current={folder.current && ARIA_CURRENT[folder.current]}
        title={folder.label}
        className={`${NAV_ROW} w-full cursor-pointer text-left aria-[current=true]:font-medium aria-[current=true]:text-ink ${compact ? "justify-center aria-[current=true]:bg-sunken" : "nav-item"}`}
        onClick={() => {
          mb.fold(folder.id, !open);
        }}
      >
        <Icon
          size={16}
          strokeWidth={1.75}
          aria-hidden="true"
          className="shrink-0"
        />
        <span className={compact ? "sr-only" : "min-w-0 flex-1 truncate"}>
          {folder.label}
        </span>
        {folder.dot && (
          <>
            <span
              data-folder-dot
              className="size-1.5 shrink-0 rounded-full bg-ink-muted"
            />
            <span className="sr-only">{folder.dot.says}</span>
          </>
        )}
        {!compact && (
          <span className="shrink-0 text-ink-muted">
            <Chevron open={open} />
          </span>
        )}
      </button>
      <ul
        id={list}
        hidden={!open}
        className={
          !open
            ? undefined
            : compact
              ? "my-1 flex flex-col border-y border-border py-1"
              : "mt-px mb-1 ml-2.5 flex flex-col border-l border-border pl-1"
        }
      >
        {open &&
          entries.map((entry) => (
            <Row key={entry.id} entry={entry} mb={mb} compact={compact} />
          ))}
      </ul>
    </li>
  );
}

/** A group of pages, or a section of the person's own space. */
function Section({
  entry,
  first,
  chevron,
  mb,
  compact,
}: Drawn & { entry: NavEntry; first: boolean; chevron?: number }) {
  const list = useId();
  const open = entry.open !== false;
  return (
    <section
      aria-label={entry.label}
      className={
        compact && !first ? "mt-1.5 border-t border-border pt-3" : undefined
      }
    >
      {!compact && (
        <Heading
          label={entry.label}
          open={open}
          controls={list}
          first={first}
          chevron={chevron}
          onToggle={() => {
            mb.fold(entry.id, !open);
          }}
        />
      )}
      <ul
        id={list}
        hidden={!open}
        className={open ? "flex flex-col" : undefined}
      >
        {open &&
          groupRows(entry).map((row) =>
            "folder" in row ? (
              <Folder key={row.folder.id} {...row} mb={mb} compact={compact} />
            ) : (
              <Row
                key={row.entry.id}
                entry={row.entry}
                mb={mb}
                compact={compact}
              />
            ),
          )}
      </ul>
    </section>
  );
}

/** One of the column's own rows: Home, a resource or Guides. */
function Item({ entry, mb, compact }: Drawn & { entry: NavEntry }) {
  const Icon = mb.icon(entry.icon ?? "");
  return (
    <li>
      <mb.Link
        to={entry}
        title={compact ? entry.label : undefined}
        aria-label={compact ? entry.label : undefined}
        className={`${ITEM} ${compact ? ICON_ONLY : "nav-item"} aria-[current=true]:font-medium aria-[current=true]:text-ink ${compact ? "aria-[current=true]:bg-sunken" : ""}`}
      >
        <Icon
          size={16}
          strokeWidth={1.75}
          aria-hidden="true"
          className="shrink-0"
        />
        {!compact && (
          <span className="min-w-0 flex-1 truncate">{entry.label}</span>
        )}
        {entry.count && <Count count={entry.count} />}
      </mb.Link>
    </li>
  );
}

/** A named group of the column's own rows that folds, such as Resources. */
function Named({ entry, mb, compact }: Drawn & { entry: NavEntry }) {
  const list = useId();
  const open = entry.open !== false;
  return (
    <nav
      aria-label={WORDS.main}
      className={compact ? "mt-1.5 border-t border-border pt-3" : undefined}
    >
      {!compact && (
        <Heading
          label={entry.label}
          open={open}
          controls={list}
          onToggle={() => {
            mb.fold(entry.id, !open);
          }}
        />
      )}
      <ul id={list} hidden={!open} className="flex flex-col gap-0.5">
        {open &&
          entry.entries?.map((row) => (
            <Item key={row.id} entry={row} mb={mb} compact={compact} />
          ))}
      </ul>
    </nav>
  );
}

function Search({
  tool,
  side,
  pinned,
  mb,
  compact,
}: Drawn & {
  tool: NavTool;
  side: boolean;
  /** Above the scrolling lists, not among them. */
  pinned: boolean;
}) {
  const Icon = mb.icon(tool.icon);
  return (
    <div className={pinned ? "shrink-0 px-2 pb-2" : "pt-2"}>
      <mb.Link
        to={tool}
        title={compact ? tool.label : undefined}
        aria-label={compact ? tool.label : undefined}
        className={`${CONTROL} ${compact ? ICON_ONLY : ""} nav-search rail-head ${compact ? "" : "border border-border bg-surface"} ${side ? "" : "drawer-search"}`}
      >
        <Icon
          size={16}
          strokeWidth={1.75}
          aria-hidden="true"
          className="shrink-0"
        />
        {!compact && (
          <span className="min-w-0 flex-1 truncate">{tool.label}</span>
        )}
        {!compact && tool.shortcut !== undefined && (
          <kbd className="kbd nav-key pointer-coarse:hidden">
            {tool.shortcut}
          </kbd>
        )}
      </mb.Link>
    </div>
  );
}

function Bell({ tool, mb }: { tool: NavTool; mb: NavHost }) {
  const Icon = mb.icon(tool.icon);
  return (
    <mb.Link
      to={tool}
      aria-label={tool.count === undefined ? tool.label : tool.count.says}
      title={tool.label}
      data-alerts-bell
      className={`alerts-bell relative ${ITEM} ${ICON_ONLY} rail-head text-ink-secondary`}
    >
      <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
      {tool.count !== undefined && "short" in tool.count && (
        <span data-inbox-count className="alerts-bell-count" aria-hidden="true">
          {tool.count.short}
        </span>
      )}
    </mb.Link>
  );
}

/** The team switcher: the team it names decides what the groups below show. */
function Teams({ nav, mb, compact }: Drawn & { nav: NavObject }) {
  const options = (
    <optgroup label={WORDS.switchTeam}>
      <option value="">{nav.no_team}</option>
      {nav.teams.map(({ id, label }) => (
        <option key={id} value={id}>
          {label}
        </option>
      ))}
    </optgroup>
  );
  const chosen = nav.teams.find(({ id }) => id === nav.team);
  // A native select keeps the shown text of its chosen option from when it was
  // drawn; a new first choice draws it afresh.
  if (compact)
    return (
      <mb.Select
        key={nav.no_team}
        className={`team-switcher ${NAV_ROW} w-full justify-center`}
        triggerIcon={<UsersRound size={16} strokeWidth={1.75} />}
        aria-label={WORDS.team}
        title={chosen?.label ?? nav.no_team}
        value={nav.team}
        onChange={(event) => {
          mb.team(event.target.value);
        }}
      >
        {options}
      </mb.Select>
    );
  return (
    <div key={nav.no_team} className="team-switcher relative mb-1">
      <span className="team-label" aria-hidden="true">
        {WORDS.team}
      </span>
      <mb.Select
        className="w-full"
        aria-label={WORDS.team}
        value={nav.team}
        onChange={(event) => {
          mb.team(event.target.value);
        }}
      >
        {options}
      </mb.Select>
    </div>
  );
}

/** The person's own lists and the project's groups share one block where they meet. */
const inGroups = (list: NavList) =>
  list === "space" || list === "recent" || list === "groups";
const together = (order: readonly NavList[]) =>
  order.reduce<NavList[][]>((parts, list) => {
    const last = parts.at(-1);
    if (inGroups(list) && last?.every(inGroups)) last.push(list);
    else parts.push([list]);
    return parts;
  }, []);

export function Side({
  nav,
  mb,
  edge,
  panel,
}: {
  nav: NavObject;
  mb: NavHost;
  /** The host's own button beside the brand: collapse, or close in the drawer. */
  edge: ReactNode;
  /** The host's panel of the open screen: in place of the entries, or under them. */
  panel: ReactNode;
}) {
  const { compact } = nav;
  const side = nav.place === "side";
  const drawn = { mb, compact };
  const search = nav.tools.find(({ id }) => id === "search");
  const alerts = nav.tools.find(({ id }) => id === "alerts");
  const newSection = nav.tools.find(({ id }) => id === "new_section");
  const recent = nav.entries.find(({ id }) => id === "core:recent");
  const spaces = nav.entries.filter(
    (entry) => entry.kind === "space" && entry !== recent,
  );
  const groups = nav.entries.filter(({ kind }) => kind === "group");
  const pages = groups.filter(({ id }) => id.startsWith("group:"));
  const named = groups.filter(({ id }) => !id.startsWith("group:"));
  const rows = nav.entries.filter(
    ({ kind }) => kind !== "group" && kind !== "space",
  );
  const NewSectionIcon = newSection && mb.icon(newSection.icon);
  const order = listOrder(nav);
  const pinned = order[0] === "search";
  const lists: Record<NavList, ReactNode> = {
    search: search && !pinned && (
      <Search
        key="search"
        tool={search}
        side={side}
        pinned={false}
        {...drawn}
      />
    ),
    teams: (
      <div key="teams" className="pt-2 empty:hidden">
        {nav.teams.length > 0 && <Teams nav={nav} {...drawn} />}
      </div>
    ),
    home: (
      <ul key="home" className="flex flex-col pt-2">
        {rows.map((entry) => (
          <Item key={entry.id} entry={entry} {...drawn} />
        ))}
      </ul>
    ),
    space: nav.own_space && (
      <nav
        key="space"
        aria-label={WORDS.space}
        className={
          compact ? "mb-1.5 space-y-1 border-b border-border pb-3" : "mb-2"
        }
      >
        {spaces.map((entry, index) => (
          <Section
            key={entry.id}
            entry={entry}
            first={index === 0}
            chevron={14}
            {...drawn}
          />
        ))}
        {newSection && NewSectionIcon && (
          <mb.NewSection
            label={newSection.label}
            className={`${NAV_ROW} nav-item w-full text-ink-muted hover:text-ink`}
            icon={NewSectionIcon}
          />
        )}
      </nav>
    ),
    recent: recent && (
      <nav key="recent" aria-label={recent.label} className="mb-2">
        <Section entry={recent} first chevron={14} {...drawn} />
      </nav>
    ),
    groups: pages.length > 0 && (
      <nav
        key="groups"
        aria-label={WORDS.pages}
        className={compact ? "space-y-1" : undefined}
      >
        {pages.map((entry, index) => (
          <Section
            key={entry.id}
            entry={entry}
            first={index === 0}
            {...drawn}
          />
        ))}
      </nav>
    ),
    resources: named.map((entry) => (
      <Named key={entry.id} entry={entry} {...drawn} />
    )),
  };
  return (
    <>
      <div
        className={`flex shrink-0 items-center gap-2 px-2 pt-[calc(var(--space-2)+var(--safe-top))] pb-3 ${compact ? "flex-col" : "justify-between pl-4"}`}
      >
        <BrandLink brand={nav.brand} compact={compact} mb={mb} />
        <div
          className={`flex shrink-0 items-center gap-1 ${compact ? "flex-col" : "ml-auto"}`}
        >
          {/* Below 1024 px the host's top bar has the bell. */}
          {side && alerts && <Bell tool={alerts} mb={mb} />}
          {edge}
        </div>
      </div>
      {nav.panel?.replaces_entries === true ? (
        panel
      ) : (
        <>
          {search && pinned && (
            <Search tool={search} side={side} pinned {...drawn} />
          )}
          <div className="thin-scroll relative min-h-0 flex-1 overflow-y-auto px-2">
            {together(order).map((part) =>
              part.every(inGroups)
                ? (nav.grouped || recent) && (
                    <div key={part.join()} className="flex flex-col gap-2 py-2">
                      {part.map((list) => lists[list])}
                    </div>
                  )
                : part.map((list) => lists[list]),
            )}
            {!compact && (
              <div className="mt-2 border-t border-border pt-2 pb-3 empty:hidden">
                {panel}
              </div>
            )}
          </div>
        </>
      )}
    </>
  );
}
