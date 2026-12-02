# The Metrics Book: guides that teach the business in 15 minutes

Proposed 30 November 2026, for Martin's review. The design reference is
version 17 of the prototype artifact: Metrics Book in the sidebar, a guide,
an area page, a metric's preview sheet and the metric definition page.

## What success means

Martin set the measure on 30 November 2026:

- A new person reads the guides and understands three things in 15 minutes
  or less: the company's metrics as a whole, how they relate, and the metrics
  of their own area.
- The same guides help an AI agent understand the business.

Everything below serves one of those two tests. Each has a check that can
fail: `mb check` measures the reading time (G2), and an agent eval asks
onboarding questions an agent can answer only from the guides (G7).

## What exists

Most of the parts are already built. The gaps are in how they are shown.

- **Guides are pages.** A page with `kind: guide` has no filter bar and is
  built from blocks (`docs/specs/2026-11-24-pages-blocks-actions.md`,
  "Metric documentation and reading pages"). The reading blocks exist in
  `apps/web/src/pages/blocks/`: `prose`, `equation`, `areas`, `metrics`,
  `metric_card`, `naming`, `glossary` and `metric_list`. The template ships
  `pages/guides/how-the-business-works.yml`.
- **Documentation is in the project format.** `docs/standards/naming.md`
  defines a description's sections. Definition, When to use and Formula are
  required. Why it matters, Not for, Also called, Not the same as, Caveats,
  Decisions, When it moves, Moves with and Read it by are optional. The tags
  `importance:` and `owner:<team>` are also defined there. The template's
  datasets fill them. The API returns them as `documentation` and
  `moves_with` (`apps/api/src/services/catalog-shapes.ts`).
- **The tree is proven.** `semantic/metric_tree.yml` holds sum, product and
  influences edges. The template check rebuilds every arithmetic edge month by
  month on the dev build (`apps/cli/src/metrics_book/template_semantics/check.py`).
  So a guide can show a sum as a fact.
- **Areas are files.** `semantic/areas/<area>.yml` gives each area a label,
  a line, its question and an order.
- **Agents read pages.** The MCP tool `get_page` returns a page as Markdown
  (`apps/api/src/services/page-markdown.ts`). That includes the equation, and
  every documentation section of a `metric_card`.

## The gaps

1. The `equation` block shows names only: no values, no change.
2. Nothing shows where a euro of sales goes, or why a number moved.
3. A metric link in a guide navigates away, so the reader loses their place.
4. There is no time budget, so nothing keeps the guides inside 15 minutes.
5. The metric definition page from wave 3 shows Definition and When to use.
   It leaves out the other nine sections the project already writes.
6. The shell lists guides under their folder name, between dashboards.
7. The Markdown agents get from `get_page` has no values in its sums, and no
   eval proves an agent learns the business from it.

## Decisions

### G1. Metrics Book is a sidebar section of guides

- The project's `shell.yml` already declares the sidebar's groups, and the
  template has a "Metrics book" group of guides. One group may carry
  `book: true`. That group is the Metrics Book:
  - its pages, in the order written, are the guides, and the first is the
    start guide;
  - the sidebar shows it as "Metrics Book", with Overview first, then the start
    guide, then the area pages of the team chosen in the Team switcher (G3),
    then the rest of the group's pages.
- No new page field is needed: `shell.yml` already sets the order.
- Metrics Book and Resources always sit at the bottom of the sidebar, in that
  order, below every report section (Martin, 30 November 2026). The core
  places them there wherever the book group is written in `shell.yml`, and
  whichever team is chosen.
- Overview lives at `/book`, built into the core rather than a project page.
  It shows, in this order:
  1. the start guide, as one card with its headline sum;
  2. "For <team>": that team's area cards, shown only when a team is chosen;
  3. the other guides;
  4. the other areas.
- Overview has no reading path, read marks, coverage figures or authoring
  help (Martin, 30 November 2026). Coverage and how to write a guide are for
  agents and maintainers. They live in `mb` and in the MCP tool descriptions
  (G7), not on a reader's screen.
- The catalog stays under Resources. The Metrics Book explains the business;
  the catalog looks up one metric.

### G2. The guides fit in 15 minutes, checked, not shown

- Reading time is computed when the page catalog is compiled, never written.
  It is stored as `reading_minutes` on each guide page and on each area:
  - prose: words at 200 a minute;
  - fixed time per block shown: equation 20 s, bridge 40 s, drivers 40 s,
    areas 60 s, metric_card 60 s, naming 60 s, and 10 s for each metrics card
    shown before "Show all";
  - an area page: 30 s for its question, 20 s for its sum, and 10 s for each
    card it shows (six drivers and four of each other tier at most).
- Each guide's header and each area page show their own minutes. There is no
  total on screen.
