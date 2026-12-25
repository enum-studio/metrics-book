# Your space, 10 December 2026

Status: proposed for 0.5.0. Martin's idea; the name (Y0) and the open
questions at the end wait for his answer. Everything else is decided here
and built on `claude/personal-space`.

## The goal

The sidebar's team switcher starts on "All teams", which lists every page of
every team. Once a project has many pages that list is noise. Each person
gets a space of their own instead: sections they name ("Monday morning"),
holding the pages, reports and single blocks (a KPI tile, a trend, a table)
they put there, in the order they choose.

The home stays where pinned things show. The space is where a person
arranges their own sections, like building their own home.

## What exists on 41fcb26

- **Saved** (`docs/specs/2026-11-30-saved-usage-questions-adoption.md`, S1):
  `saved_folder` (name, parent, position, three deep, 100 per person) and
  `saved_item` (kind, target, folder, 500 per person), the `/api/v1/me/saved`
  routes, `mb saved` and the `/saved` screen with its folder tree in the
  sidebar. Items have no order of their own and no name of their own.
- **Pins** (home spec H2): `pin`, 50 per person, ordered, shown on the home's
  Pinned section. A view pin points at a `saved_view` (a page's filters
  under a name).
- **The team switcher** (`apps/web/src/pages/rail.tsx`): "All teams" (value
  `""`), the curated team homes and the teams `shell.yml` groups name. A
  group without `teams` shows under every choice; a group with `teams` shows
  under its teams and under All teams.
- **The page read** (`POST /api/v1/pages/{path}/read`, page planner spec D1):
  decides the page through Cerbos, turns its blocks into asks and runs each
  planned query through `queryDataset`, so every query is decided and
  audited. Blocks are named by their place in the page as the reader sees
  it, `<section>.<block>`; `getPage` already leaves out blocks over datasets
  the reader may not query.
- **Team homes** (`docs/specs/2026-11-07-team-curation.md`): sections an
  admin curates per team, shown on the home. Unchanged here.

Saved folders already are a person's own named, ordered, nestable places.
The space is built on them: a section is a top-level saved folder, a
sub-section a folder inside it. Nothing about saved items needs to move.

## Decisions

### Y0. The name

| Name | For | Against |
|---|---|---|
| **Your space** (recommended) | Matches "Your team" on the home; short in the rail; says it is personal without saying how it works | "Space" is a little generic |
| Your board | Suggests arranging cards, which the blocks are | Reads as a kanban board, and "board pack" is already a folder example |
| Your desk | Warm, personal, a place you work from | Less obvious that you build it; translates oddly |

The label is one constant (`SPACE_TITLE` in `apps/web/src/space/title.ts`),
so a later rename touches one line and the tests that read it.

### Y1. What can go in a section

- Every kind a saved folder already holds: metric, page, report, dataset,
  model, term, source. Pages and reports are the ones the space is for.
- **A block** (new kind `block`): one block of a page, such as a `kpi_tiles`,
  `trend` or `table`. Its target is a server-made UUID, as a view pin's is
  its saved view's id, so the same block can sit in two sections with
  different filters.
