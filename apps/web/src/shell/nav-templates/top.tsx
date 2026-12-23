/*
 * The template `top`: our navigation over the screen. A group, the person's
 * space and Resources each open as a menu. It draws the object of D2 and asks
 * the host by id, as `side` does, and shares that template's rows. On a phone
 * the host's menu button opens `side` with `place: "menu"`.
 */
import { ChevronDown } from "lucide-react";
import { Fragment, type ReactNode, useId, useRef } from "react";
import {
  ARIA_CURRENT,
  type NavCurrent,
  type NavList,
  type NavObject,
} from "../nav-contract/types";
import { WORDS } from "../nav-contract/words";
import { BrandLink } from "./brand";
import { ITEM, NAV_ROW } from "./classes";
import type { NavHost } from "./host";
import { listOrder } from "./order";
import { Bell, Item, Row, Section, Teams } from "./side";

/** A button and what it opens. The browser closes it on Escape and outside. */
function Menu({
  label,
  current,
  children,
}: {
  label: string;
  current?: NavCurrent;
  children: ReactNode;
}) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  return (
    <li>
      <button
        ref={button}
        type="button"
        popoverTarget={id}
        aria-current={current && ARIA_CURRENT[current]}
        className={`${ITEM} cursor-pointer ${current ? "font-medium text-ink" : ""}`}
      >
        <span className="max-w-48 truncate">{label}</span>
        <ChevronDown
          size={14}
          strokeWidth={1.75}
          aria-hidden="true"
          className="shrink-0"
        />
      </button>
      <div
        id={id}
        popover="auto"
        className="thin-scroll fixed inset-auto m-0 max-h-[70dvh] w-64 overflow-y-auto rounded-lg border border-border bg-surface p-2 text-ink shadow-lg"
        onToggle={(event) => {
          const at = button.current?.getBoundingClientRect();
          if (event.newState !== "open" || at === undefined) return;
          // Under its button, and inside the window.
          const menu = event.currentTarget;
          const room =
            menu.ownerDocument.documentElement.clientWidth - menu.offsetWidth;
          menu.style.top = `${String(at.bottom + 4)}px`;
          menu.style.left = `${String(Math.max(8, Math.min(at.left, room - 8)))}px`;
        }}
        onClick={(event) => {
          // A link leaves the screen, so its menu goes too.
          if ((event.target as Element).closest("a") !== null)
            event.currentTarget.hidePopover();
        }}
      >
        {children}
      </div>
    </li>
  );
}

export function Top({
  nav,
  mb,
  end,
}: {
  nav: NavObject;
  mb: NavHost;
  /** What the host draws at the end: the account button and the notices. */
  end: ReactNode;
}) {
  const drawn = { mb, compact: false };
  const search = nav.tools.find(({ id }) => id === "search");
  const alerts = nav.tools.find(({ id }) => id === "alerts");
  const newSection = nav.tools.find(({ id }) => id === "new_section");
  const spaces = nav.entries.filter(({ kind }) => kind === "space");
  const groups = nav.entries.filter(({ kind }) => kind === "group");
  const rows = nav.entries.filter(
    ({ kind }) => kind !== "group" && kind !== "space",
  );
  const SearchIcon = search && mb.icon(search.icon);
  const NewSectionIcon = newSection && mb.icon(newSection.icon);
  const lists: Record<NavList, ReactNode> = {
    search: search && SearchIcon && (
      <li key="search">
        <mb.Link to={search} className={ITEM}>
          <SearchIcon size={16} strokeWidth={1.75} aria-hidden="true" />
          <span>{search.label}</span>
        </mb.Link>
      </li>
    ),
    teams: nav.teams.length > 0 && (
      <li key="teams" className="w-48">
        <Teams nav={nav} spaced={false} {...drawn} />
      </li>
    ),
    home: rows.map((entry) => <Item key={entry.id} entry={entry} {...drawn} />),
    space: nav.own_space && (
      <Fragment key="space">
        <Menu label={WORDS.space}>
          {spaces.map((entry, index) => (
            <Section
              key={entry.id}
              entry={entry}
              first={index === 0}
              chevron={14}
              {...drawn}
            />
          ))}
        </Menu>
        {/* Beside the menu, which would cover the panel the button opens. */}
        {newSection && NewSectionIcon && (
          <li>
            <mb.NewSection
              label={newSection.label}
              className={`${NAV_ROW} nav-item text-ink-muted hover:text-ink`}
              icon={NewSectionIcon}
            />
          </li>
        )}
      </Fragment>
    ),
    groups: groups
      .filter(({ id }) => id.startsWith("group:"))
      .map((group) => (
        <Menu key={group.id} label={group.label} current={group.current}>
          <ul className="flex flex-col">
            {group.entries?.map((entry) => (
              <Row key={entry.id} entry={entry} {...drawn} />
            ))}
          </ul>
        </Menu>
      )),
    resources: groups
      .filter(({ id }) => !id.startsWith("group:"))
      .map((group) => (
        <Menu key={group.id} label={group.label} current={group.current}>
          <ul className="flex flex-col gap-0.5">
            {group.entries?.map((entry) => (
              <Item key={entry.id} entry={entry} {...drawn} />
            ))}
          </ul>
        </Menu>
      )),
  };
  return (
    <>
      <BrandLink brand={nav.brand} compact={false} mb={mb} />
      {nav.entries.length + nav.tools.length + nav.teams.length > 0 && (
        <nav aria-label={WORDS.main} className="min-w-0 flex-1">
          <ul className="flex flex-wrap items-center gap-1">
            {listOrder(nav).map((list) => lists[list])}
          </ul>
        </nav>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {alerts && <Bell tool={alerts} mb={mb} />}
        {end}
      </div>
    </>
  );
}