- A team's areas are database state, so `mb check` cannot know them. It
  budgets one area instead, which matches the measure: the person's own area.
  - `pages.book_too_long` refuses when the book group's guides add up to more
    than 11 minutes.
  - `pages.area_too_long` refuses when one area page runs over 4 minutes.
  - Each refusal carries the measured minutes for each guide or area, the
    rule, and a suggestion, such as "show 4 cards in the profit area instead
    of 9".

### G3. Area pages are generated, so they never drift

- `/book/areas/$area` is built from three sources: the area's file, each
  metric's `tier:` and `importance:` tags, and the tree. No project file holds
  an area page.
- The page shows:
  - the area's question, and who steers it, from `owner:<team>`;
  - where the area sits in the sum: the tree row whose result is the area's
    headline metric;
  - the metrics in rows by tier: "What it aims at", "What moves it", "What
    must not break" and "What explains it". Critical metrics come first. Six
    drivers and four of each other tier are shown, then "Show all".
- `role:building_block` metrics and `plan_` metrics stay off the cards. The
  count line names the plan metrics and links the Budget tab.
- An area page stays within 4 minutes on the template, so the check holds.
- A team's areas are the `area` items on its curated team home
  (`docs/specs/2026-11-07-team-curation.md`). They follow the Team switcher
  the sidebar already has (`apps/web/src/pages/rail.tsx`). With All teams
  chosen, or a team whose home lists no area, Overview shows no team section.
  Nothing new is stored: the switcher's choice and the team homes already
  exist.

### G4. The blocks show numbers, and why they moved

All values come through the same query service as a dashboard: decided by
Cerbos and written to `audit_event`. A guide has no filter bar, so it reads a
page-level `period:`, defaulting to the last 90 days against the same period
last year.

- **`equation`** gains a value and a change on every card. The result card is
  set apart. A term the reader may not see shows "Not visible to you", as the
  block does today for an incomplete sum.
- **`bridge`**, new. Its input is a metric with sum edges. It walks those
  edges down from the metric and draws a waterfall:
  - the start line;
  - each cost or addition, signed;
  - each subtotal in bold;
  - each line's share of the start.

  On a phone each line becomes a row with its bar below.
- **`drivers`**, new. Its input is a metric with a product edge. It writes one
  paragraph on why the metric moved: each term's share of the change, in
  proportion to its log change. The larger term is named first. Below that it
  lists the metric's influences edges as "What moves it", each with the
  direction and reason from Moves with.
  - The split is computed in `apps/api/src/services/` and returned with the
    block, so the page and `get_page` say the same sentence.
- **`areas`** gains the headline values. **`metrics`** gains the tier rows
  from G3.

### G5. A metric opens beside the guide

- Every metric link in a guide opens a sheet on the right: card, bridge row,
  prose `[[link]]` and Moves with entry alike. The sheet holds the
  `metric_card` content in the standard's order:
  - the definition, then the value and its change;
  - the formula, from the tree;
  - Moves with;
  - Why it matters, When to use, Not for, Not the same as, Decisions, When it
    moves, Caveats, Read it by and Also called;
  - Who may see it and the business owner.
- The footer has "View full page", to `/catalog/metrics/$dataset/$metric`,
  and a button that copies the key.
- The URL holds the sheet as `?metric=<dataset>.<metric>`, so a link to a
  guide with a metric open works.
- Behaviour:
  - a link inside the sheet swaps the metric;
  - Escape closes it, and focus returns to the link that opened it;
  - a modifier-click keeps its browser meaning;
  - on a phone the sheet is full width.
- It reuses the lineage inspector's sheet frame, not a second one.

### G6. The metric definition page holds every section, folding the rest

This extends wave 3's definition page (`apps/web/src/catalog/metric/page.tsx`).

Martin asked on 30 November 2026 for a cleaner first glance with the rest a
click away. Sections that stop a wrong reading stay open; the rest fold.

- **Main column, open:**
  - What it measures;
  - When to use and Not the same as, side by side;
  - Caveats, set apart;
  - How it is computed: the formula from the tree, above the AML.
- **Main column, folded.** Each fold is a `<details>` row with its title and
  a one-line preview, closed on load:
  - Why it matters, opening to Why it matters and Not for;
  - Decisions it drives, opening to Decisions and When it moves;
  - Moves with, with its count and the first two names, "Orders, Average
    order value and 3 more";
  - Built from, "Sales dataset, `fct_orders` and 4 models". The lineage
    graph sits inside this fold, under the chain, with "Open full lineage";
  - Related metrics, "Used in 3, mentioned in 12", opening to Made from,
    Used in and Mentioned in;
  - Changes, with its count and the latest, "Exclude test orders from net
    sales, 12 Nov".
