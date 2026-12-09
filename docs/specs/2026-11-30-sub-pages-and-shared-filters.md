# Sub pages, and filters that follow you between pages

Proposed 30 November 2026 from two requests Martin made that day:

- "We want to have sub pages on reports. so under Profit there might be sub
  pages to it."
- "If you have filtered for a specific country on one page and you go to
  another page then that country value is inserted into the filter on the new
  page you visit. so a global state of filter values. When you click clear
  filters on one page then the value in global state of the filters on that
  page you clear on are cleared from global filter state."

The design reference is version 38 of the prototype artifact: `#d-profit`, its
tabs By market and Margin bridge, and the filters on any two pages.

## Decisions

### P1. A page's sub pages live in a folder named after it

- `pages/management/profit.yml` is the parent.
- Its sub pages are the files in `pages/management/profit/`, such as
  `by-market.yml` and `margin-bridge.yml`.
- The parent lists their order: `subpages: [by-market, margin-bridge]`.
- A sub page has the same format as any page, with its own blocks, filters and
  lede. It has no sub pages of its own: one level only.
- `mb check` refuses:
  - a listed sub page with no file (`pages.subpage_missing`);
  - a file in the folder that the parent does not list
    (`pages.subpage_unlisted`);
  - a sub page with its own `subpages` (`pages.subpage_nested`);
  - an entity page with `subpages`, or an entity page in a parent's folder
    (`pages.subpage_entity`);
  - a sub page listed in a `shell.yml` group (`pages.subpage_in_shell`). The
    shell lists the parent, and the sub page shows under it.

  Each refusal names the file and the fix. The api refuses the same catalog
  at start.
- `mb page add management/profit/margin-bridge` also adds `margin-bridge` to
  the parent's `subpages`, both files or neither.
- Addresses follow the files: `/pages/management/profit/by-market`.
- 9 December 2026: an entity page may have sub pages. `pages/partners/[partner].yml`
  lists `subpages: [usage]`, and `pages/partners/[partner]/usage.yml` is read
  for the same entity at `/pages/partners/P-1/usage`, scoped by the parent's
  parameter and decided by Cerbos like any page. `pages.subpage_entity` now
  refuses only a sub page with an entity parameter of its own: one parameter
  per family.

### P2. How sub pages show

- **Tabs.** Every page in the family shows the parent's title, then a row of
  tabs under the header:
  - Overview, which is the parent's own content;
  - then the sub pages, by their `tab:` label, or their `page:` title when
    there is no label.
- The lede is the open page's own.
- **The sidebar** lists the sub pages indented under the parent, with a rule.
  The open sub page is marked, and the parent reads as current too.
- **Narrow screens.** The top bar names the section, as N1 says. On a phone
  the tabs scroll sideways, and the drawer holds the same indented list.
- **Pins, saves and search** treat a sub page as a page with its own address.

### P3. Filter values are shared between pages

- **What is shared.** Each filter value is held once, by the filter's key
  (`country`, `channel`, `period`, `compare`), for the person in this browser.
- **What a page shows.** A page shows only the filters its file declares
  (`filters:`). Opening a page fills each declared filter from the shared
  value.
- **Values a page doesn't declare** stay in the shared state, unapplied and not
  shown. Profit by market declares only country, so a channel set on Profit's
  Overview waits there and returns on the next page that has channel.
- **Changes.** Changing a filter on any page changes the shared value.
  Removing a chip removes that key from the shared state.
- **Clear filters.** This button shows at the end of the chips whenever a
  filter is set. It removes the open page's declared keys from the shared state
  and nothing else, as Martin described.
- **The address** carries the filters the open page applies, so a copied link
  still opens exactly what the person saw. Opening a link with filters writes
  them into the shared state.
- **A link wins for the whole page.** A link that names some of a page's
  filters sets all of the page's declared filters. A declared key the link
  does not name leaves the shared state. Keys the page does not declare stay.
- **Storage.** The shared state is kept in the browser (`localStorage`). It
  never goes to the server, so it grants nothing. Every query is still decided
  per person by Cerbos (rule 5). It carries the id of the person whose data the
  page shows. Another person's entry is never read, and the next write
  replaces it. Nothing is read or written before the person is known.
  Sign-out and the start or end of a view as another person remove the entry.
- **A value with no data on a page,** such as a country a dataset doesn't
  cover, still applies, and the page shows its usual "No data for these
  filters" state with Clear filters.

### P4. Agents

- `mb page export <path> --filter country=Denmark` and the MCP tools take
  filters per call. Agents have no shared state between calls.
- `mb page list --json` shows each page's `parent` and `subpages`.

## Waves

| Wave | Area | Work |
|---|---|---|
| A | apps/cli | P1 in the project format, the `mb check` refusals, `mb page list` |
| B | apps/api | sub pages in the page catalog and routes, with authorization tests |
| C | apps/web | P2 tabs and sidebar, P3 shared filter state in `use-filters.ts` |

Wave C's shared state is web-only, so P3 needs no API change.
