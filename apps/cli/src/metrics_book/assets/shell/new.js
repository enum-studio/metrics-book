// A navigation of the project's own, drawn from Anfra.nav.
// The contract, the settings and the rules: mb help parts nav
const style = document.createElement("style");
style.textContent = `
  nav { display: flex; gap: var(--mb-space-1); padding: var(--mb-space-2); }
  nav:not(.top) { flex-direction: column; }
  nav.top { box-sizing: border-box; min-height: 100%; padding-block: 0; }
  nav.top, nav.top ul { align-items: center; white-space: nowrap; }
  ul { display: flex; flex-direction: inherit; margin: 0; padding: 0; list-style: none; }
  nav:not(.top) ul ul ul { padding-inline-start: var(--mb-space-5); }
  li { display: flex; flex-direction: inherit; }
  .row { display: flex; align-items: center; gap: var(--mb-space-2); min-height: var(--mb-space-8); box-sizing: border-box; padding: 0 var(--mb-space-2); border: 0; border-radius: var(--mb-radius-nav-item); background: none; color: var(--mb-ink-secondary); font: inherit; text-align: start; text-decoration: none; cursor: pointer; }
  .row:hover { background: var(--mb-sunken); }
  .row[aria-current="page"], .row[aria-pressed="true"] { background: var(--mb-nav-highlight); color: var(--mb-ink); }
  .row:focus-visible { outline: var(--mb-focus-width) solid var(--mb-accent); outline-offset: calc(-1 * var(--mb-focus-width)); }
  .row > svg { flex: none; }
  .heading { color: var(--mb-ink-muted); }
  .count { margin-inline-start: auto; }
  .hidden { position: absolute; clip-path: inset(50%); }
  @media (pointer: coarse) { .row { min-height: calc(var(--mb-space-8) + var(--mb-space-3)); } }`;
document.head.append(style);
const root = document.body.appendChild(document.createElement("nav"));

const make = (tag, className, ...inside) => {
  const element = document.createElement(tag);
  element.className = className;
  element.append(...inside);
  return element;
};
// A row's icon, name and number. A screen reader hears what the number says.
const fill = (row, item) => {
  if (item.icon) row.append(mb.icon(item.icon));
  row.append(
    make("span", Anfra.nav.compact && item.icon ? "hidden" : "", item.label),
  );
  if (item.count)
    row.append(
      make("span", "count", item.count.short ?? "-"),
      make("span", "hidden", item.count.says),
    );
  if (item.note)
    row.append(make("span", Anfra.nav.compact ? "hidden" : "count", item.note));
  return row;
};
const button = (item, press) => {
  const row = fill(make("button", "row"), item);
  row.onclick = press;
  return row;
};
const entry = (item) => {
  const open = item.open === true;
  const row = item.href
    ? fill(make("a", "row"), item)
    : button(item, () => mb.fold(item.id, !open));
  // The mark makes it a link: its address, Tab, Enter and the current page.
  if (item.href) row.dataset.mbEntry = item.id;
  else row.classList.add("heading");
  if (!item.href) row.setAttribute("aria-expanded", open);
  const inside = open ? (item.entries ?? []).map(entry) : [];
  return make(
    "li",
    "",
    ...(item.href || !Anfra.nav.compact ? [row] : []),
    ...(inside.length ? [make("ul", "", ...inside)] : []),
  );
};

mb.onNav((nav) => {
  const team = ({ id, label }) => {
    const row = button({ label }, () => mb.team(id));
    row.setAttribute("aria-pressed", id === nav.team);
    return row;
  };
  const teams =
    nav.teams.length && !nav.compact
      ? [{ id: "", label: nav.no_team }, ...nav.teams]
      : [];
  root.className = nav.place;
  root.replaceChildren(
    ...nav.tools.map((tool) => button(tool, () => mb.tool(tool.id))),
    ...teams.map(team),
    make("ul", "", ...nav.entries.map(entry)),
  );
});
