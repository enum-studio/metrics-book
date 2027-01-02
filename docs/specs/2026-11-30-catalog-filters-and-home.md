# Catalog filters and a personal home

Proposed 30 November 2026, for Martin's review. Two features that share one
idea: a filter is a field, an operator and values, and a home section is a
saved filter.

1. **Operator filters** for the catalog, search, the command menu and MCP, in
   the style of Secoda ("Owner is not set", "Title contains orders").
2. **A personal home**: what a person pinned, what needs their attention, what
   they own, follow and last opened, above their team's curated home.

Secoda is the reference. It winds down on 31 January 2027, so people moving
from it will look for the same filters. What it does, from its docs and from
its live catalog:

- Filters are chips, ANDed. One chip is a property, an operator and one or
  more values; several values in one chip are ORed ("is any of"). There are no
  groups and no OR between chips.
- Operators by type. People: is, is not, is set, is not set. Text: is, is not,
  contains, does not contain, starts with, is set, is not set. Dates: on or
  before, after.
- The page URL holds the chips:
  `?filters=[{"filterType":"owners","operator":"is","value":["<id>"]}]`.
- The API gets a compiled tree, `{"operator":"and","operands":[{"operator":"or",
  "operands":[{"operator":"exact","field":"owners","value":"<id>"}]}]}`, with
  "is not" as a `not` node, beside `search_term` and `sort`.
- Properties: type, integration, related, title, description, tags, published,
  collections, owners, governance, verification, last updated, source, schema,
  database, table, has tests, tests passing, monitors, lineage, policy, plus
  custom properties.

## Decisions

### F1. One filter shape, anfra's

A filter is `{ field, operator, values }`, the shape of anfra's `QueryFilter`
without `modifier` and `aggregation`. The operator names are anfra's own, from
the pinned SDK (`@holistics/anfra-sdk` 0.24.0): `is`, `is_not`, `is_null`,
`not_null`, `contains`, `does_not_contain`, `starts_with`, `is_true`,
`is_false`, `before`, `after`, `last`. `is` with several values means any of;
`is_not` with several means none of. `values` is always a list, empty for
`is_null`, `not_null`, `is_true` and `is_false`.

