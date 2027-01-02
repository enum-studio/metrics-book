// Our navigation at the side, as a drawing of the project's own to change.
// The contract, the settings and the rules: mb help parts nav
const style = document.createElement("style");
style.textContent = `
  body { display: flex; flex-direction: column; }
  :is(a, button) { box-sizing: border-box; border: 0; background: none; color: inherit; font: inherit; text-align: start; text-decoration: none; cursor: pointer; }
  :is(a, button):focus-visible { outline: var(--mb-focus-width) solid var(--mb-accent); outline-offset: calc(-1 * var(--mb-focus-width)); }
  ul { margin: 0; padding: 0; list-style: none; }
  svg { flex: none; }

  .head { display: flex; flex: none; align-items: center; gap: var(--mb-space-1); padding: var(--mb-space-2) var(--mb-space-2) var(--mb-space-3) var(--mb-space-4); }
  .brand { display: flex; flex: 1; min-width: 0; align-items: center; min-height: var(--mb-space-8); border-radius: var(--mb-radius-nav-item); color: var(--mb-ink); font-weight: 600; }
  .brand img { max-width: 100%; height: var(--mb-space-6); object-fit: contain; object-position: left; }
  .dark .light-only, :root:not(.dark) .dark-only { display: none; }
  .lists { flex: 1; min-height: 0; overflow-y: auto; padding: 0 var(--mb-space-2) var(--mb-space-3); scrollbar-width: thin; }
  .part { padding-top: var(--mb-space-2); }
  .part + .resources { margin-top: var(--mb-space-2); }

  .row { display: flex; flex: 1; min-width: 0; align-items: center; gap: calc(var(--mb-space-5) / 2); min-height: var(--mb-space-8); padding: var(--mb-space-1) var(--mb-space-2); border-radius: var(--mb-radius-nav-item); color: var(--mb-ink-secondary); }
  .row:hover, .square:hover, .fold:hover { background: color-mix(in srgb, var(--mb-ink) var(--mb-state-hover), transparent); color: var(--mb-ink); }
  .row[aria-current="true"] { color: var(--mb-ink); font-weight: 500; }
  .row[aria-current="page"], .square[aria-current="page"], .row[aria-pressed="true"] { background: var(--mb-nav-highlight); color: var(--mb-accent); font-weight: 500; }
  .line { display: flex; flex-wrap: wrap; align-items: center; }
  .label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .muted { color: var(--mb-ink-muted); }
  .wide { width: 100%; }

  .heading { display: flex; width: 100%; align-items: center; gap: var(--mb-space-2); padding: var(--mb-space-3) var(--mb-space-2) var(--mb-space-1); border-radius: var(--mb-radius-nav-item); color: var(--mb-ink-muted); font: 500 var(--mb-type-label) / var(--mb-leading-label) var(--mb-font-labels); letter-spacing: var(--mb-label-tracking); text-transform: var(--mb-label-case); }
  .heading:hover { color: var(--mb-ink); }
  .fold, .square { position: relative; display: flex; flex: none; align-items: center; justify-content: center; width: var(--mb-space-8); height: var(--mb-space-8); padding: 0; border-radius: var(--mb-radius-nav-item); color: var(--mb-ink-muted); }
  [aria-expanded="true"] > .turns { rotate: 90deg; }
  .tabs { flex-basis: 100%; margin: 0 0 var(--mb-space-1) var(--mb-space-4); padding-inline-start: var(--mb-space-1); border-inline-start: 1px solid var(--mb-border); }

  .count { padding: 0 var(--mb-space-2); border-radius: var(--mb-radius-pill); background: var(--mb-badge); color: var(--mb-badge-ink); font-size: var(--mb-type-label); font-weight: 600; line-height: var(--mb-leading-label); font-variant-numeric: tabular-nums; }
  .dot { flex: none; width: calc(var(--mb-space-3) / 2); height: calc(var(--mb-space-3) / 2); border-radius: var(--mb-radius-pill); background: var(--mb-ink-muted); }
  .folder { margin: var(--mb-space-1) 0; border-block: 1px solid var(--mb-border); }
  .note { flex: none; font-size: var(--mb-type-label); font-weight: 400; }
  .square .count { position: absolute; top: 0; right: 0; padding: 0 var(--mb-space-1); }
  .search { flex: none; margin: 0 var(--mb-space-2) var(--mb-space-2); border: 1px solid var(--mb-border); background: var(--mb-surface); }
  .key { padding: 0 var(--mb-space-2); border: 1px solid var(--mb-border); border-radius: var(--mb-radius-chip); }
  .teams { margin-top: var(--mb-space-2); border-radius: var(--mb-radius-nav-item); background: var(--mb-sunken); }
  .teams .row { color: var(--mb-ink); font-weight: 500; }

  .narrow .head { flex-direction: column; padding: var(--mb-space-2); }
  .narrow .brand { flex: none; }
  .narrow .search { align-self: center; padding: 0 var(--mb-space-2); }
  .narrow .row { justify-content: center; }
  .narrow section + section, .narrow .resources { margin-top: var(--mb-space-2); padding-top: var(--mb-space-2); border-top: 1px solid var(--mb-border); }
  .hidden { position: absolute; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  @media (pointer: coarse) {
    .row, .heading, .fold, .square { min-height: calc(var(--mb-space-8) + var(--mb-space-3)); }
    .fold, .square { width: calc(var(--mb-space-8) + var(--mb-space-3)); }
    .key { display: none; }
  }
`;
document.head.append(style);