- A block keeps either **the page's filters at the time it was added**
  (`filters`: the page's own filter values from the address, such as
  `{"period": "last_30_days", "country": ["DK"]}`) or **none** (`filters:
  null`, live: it follows the page's defaults). A relative period stays
  relative: "last 30 days" kept on 1 December still means the last 30 days
  on 20 December. The person chooses in the Add dialog; "Keep these filters"
  is preselected when the page has filters set.
- Member blocks (`alerts`, `records`, an app's view) and blocks of a guide page cannot be
  added: they are about the person reading the page, or prose.
- A page with filters kept is a saved view; filing saved views in sections is
  a follow-up (Q2), as views keep their own place on the page today.

### Y2. How a block in the space reads its data (rule 5)

A block in the space is read by the page read, never by a new data path:

```
POST /api/v1/pages/{path}/read
{"filters": {...kept or none...}, "blocks": ["2.1"]}
```

`blocks` is new and optional: at most 20 places, each `<section>.<block>`.
The read decides the page through Cerbos exactly as before, plans the
page's asks, then keeps only the asks and refusals of the named blocks. Each
planned query runs through `queryDataset`, decided and audited, linked to
the read. A place that is not on the page as the reader sees it reads
nothing. So a block in the space costs the queries of that block, not the
page's.

### Y3. Finding the block again, and what disappears

A block's place moves when someone edits the page, and differs between
readers who see different blocks. Each block item therefore stores:

- `page_path`, and `block_place` as the reader saw it when they added it;
- `block_key`: a digest of the block's kind and the metrics and datasets it
  reads, computed by the server from the page definition at that place.
  Titles, questions, widths, draw options and `template` are left out, so
  renaming or redrawing a tile keeps it. `settings` counts on a `custom`
  block alone, where it says what the block shows.

The space's read (`GET /api/v1/me/saved`) resolves each block item through
the reader's own visible pages (`linkPages`, Cerbos decided, audited):

1. The page is not visible to the reader, or the project no longer has it:
   the item is **left out** (below).
2. The block at `block_place` has `block_key`: it is the block.
3. Otherwise the first block on the visible page with `block_key`: it moved;
   the answer carries its new place.
4. No visible block has the key, whether its metric or dataset is now
   refused to the reader or the block is gone from the page: **left out**.

An item the person may no longer open, of any kind, block or not, hidden or
deleted, is left out (changed 20 December 2026; before, it showed as a "No
longer available" card with Remove). It is in no list, count, position,
undo or state answer of theirs, and a write that names it answers like a
missing item. Both cases answer byte for byte the same, so a person cannot
watch whether a page, block or metric they lost still exists. The row stays,
and the item shows again if it comes back (a pin after the ones the person
reordered meanwhile). Only once the target is gone for
everyone does the api delete the row: its page, report, dataset or catalog
entry is not served at a commit whose catalog sync has passed
(`apps/api/src/services/saved-prune.ts`). A block is deleted with its page
only, since its key was taken from the page as its reader saw it. Folders
stay, empty or not. The one exception is the limit: the 50 pins and 500
items count every stored row, so a person who fills their slots on purpose
can count the rows they cannot see, and so notice when a cleanup deleted
some. That residual is accepted in `docs/security/threat_model.md`.

Every item in the answer carries `block: {page, place, filters} | null`; the
web reads `place`, never the stored one.

### Y4. Order, names, removal

- `saved_item` gains `position` (order within its folder) and `name` (the
  person's own label, 1 to 60 characters, null for the resource's own
  label). Existing items get positions by `created_at`, so they show in the
  order they always did. Nothing else about them changes.
- `PATCH /api/v1/me/saved/items` `{kind, target, folder_id?, index?,
  name?}` moves an item to a folder (it goes last there), to a place among
  its siblings (the others renumber), or renames it. `name: null` restores
  the resource's label.
- A folder patch takes `index`, its place among its siblings, which
  renumbers them, so Move up and Move down are one call each. The existing
  `position` field keeps its meaning (the raw value), so older callers are
  unchanged; a patch names one or the other.
- Sections rename and delete through the folder routes that exist; delete
  keeps its Undo.
- **Desktop and phone use the same controls**: each section and item has a
  menu (the kit's popover) with Move up, Move down, Move to section, Rename
  and Remove. No drag and drop in this change: menus work with a thumb, a
  keyboard and a screen reader alike, and drag can come later on top.

### Y5. Where it lives

- The route stays `/saved`, titled Your space, and `/saved?folder=<id>`
  opens one section. Keeping the address keeps every link, bookmark and the
  `saved` key of `shell.yml`'s `ui.sections` working, so a project that
  turned the section off has it off still. The sidebar on the space lists
  All sections, Pinned and the section tree, as Saved's did.
- The space shows each top-level folder as a section, in order, its
  sub-folders as sub-sections, and items without a folder last, under "Not
  in a section". Blocks draw live at their page width rules (full width on a
  phone); pages and reports show as link cards; other kinds as rows.
- **The team switcher's first choice becomes Your space** for a person
  signed in as themselves, with the space served. Choosing it opens the
  space. Under it the sidebar shows a Your space link, then the groups that
  name no team; a person with no team choices sees the link without a
  switcher. The sections show in the sidebar once the space is open, so
  they are not listed twice. Groups that name teams show only under their teams. A visitor
  who cannot have a space (the demo, a service account, viewing as
  someone) keeps All teams as today.
- **Every page stays in reach**: the Catalog links Pages under Reference
  (`/catalog/pages`), every page the reader may open, by group, with the
  teams each group names. The catalog's reports list stays where it is.

### Y6. Who may read and change it

A space belongs to one person's own sign-in, as saved items do: the browser
or `mb-cli`, never a service account, demo visitor, impersonation or export
(`ownSignIn`). Every read and change writes `audit_event` through the saved
gate, as today. Another person's item answers like a missing one. Adding a
block decides the page through Cerbos and refuses a place the reader cannot
see with `saved.target_unavailable`, the same answer as a missing one.

### Y7. CLI and MCP

- `mb saved --json` carries the new fields (`position`, `name`, `block`)
  with no change to the command.
- `mb saved space [--json]` prints the space as sections: each section's
  items in order, blocks with their page, place and kept filters, then what
  sits in no section. It reads `GET /me/saved` like `mb saved`, so a block
  the reader can no longer see is not in it.
- MCP gets no space tool in this change: saved items are refused to every
  client but the browser and `mb-cli` today, and widening that is Martin's
  call (Q1).

## Data change (migration 0122)

`saved_item`:

| Column | Type | Rule |
|---|---|---|
| `position` | int, not null, default 0 | `>= 0`; backfilled by `created_at` per folder |
| `name` | text, null | 1 to 60 characters, no outer spaces, no control characters |
| `page_path` | text, null | a page path, only for `block` |
| `block_place` | text, null | `^[0-9]{1,4}[.][0-9]{1,4}$`, only for `block` |
| `block_key` | text, null | 64 hex characters, only for `block` |
| `filters` | jsonb, null | an object of at most 8 KiB, only for `block` |

`saved_item_kind_check` adds `block`, whose target is a UUID
(`saved_item_target_check` already has the case). `saved_item_block_check`
ties the block columns to the kind. `api_rw` may insert the new columns and
update `folder_id`, `position` and `name`, nothing else. No function or view
is added, so restore's lists are unchanged. The down migration drops block
items and the columns.

## Acceptance

1. A person adds a KPI tile from a dashboard to a new section "Monday
   morning" with the page's filters kept; the space draws that tile alone,
   with those filters, and its read's audit rows name the page and each
   query.
2. Existing folders and items appear in the space unchanged, in the order
   `/saved` listed them.
3. Security: a block whose page the reader may no longer view, or whose
   metric's dataset they may no longer read, is absent from
   `GET /me/saved`, and the page read with `blocks` refuses the page or
   reads nothing; another person cannot list, move, rename or remove it; a
   service account, a demo visitor and an impersonation are refused.
4. Sections and items reorder, rename and remove from their menus at 1920,
   1280, 768 and 375 wide, light and dark.
5. A person sees Your space in the team switcher and no All teams; the demo
   visitor still sees All teams; every page is listed under Resources, Pages.

## Execution

One branch, worked in this order, each step tested before the next:
migration and service (API), the page read's `blocks`, the web (space
screen, add-block dialog, rail, Pages list), the CLI, then every
`apps/api/src/http/*_security_test.ts` one file at a time, the ops-upgrade
and sync-schema security tests, and screenshots.

## Open questions for Martin

- **Q1.** Should an MCP client read its person's space (read only)? Today
  saved items answer only the browser and `mb-cli`.
- **Q2.** File saved views (a page with its filters) in sections too?
- **Q3.** Should the home show one chosen section beside Pinned, or stay as
  it is?