Why: the catalog never reaches anfra and does not need to. But dashboard
dimension filters do, and they will want operators next ("Country is not
Denmark"). One vocabulary means an agent learns it once, a saved view of either
kind has the same shape, and a dashboard filter passes to anfra without a
translation layer. Inventing our own names, or Secoda's tree, would need a
mapping forever.

### F2. AND across filters, OR only inside one filter

A request carries a list of filters, all ANDed. A filter's values are ORed by
its operator. There is no nesting, no OR between filters and no free
expression. Secoda's screen works the same way, though its API accepts a tree.

Why: it maps one to one onto anfra's `filters[]`, which is also an AND list.
Anything more would need anfra's `conditions` (raw AQL), and AQL built from
person input is how a filter becomes an injection or a way around a row rule.
An agent that needs an OR makes two calls.

### F3. Each endpoint has a field registry, and the registry is the validator

Each filterable endpoint declares its fields: the type, the operators the type
allows, and how values are checked. An unknown field, a disallowed operator or a
bad value is refused with `filters.unknown_field`, `filters.operator` or
`filters.value`, carrying `field`, the measured value, the rule and a
`suggestion` (the nearest field, or the operators that type allows). The
registry compiles to parameterized SQL with fixed column expressions; no field
name or operator reaches SQL as text.

Catalog fields, first cut:

| Field | Type | Operators | Source |
|---|---|---|---|
| `kind` | enum | is, is_not | `catalog_node.kind` |
| `name` | text | is, is_not, contains, does_not_contain, starts_with | name and label |
| `description` | text | contains, is_null, not_null | `description` |
| `owner` | person | is, is_not, is_null, not_null | `metric_owner.email`; `me` is the caller |
| `team` | enum | is, is_not, is_null | `owner:` tag |
| `tier` | enum | is, is_not, is_null | `tier:` tag |
| `area` | path | is, is_not, starts_with | `domain:` path |
| `dataset` | enum | is, is_not | only datasets the caller may see |
| `label` | multi | is, is_not, is_null | `attrs.labels` |
| `policy_tag` | multi | is, is_not, is_null | only tags shown to the caller |
| `layer` | enum | is, is_not | `layer` |
| `template` | boolean | is_true, is_false | `template` |
| `changed` | date | before, after, last | definition changed at sync |
| `behind` | boolean | is_true, is_false | data freshness, 36 hours |
| `tests_failing` | boolean | is_true, is_false | `dbt_test_result` |
| `followed` | boolean | is_true, is_false | `metric_follower` for the caller |
| `pinned` | boolean | is_true, is_false | `pin` for the caller |

`last` takes `["7 days"]` style values from a fixed list. Text operators escape
`%` and `_`; the catalog is thousands of rows, so a trigram index is optional.

### F4. Visibility first, then filters, then text and ranking

Catalog reads keep the order `docs/decisions/catalog.md` requires: Cerbos
decides visible datasets and reports, the SQL limits to them, filters add
`where` clauses, and only then does hybrid text search rank and the limit
apply. A filter never runs after the limit, so counts and pages stay honest.
The free text box is `q` and is ANDed with the filters. Every request still
writes its one `describe` audit row, with the filter fields (not values) in
the detail.

### F5. Where filters appear

- `GET /api/v1/search` and the catalog lists take `filters` (JSON, at most 20
  filters, at most 100 values each) and `sort` (`relevance`, `name`,
  `changed`). `kinds` and `labels` stay as shorthands for `kind is` and
  `label is`, so existing callers and MCP calls keep working.
- MCP `search` gains the same `filters` argument and its tool description lists
  the registry, so agents filter instead of paging.
- The SPA holds filters in the URL as `?f=` with the same list, through the
  router's search params, so a link reproduces the view and a saved view stores
  it unchanged (it fits the 4 KB saved view limit).
- The filter chips reuse wave 1's chip and popover: pick a field, the operator
  defaults to `is` (`contains` for text), and the operator is a menu on the
  chip, as in Secoda. A column header's menu offers "Filter by this" too.

### F6. Rules for when data filters take operators

Out of scope here, but the shape is chosen so this is safe later:

- The api adds an operator allowlist in `apps/api/src/semantic/` before any
  person-chosen operator reaches anfra. Today `operator` is any string of up to
  64 characters.
- A person's filters are ANDed with row rules as separate `filters[]` entries
  the server appends; a client never sends row rules, and never `conditions`.
- A filter on a masked column is refused unless the caller may unmask it.
  Otherwise `contains`, `starts_with` and `before` reveal masked values one
  guess at a time.

## The personal home

### H1. Sections, in order

1. **Needs attention**, shown only when not empty. By default it holds what
   fired or broke: your personal alerts that fired, unread notifications, and
   metrics you own whose data is behind or whose tests fail. Housekeeping, such
   as metrics you own with no description or budgets you set with a month
   missing, appears only when the person turns that kind on (Martin, 30
   November 2026). The choice is per person, stored beside pins, and changed
   from the section's menu.
2. **Pinned**: what you pinned, in your order.
3. **Recent**: the last 8 things you opened.
4. **Yours**: metrics you own (`owner is me`), with freshness and test state.
5. **Following**: metrics you follow.
6. **Your team**: the curated home of your role (`team_home`), as today.

A new person has no pins, recents or ownership, so their home is the team
home, as today, with a short line on pinning. Sections 1, 4 and 5 are saved
filters from F3 (`owner is me and behind is_true`, `followed is_true`), which
is why the two features share one spec.

The attention kinds are a fixed list in the API (`alerts`, `data_health`,
`no_description`, `budget_missing`), stored as `home_preference.attention`
(a text array, one row per person, defaults `alerts` and `data_health`).
`PUT /api/v1/me/home/preferences` changes it under the pins' rules.

### H1a. Each thing appears once

Martin found the home "a bit busy" on 30 November 2026. Version 35 of the
prototype is the reference. These amend H1:

- **Alerts are a single line** at the foot of Needs attention, "3 alerts
  fired for you this week", opening the bell's list. The alerts themselves
  live in the bell only.
- **Questions for you to answer** join Needs attention as rows. The separate
  Questions card goes.
- **Pinned** shows metric tiles in the grid. Pinned pages and catalog lists
  follow as cards like Recent's, each with its pin menu.
- **Yours** shows 5 rows with "All 10" in its head. A row says its area and
  shows a state only when something is wrong (Behind, Tests failing). "Fresh,
  tests pass" is not written.
- **Recent** shows 6 pages, without a kind label, and leaves out Settings
  pages. The Saved card goes; Saved is in the sidebar.
- **Your team** shows its curated pages only. Its KPI row goes, because the
  team's dashboard holds the same numbers.
- **A team's metrics are its members' key numbers** (the owner, 18 December
  2026, changing the line above). The list is the person's own pins, else the
  picked team's metrics (the first team's in `shell.yml` order when none is
  picked), else the project's `home.metrics`. Withheld numbers drop before 8 are
  taken. The 30 November reason no longer holds: a team looks after more key
  numbers than any one page shows, and they replace the project's row instead of
  adding one. Those metrics are no longer name cards under Your team; its pages,
  areas, reports and metrics past the eighth stay.