const make = (tag, className = "", ...inside) => {
  const element = document.createElement(tag);
  if (className !== "") element.className = className;
  element.append(...inside.filter(Boolean));
  return element;
};
const button = (className, press, ...inside) => {
  const element = make("button", className, ...inside);
  element.type = "button";
  element.addEventListener("click", press);
  return element;
};
// The mark makes any element a link: its address, Tab, Enter, a new tab on a
// middle click and the mark of the current page.
const link = (className, id, ...inside) => {
  const element = make("a", className, ...inside);
  element.dataset.mbEntry = id;
  return element;
};
const chevron = () => {
  const icon = mb.icon("chevron-right");
  icon.classList.add("turns");
  return icon;
};
// A number beside a name, with its words for a screen reader.
const count = (item) => {
  if (item.count === undefined) return [];
  const says = make("span", "hidden", item.count.says);
  if (item.count.unavailable !== true)
    return [make("span", "count", item.count.short), says];
  const mark = make("span", "muted", mb.icon("minus"));
  mark.title = item.count.title ?? "";
  return [mark, says];
};

// Whether the team list is open: it belongs to this drawing alone.
let choosing = false;
const lists = make("div", "lists");

const brand = ({ brand, compact }) => {
  const picture = (file, when) => {
    if (file === undefined) return undefined;
    const image = make("img", when);
    image.src = file;
    image.alt = brand.name;
    return image;
  };
  const light = compact ? brand.mark : brand.logo;
  const dark = (compact ? brand.mark_dark : brand.logo_dark) ?? light;
  const drawn =
    light === undefined
      ? [compact ? brand.name.charAt(0) : brand.name]
      : [picture(light, "light-only"), picture(dark, "dark-only")];
  return brand.href === undefined
    ? make("span", "brand", ...drawn)
    : link("brand", "home", ...drawn);
};

const square = (label, icon, press, ...inside) => {
  const element = button("square", press, mb.icon(icon), ...inside);
  element.title = label;
  element.setAttribute("aria-label", label);
  return element;
};

const head = (nav) => {
  const tools = nav.tools.filter(({ id }) => id === "alerts" || id === "help");
  return make(
    "div",
    "head",
    brand(nav),
    ...tools.map((tool) => {
      const number =
        tool.count?.short === undefined
          ? undefined
          : make("span", "count", tool.count.short);
      const element = square(
        tool.label,
        tool.icon,
        () => mb.tool(tool.id),
        number,
      );
      if (tool.count !== undefined)
        element.setAttribute("aria-label", tool.count.says);
      if (tool.current !== undefined)
        element.setAttribute("aria-current", tool.current);
      return element;
    }),
    square(
      nav.compact ? "Expand the navigation" : "Collapse the navigation",
      nav.compact ? "chevrons-right" : "chevrons-left",
      () => mb.compact(!nav.compact),
    ),
  );
};

const search = (nav) => {
  const tool = nav.tools.find(({ id }) => id === "search");
  if (tool === undefined) return undefined;
  const label = make("span", nav.compact ? "hidden" : "label", tool.label);
  const key =
    !nav.compact &&
    tool.shortcut !== undefined &&
    make("kbd", "key", tool.shortcut);
  return button(
    "row search",
    () => mb.tool("search"),
    mb.icon(tool.icon),
    label,
    key,
  );
};

// The team it names decides which groups stand below. A list of buttons, as each
// choice is a press of its own.
const teams = (nav) => {
  if (nav.teams.length === 0 || nav.compact) return undefined;
  const all = [{ id: "", label: nav.no_team }, ...nav.teams];
  const chosen = all.find(({ id }) => id === nav.team);
  const opener = button(
    "row wide",
    () => {
      choosing = !choosing;
      draw(Anfra.nav);
      lists.querySelector(".teams button").focus();
    },
    mb.icon("users-round"),
    make("span", "label", chosen.label),
    chevron(),
  );
  opener.setAttribute("aria-expanded", String(choosing));
  opener.setAttribute("aria-label", `Team: ${chosen.label}`);
  const choices = all.map(({ id, label }) => {
    const choice = button(
      "row wide",
      () => {
        choosing = false;
        mb.team(id);
        draw(Anfra.nav);
      },
      make("span", "label", label),
    );
    choice.setAttribute("aria-pressed", String(id === nav.team));
    return make("li", "", choice);
  });
  return make("div", "teams", opener, choosing && make("ul", "", ...choices));
};