- **Side column**, in this order:
  - the completeness panel;
  - Trust: status, freshness now, tests, freshness target, closed periods;
  - Owners: business, technical, budget owner;
  - Reading it: better when, format, how it adds up, time grain, split by,
    and Read it by when written;
  - Used on, closed, with its count and "1 page, 4 reports";
  - Details, closed: name in code with a copy button, Also called, dataset,
    time column, tier, importance, tags, Explained in (the guides that name
    this metric, and its area page), labels and the project's own fields.
- Usage counts are not on this page; they live in the Usage report and the
  header's reader chip. Followers are not listed.
- An unwritten section is never hidden. A folded one previews "Not written
  yet" and says it inside. An empty side fact is not a row of its own; the
  completeness panel names it.
- Where a fact comes from (git, app, measured) shows on hover or focus on a
  desktop, and inside the open Details beside its legend everywhere.
- A completeness line counts the sections written. `mb check` warns with
  `semantic.section_missing` for a critical or high-importance metric that
  lacks any of Why it matters, Caveats, Decisions, When it moves or Moves
  with. The three required sections already refuse through the existing
  `semantic.section_*` codes.
- Model pages show what the dbt manifest holds, each only when present:
  - `access`;
  - whether the contract is enforced;
  - `version`;
  - `deprecation_date`;
  - the grain, and the primary key from the tests.

### G7. Agents learn the business from the same guides

- `get_page` renders:
  - `equation` with values;
  - `bridge` as a signed list with each line's share;
  - `drivers` as the same sentence the page shows.
- `get_page("book")` returns the start guides, then every area page, then
  the other guides, each as a page path the agent can fetch.
- The `get_page` tool description names the Metrics Book and says to read the
  start guide before answering a business question for the first time in a
  session. The project's `AGENTS.md` managed block says the same.
- Coverage and authoring live in tools, not on screen:
  - `mb book coverage --json` lists the metrics no guide names, by area and
    importance;
  - `mb pages --help` documents the guide blocks, `book: true` and the
    reading-time checks.
- A new agent eval task, `onboarding`, gives an agent `get_page` and `search`
  only. It must answer eight questions about the template business:
  - the north star;
  - how net sales splits;
  - what moves orders;
  - which metric to use for a named question;
  - the refunds caveat;
  - where marketing spend sits in the sum;
  - who steers returns;
  - what "rate" means in a name.

  It is graded by the existing grader and runs at release only, like every
  agent eval.

### G8. The template ships two guides

- The shell's "Metrics book" group becomes "Metrics Book" with `book: true`,
  listing the two guides below in this order.
- `pages/guides/how-the-business-works.yml` becomes
  `how-the-shop-makes-money.yml`, the start guide, in about 8 minutes. Its sections:
  - the one sum (`equation` for contribution profit, and the two products
    under net sales);
  - where a euro goes (`bridge`);
  - what moves sales (`equation` and `drivers`);
  - the eight areas (`areas`);
  - read it with care (`prose` with three caveats);
  - where to go next.
- `reading-a-metric-name.yml` comes second, in about 3 minutes. Its blocks are `naming`, plus `prose` for the five rules.
- Both carry the template label (rule 9). Removing them leaves Overview with
  only the area pages, and the project passes `mb check --all`.

## Security

- Every value in a guide is a data request through the service layer:
  decided by Cerbos and written to `audit_event` (rule 5). The sheet and the
  blocks show "Not visible to you" for a metric the reader may not see. They
  never show a value or a definition the catalog would withhold.
- A team's area list comes from the curated team home the reader may already
  read. A non-member sees no other team's home, as today.
- `/book` and `get_page("book")` list only pages and areas the reader may see.
- No route writes a page, a description or a tree edge (rule 6). This spec
  adds no write route.

## Waves

| Wave | Area | Work |
|---|---|---|
| A | apps/api | `book` and `reading_minutes` in the page catalog; the `bridge` and `drivers` services and routes; `GET /api/v1/book`; `get_page` Markdown for the new blocks, `book` and area pages; the `get_page` tool description |
| B | apps/cli | `book: true` in the shell schema; the `bridge` and `drivers` block schemas; `reading_minutes` in the compiled catalog; `pages.book_too_long` and `pages.area_too_long`; `semantic.section_missing`; `mb book coverage`; the `onboarding` eval task |
| C | apps/web | The sidebar group and Overview; the area page route; the block changes; the metric sheet; the definition page sections |
| D | templates | The two guides, written against the 15-minute check |

C builds on A's response shapes and can start from the shapes in this spec.
D needs B's check. The UI port's owner takes C. A, B and D are dispatched
separately.

## Not in this spec

- Guides written in Markdown files. Pages and blocks already carry them, and
  a second format would split the checks.
- Editing a guide on the screen. Guides change in git (rule 6).
- A reading path, read marks or a quiz. Martin turned down the reading path
  screen on 30 November 2026; the 15-minute budget is a check, not a widget.