- The header holds the title and freshness only. The lede goes for a
  returning person.

### H2. Pins are server-side and capped

New table `pin`: `user_id` (FK, cascade), `kind` (`metric`, `page`, `report`,
`dataset`, `model`, `term`, `view`), `target`, `position`, `created_at`.

- Unique per person and target, and per person and position.
- A trigger caps a person at 50 pins.
- Target CHECKs reuse `team_home_item`'s. A `view` pin references
  `saved_view.id` and cascades.
- Routes: `GET`, `PUT` (reorder, at an expected revision) and `DELETE` on
  `/api/v1/me/pins`, under saved views' rules: own browser or `mb-cli` sign-in
  only, refused during impersonation, audited in the same transaction.
- A pin you can no longer see is hidden, not deleted. A pin whose target was
  renamed or removed shows as "Moved or removed" with an unpin button, the rule
  team curation uses. Superseded by your-space Y3 (20 December 2026): such a
  pin is left out alike, and deleted once its target is gone for everyone.
- A pinned metric whose number you may not see reads "Hidden for you", with an
  unpin button (`state: "hidden"`). A key number of the project's that you may
  not see is left out before the home takes its eight. The API decides both by
  the rule a page uses (`withheldMetric`), so no tile is drawn empty (18
  December 2026).

Pin from a resource's header, from the right-click menu, from the command menu,
and with `p` on a focused row.

### H3. Recents are server-side, and only what a person opened

New table `recent_visit`: `user_id`, `kind`, `target`, `at`. One row per
target, updated on each visit, and a trigger keeps the newest 30 per person.
The home's read answers all of them that the person may still open: the home
shows its newest few, and the navigation the last ordinary pages, at most five
(2 January 2027). Visits to entity pages are among the 30, since a page's usage is
counted from them, and are never answered: a person who opens many entities in a
row sees fewer things in both lists.

- The SPA posts `POST /api/v1/me/recents` when a resource page settles.
  Hover previews, quick look, MCP and API reads do not count, so recents mean
  "opened", not "fetched".
- Recents are never written or shown during impersonation, so an admin viewing
  as someone never sees, or changes, what they opened.
- This replaces the port spec's D6: recents were left out because the SPA keeps
  no data of its own, and this keeps that rule by storing them in the API.
- Reading `audit_event` for recents was considered and rejected. It is a
  security log with its own retention and grants, and it counts every fetch.

### H4. One read for the whole home

`GET /api/v1/me/home` returns the sections at once. Every item is resolved
through the same visibility as the catalog, with one `describe` audit row. Each
section has a count, at most 8 items and a "Show all" link that opens the
catalog with that section's filter in `?f=`. MCP gets a read-only `get_my_home`
tool later, if agents ask "what is on my home"; no MCP tool writes pins.

Built 1 December 2026 (wave B): `GET /api/v1/me/home` keeps the curated
team answer (`sections`, `fallback`, `next_cursor`) and adds `attention`,
`recent` and `health`, so `mb`, MCP and the curation screens keep their
contract. Pins, owners, follows and questions keep their own routes. The
"Show all" links with `?f=` wait for wave A's filters. Two differences from
H4: a home read writes the curation read's row, one `describe` row per 64
owned metrics for freshness and one `view` row for failing tests, not one
row; and the API stores `no_description` and `budget_missing`, but the home
neither offers nor draws them yet.

## Waves

| Task | Owns |
|---|---|
| A. Filter registry and search | `apps/api/src/services/catalog-filters.ts` (new), `search.ts`, `catalog-tree.ts`, `rest/validation.ts`, MCP `search`, OpenAPI, tests |
| B. Pins, recents and the home read | `apps/api/src/db/schema.ts`, `drizzle/`, `services/pins.ts`, `services/recents.ts`, `services/home.ts`, `rest/me.ts`, restore allowlists, `docs/security/threat_model.md`, security tests |
| C. Filter chips, catalog and search | `apps/web/src/catalog/`, `apps/web/src/search/`, `url-state.ts` |
| D. The home screen | `apps/web/src/catalog/home/`, pin buttons on resource headers, right-click and command menu actions |

A and B run in parallel; C needs A, D needs B. B gets a security review: two
new person-owned tables and `/me` routes.

## Open for Martin

- **Follow and pin.** Follow means "tell me when it changes", pin means "put it
  on my home". Kept separate, because a person follows more than they want on
  their home. They could merge later.
- **Owner.** `owner` reads the assigned person (`metric_owner`) and `team`
  reads the `owner:` tag. Models and reports have no assigned owner today, so
  "Yours" lists metrics only until they do.