// A page, an app, a guide or a saved thing, with the tabs it holds.
const row = (entry) => {
  const { compact } = Anfra.nav;
  // Only what folds is drawn here: the guides have a list of their own.
  const tabs = entry.open === undefined ? [] : (entry.entries ?? []);
  const open = entry.open === true;
  const label = make("span", compact ? "hidden" : "label", entry.label);
  const line = make(
    "li",
    "line",
    link(
      entry.empty ? "row muted" : "row",
      entry.id,
      entry.icon && mb.icon(entry.icon),
      label,
      ...count(entry),
      entry.note && make("span", compact ? "hidden" : "note", entry.note),
    ),
  );
  if (tabs.length > 0) {
    const fold = button("fold", () => mb.fold(entry.id, !open), chevron());
    fold.setAttribute("aria-expanded", String(open));
    fold.setAttribute("aria-label", `Show pages of ${entry.label}`);
    line.append(fold);
    if (open) line.append(make("ul", "tabs", ...tabs.map(row)));
  }
  return line;
};

// A folder of a group: its entries stand under its name while it is open. In a
// narrow column its icon stands for them the same way.
const folder = ({ id, label, icon, open, current, dot }, entries) => {
  const { compact } = Anfra.nav;
  const fold = button(
    "row wide",
    () => mb.fold(id, !open),
    mb.icon(icon),
    make("span", compact ? "hidden" : "label", label),
    dot && make("span", "dot"),
    dot && make("span", "hidden", dot.says),
    !compact && chevron(),
  );
  fold.title = label;
  fold.setAttribute("aria-expanded", String(open));
  if (current !== undefined) fold.setAttribute("aria-current", "true");
  return make(
    "li",
    "",
    fold,
    open && make("ul", compact ? "folder" : "tabs", ...entries.map(row)),
  );
};

// A group's entries, each folder where its first entry stands.
const rows = ({ entries = [], folders = [] }) =>
  entries.flatMap((entry, index) => {
    const held = folders.find(({ id }) => id === entry.folder);
    if (held === undefined) return [row(entry)];
    const inside = (each) => each.folder === held.id;
    return entries.findIndex(inside) === index
      ? [folder(held, entries.filter(inside))]
      : [];
  });

// A named group that folds. A narrow column has no room for its name.
const group = (entry) => {
  const open = entry.open !== false;
  const heading = button(
    "heading",
    () => mb.fold(entry.id, !open),
    make("span", "label", entry.label),
    chevron(),
  );
  heading.setAttribute("aria-expanded", String(open));
  const section = make(
    "section",
    "",
    !Anfra.nav.compact && heading,
    open && make("ul", "", ...rows(entry)),
  );
  section.setAttribute("aria-label", entry.label);
  return section;
};

const nav = (className, label, ...inside) => {
  const element = make("nav", className, ...inside);
  element.setAttribute("aria-label", label);
  return element;
};

const USUAL = [
  "search",
  "teams",
  "home",
  "space",
  "recent",
  "groups",
  "resources",
];

function draw(given) {
  const { entries, tools, compact, place } = given;
  const order = [...new Set([...(given.order ?? []), ...USUAL])];
  const pinned = order[0] === "search";
  const groups = entries.filter(({ kind }) => kind === "group");
  const recent = entries.find(({ id }) => id === "core:recent");
  const spaces = entries.filter(
    (entry) => entry.kind === "space" && entry !== recent,
  );
  const places = entries.filter(
    ({ kind }) => kind !== "group" && kind !== "space",
  );
  const project = groups.filter(({ id }) => id.startsWith("group:"));
  const resources = groups.filter(({ id }) => !id.startsWith("group:"));
  const section = tools.find(({ id }) => id === "new_section");
  const parts = {
    search: () => !pinned && search(given),
    teams: () => teams(given),
    home: () =>
      places.length > 0 &&
      nav("part", "Main", make("ul", "", ...places.map(row))),
    space: () =>
      (spaces.length > 0 || section !== undefined) &&
      nav(
        "part",
        given.no_team,
        ...spaces.map(group),
        section &&
          button(
            "row wide muted",
            () => mb.tool("new_section"),
            mb.icon(section.icon),
            make("span", "label", section.label),
          ),
      ),
    recent: () =>
      recent !== undefined && nav("part", recent.label, group(recent)),
    groups: () =>
      project.length > 0 && nav("part", "Pages", ...project.map(group)),
    resources: () =>
      resources.length > 0 &&
      nav("part resources", resources[0].label, ...resources.map(group)),
  };
  document.body.className = compact ? "narrow" : "";
  lists.replaceChildren(...order.map((name) => parts[name]()).filter(Boolean));
  // The lists stay in the page, so they keep the place they were scrolled to. In
  // the phone's menu the host draws the brand, and its bar has the other tools.
  for (const element of [...document.body.children])
    if (element.matches(".head, .search")) element.remove();
  const above = [
    place !== "menu" && head(given),
    pinned && search(given),
  ].filter(Boolean);
  document.body.prepend(...above);
}

document.body.append(lists);
mb.onNav(draw);
