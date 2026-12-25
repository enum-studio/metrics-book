# App guides: a Guides section that holds the Metrics Book

Proposed 2 December 2026. Martin settled its open questions the same day
("Decided", below). Revised 9 December 2026: the app gets one Guides
section, and the Metrics Book is a section inside it (R1 to R6, below).
Where R1 to R6 and A1 to A9 disagree, R1 to R6 win.

The core ships guides on how to use the app. They sit in the Metrics Book
beside the business guides, and the reader reads them the same way. A
maintainer adds, replaces or hides app guides with the files they already
use for business guides. A reader never has to leave for our docs site to
learn a screen.

This extends `docs/specs/2026-11-30-metrics-book-guides.md` (G1 to G8). It
adds no second system next to guides.

## Revised 9 December 2026: Guides holds the Metrics Book

Wave A shipped the twelve guides on the docs site and their compiled pages.
Before waves B to D started, Martin turned the layout around:

> inside of every MetricsBook, there are certain user guides that you
> probably always want to ship with as a standard. Obviously, you can turn
> specific things off and replace them with your own guides [...] You have a
> guides section. You have this getting started. [...] You have a proper
> structure on the left side where you can navigate between the different
> pages. The MetricsBook is just a section inside of the guide.

So the app guides do not sit inside the Metrics Book as one group. The app
gets a Guides section that reads like the docs site, and the Metrics Book is
one of its sections.

### R1. One Guides section, with the docs' left column

- **The left column.** Under Resources, the "Metrics Book" entry becomes
  "Guides", at `/guides`. It shows in every project, because the core's
  guides always exist.
- **Inside Guides**, the page reads like a docs site; the app's left column
  stays the workspace's, with Guides current under Resources (round 3,
  9 December 2026). Inside the sheet stand three columns:
  - the Guides tree on the left, about 15rem, sticky at the top of the
    sheet and scrolling on its own when taller than the viewport;
  - the page in the middle at the reading measure, with "Previous" and
    "Next" cards at its foot in the tree's flat order;
  - "On this page" on the right, about 13rem and sticky, only on a guide
    with section headings. The link of the section in view is lit.

  The sheet's own width decides, not the window's: the tree shows from
  about 48rem of sheet and "On this page" from about 64rem. Below 48rem a
  "Guide contents" button above the page opens the same tree inline, and
  choosing a page closes it; "On this page" keeps its folded form. The tree
  starts with Overview (`/guides`) in the first section, then a heading per
  section that folds; the section holding the open page is always open. It
  shows on `/guides`, on `/book` and its area pages, and on every guide
  listed in it, business or app.
- **The sections, in this order**, each with a stable key. The core ships
  thirteen guides, written for the people who sign in to a setup, connect
  Claude or ChatGPT, read its pages and set alerts, never for whoever builds
  the setup with the CLI (Martin, 9 December 2026):

  | Key | Title | Core guides, in `order:` |
  |---|---|---|
  | `start` | Get started | find-your-way, your-agent, ask-your-agent |
  | `book` | Metrics Book | metrics-book |
  | `read` | Read the numbers | dashboards, metrics, notes, hidden-values |
  | `plan` | Plan ahead | goals, budgets |
  | `follow` | Keep track | saved, questions, alerts, alert-rules, actions |

  A `use/` page names its section in frontmatter, `section: <key>`, and the
  docs test refuses a page without a known one. The docs site's "Using
  Metrics Book" sidebar group gains the same sections as sub groups, so both
  read alike.
- **The Metrics Book section** lists, in G1's order: Overview (`/book`), the
  start guide, the team's areas, the other business guides, then the core's
  "Read the Metrics Book". A project with no book group has no Metrics Book
  section at all: the core guide `metrics-book` carries `feature: book` and
  is left out with it.
- **`/guides`** is the Guides overview, in the docs index's look: each
  section as a heading with its guides as rows of title and one-line
  description. The Metrics Book section starts with the start guide, marked
  "Start here", and a link to the Overview.
- **The guide header's eyebrow** names the guide's section: "Get started",
  "Read the numbers", and so on. A business guide says "Metrics Book", and
  the start guide "Start guide" (A9).
- **The top bar** below 1024 says "Guides", or "Guides / Read a dashboard"
  on a guide, with no repeated large heading.
- **Each screen's help link** is A3's icon button, "Help for this page",
  opening the guide whose `screens` match. It sits where A3 now says: in
  the account row from 1024 px, in the top bar below.
- **The Guides overview** has the first two guides of the reader's first
  section as two buttons under its title, then the sections, then "Common
  jobs": short jobs in two columns (one on a phone), each a link to the
  guide and section that covers it, with one line under it. A core guide's
  frontmatter names its jobs (`jobs:`, each a title, a line and the exact
  H2 that covers it); `GET /api/v1/shell` carries them as `guide_jobs` for
  the guides in the reader's tree only, and `get_page("guides")` lists them
  under "Common jobs".

### R2. The app guides live at `help/<slug>`

The reserved page path is `help/`, not `metrics-book/`: the address
`/pages/help/goals` says what the page is, and no longer suggests it sits in
the Metrics Book. `app_guides.py` compiles to `help/<slug>`, and
`pages.reserved_path` refuses a project page under `pages/help/`. Nothing
reads the old prefix yet, so nothing migrates. Slugs stay as A2 says.

### R3. A project changes its guides with one top-level key

The key moves off the book group, because Guides is not part of it:

```yaml
guides:
  hide: [budgets]
  pages:
    - guides/asking-for-access
    - { page: guides/our-goals, replaces: goals, reviewed: 3f0c9a1e2b4d5c6f }
    - { page: guides/month-end, section: plan }
```

- A plain entry is the project's own guide, first in "Get started", in the
  order written. `section:` places it first in another section instead.
- `replaces:`, `reviewed:` and `hide:` work as A4 says.
- The book group keeps its `pages` and holds the business guides, as G1 says.
- The check codes become `shell.guide_not_guide`, `shell.guide_unknown`,
  `shell.guide_replaced_twice`, `shell.guide_replaced_changed` (a note),
  `shell.guide_listed_twice` (a page in both the book group and
  `guides.pages`) and the new `shell.guide_section_unknown`, with the
  suggestions of A7. `shell.using_outside_book` goes: there is no `using:`.
- The template's `how-we-work-here.yml` sits in `guides.pages`. Removing the
  template removes the key with its groups, and the project falls back to
  the core's guides.

### R4. The shell carries the Guides tree

`GET /api/v1/shell` gains `guides`: the sections in R1's order, each
`{ key, title, pages: [{ path, title, subtitle, screens, reading_minutes,
core }] }`. It holds what remains after `hide:`, `replaces:`, the feature
rule and the reader's page decisions. A section with no page is left out.
The `book` section holds only its app guides; the web app puts the book
group's Overview, guides and areas before them. The book group and its
`using` list of A3 do not exist.

### R5. Agents read Guides through `get_page("guides")`

- `get_page("guides")` answers the Guides overview as Markdown: each
  section with its guides' titles, descriptions and paths, and the Metrics
  Book section pointing at `get_page("book")`. It reads the same tree as
  the shell, with the same decisions, and audits the read. It is a path,
  not a new tool or route.
- `get_page("book")` and `GET /api/v1/book` stay about the business, as G7
  says: they do not list the app guides.
- The `get_page` description line of A5 becomes: before you explain to a
  person how to do something in the app, read that screen's guide; the
  list is at `get_page("guides")`.

### R6. What stays

A1, A2's compiling and listing (under `help/`), A4's replace, hide and
`reviewed:` behaviour, A6, A7's other checks and tests, A8's widths, A9's
look and the security section stand. A7's app coverage test stays; its
order test becomes: on `/guides`, the sections come in R1's order.

## What Martin asked for

On 2 December 2026, the idea:

> what if the app ships with docs on how to use the app. Not for implementers
> but users of the app where the maintainer can also extend with their own
> guides. This way the end users don't have to go to our guide but it is easy
> to explain as our main pages for end users comes as a docs point under
> resources

Later the same day, where it goes:

> Actually I think it might fit under guides together with the metrics guide
> so they are kind of the same custom guide experience as from an end user
> perspective that is kind of the same thing

And how they look:

> the guides can adopt the look developed for the website guides as that is
> super clean

## What success means

- A reader on any screen reaches that screen's guide in one click, inside the
  app.
- From the reader's side, a guide is a guide. "How the business works" and
  "Using Metrics Book" are two groups in one Metrics Book, with the same
  reading frame, header and metric sheet.
- Every core app guide is written for a reader. None names a file, a command
  or a tool only a maintainer uses, and a check refuses one that does (A7).
- The app guides match the version the reader runs, and an upgrade refreshes
  them without a change to the project.
- An agent reads the same app guides through `get_page`.
- The business guides still fit in 15 minutes, and the app guides do not
  count against that (A6).
- Every guide in the app, business or app, reads in the docs site's look,
  and that look lives in one stylesheet both products import (A9).

## What exists

Most of the parts are built. What is missing is reader-facing material about
the app, and a place for it in the book.

- **Guides are pages.** A page with `kind: guide` is built from blocks. Its
  `prose` block is Markdown with `[[metric]]` links. `shell.yml` marks one
  group `book: true`, and that group is the Metrics Book
  (`docs/specs/2026-11-30-metrics-book-guides.md`, G1). The guides spec
  rejected guides written as Markdown files in a project: "a second format
  would split the checks".
- **The book is served as a whole.** `apps/api/src/services/book.ts` answers
  with the book group's `guides` and the `areas`. `get_page("book")` renders
  that answer as Markdown: the start guide, the areas, then the other guides
  (`apps/api/src/services/page-markdown.ts`).
- **The Metrics Book shows only when a project has a book group.**
  `useBookPlace` in `apps/web/src/book/sidebar.tsx` reports it unavailable
  otherwise.
- **Reading time is computed from blocks.** `apps/cli/src/metrics_book/reading_time.py`
  computes prose at 200 words a minute, plus a fixed time per block.
  `pages.book_too_long` refuses a book over 11 minutes (G2).
- **The docs have no reader material to ship.** `get-started/readers.md` is a
  list of links. The pages it links to, under `features/`, speak to the person
  who builds the project. "A dashboard is a Page, a YAML file in your project"
  is the first line a reader would meet. That is right for the docs site and
  wrong inside the app.
- **The api image builds the docs.** It serves them at `/docs/` and writes a
  Markdown copy of each page (`apps/api/Dockerfile`, `apps/api/src/spa/docs.ts`).

## How Secoda splits it

docs.secoda.co starts with one page per role: Admin, Editor and Viewer. The
Viewer page is for "mainly business users". A customer's own process guides
and KPI write-ups are Documents in their workspace, a feature of the product
and apart from Secoda's docs. Secoda's public docs say nothing about help
inside the app.

We take the split. Reader material is one group, and admin and implementer
material stays on the docs site. We go one step further than Secoda states:
the reader group ships in the app. In the app it sits with the customer's own
guides, because to a reader both are guides.

## Decisions

### A1. The core's app guides are written once, in the docs

- A new docs folder, `apps/docs/src/content/docs/use/`, holds one Markdown
  page per thing a reader does. The docs site shows it as the group "Using
  Metrics Book", right after "Get started". `get-started/readers.md` stays a
  docs-only role page at its URL, outside the app guides, and links to the
  group. It keeps its links to `features/`, which the app never shows.
- These pages are the single source. The docs site serves them, and the core
  compiles the same files into guide pages for the app (A2). No copy sits in
  `apps/web` or in a project to drift.
- The `features/` pages stay as they are, for the people who build a project.
  Writing them for readers too fails twice:
  - their subject is files and commands;
  - a reader would meet `mb`, YAML and AML on a screen, which the rule
    against agent notes on screens forbids.
- Each page's frontmatter adds three keys:
  - `screens:`, the app routes the guide explains, such as
    `["/goals", "/goals/*"]`, or `[]`;
  - `feature:`, set only when a project can switch the screen off. Today
    the only value is `goals`, whose state the api already knows: a plan is
    deployed (`pages.goals` in `apps/api/src/services/pages.ts`). A new
    value comes with the place its state is read from;
  - `order:`, its place in the group.
- The Markdown keeps to what a `prose` block carries:
  - H2 headings become sections;
  - links are either to another `use/` page or to an app screen, written
    `app:/goals`;
  - there is no raw HTML, no image and no `[[metric]]` link, since the core
    knows no project's metrics.

  The docs test refuses anything else (A7). On the docs site, which has no
  app, an `app:` link shows as the screen's name in plain text, through a
  small remark plugin.
- The first set is about 12 guides, in the order a new reader meets them:
  1. Find your way: the left column, the Team switcher, search, and the top
     bar on a phone.
  2. Read a dashboard: periods, comparisons and filters, opening a number,
     and download.
  3. Look up a metric: the catalog, a metric's page and its sections.
  4. Read the Metrics Book: guides, area pages and the metric sheet.
  5. Follow your goals: targets to date, and the levels.
  6. Budgets, for a budget owner: setting a month, quarter or year.
  7. Notes on a chart.
  8. Save a view, and your saved list.
  9. Ask a question, and the questions others asked.
  10. Alerts: follow a metric, and choose how alerts reach you.
  11. Ask your agent: connect Claude, Codex or Cursor in Settings, and what
      the agent can see.
  12. Why a number is hidden or masked: "Not visible to you", "hashed for
      you", a refused filter, and whom to ask.
- Each guide follows the site's voice guide: an H2 is a claim, and one short
  sentence opens each section. Each guide stays within 3 minutes (A6).

### A2. App guides reach a project with the core, never copied into it

- A slug is the page's file stem, such as `goals` for `use/goals.md`. Slugs
  are stable: once `hide:` and `replaces:` name them (A4) they are part of
  the project format. Renaming or removing one is a major version under rule
  16, with an `mb upgrade` migration that rewrites `hide:` and `replaces:`.
- `apps/cli/src/metrics_book/app_guides.py` compiles every `use/` page into
  a guide page:
  - `page:` is the title and `subtitle:` the description;
  - `kind: guide` and `audience: everyone`;
  - one section per H2, holding one `prose` block;
  - a link to another `use/` page becomes that guide's page address, and an
    `app:/goals` link becomes the internal link `/goals`. The app's Markdown
    component keeps only http, https and mailto links and drops images, so it
    receives nothing it would strip. Its URL handling and element rules stay
    as they are; A9 changes only its classes.

  The result is committed as `apps/cli/src/metrics_book/assets/app_guides/`,
  with `screens`, `feature`, `order` and a `digest` of each compiled page in
  its `index.json`, so the CLI wheel
  carries it. `apps/cli/scripts/sync_assets.py` writes it, as it writes every
  other copy the core keeps of its own files, and its check fails when the
  folder differs from its source. Writers run that script after editing a
  `use/` page. The compiler is Python so the check needs no Node.
- `mb build` adds the app guides to the project's page catalog under the
  reserved path `metrics-book/<slug>`, such as `metrics-book/goals`. From
  there on they are pages like any other:
  - the same renderer and guide header;
  - the same `get_page`;
  - the same Cerbos page decision and audit read;
  - the same reading-time computation.
- They are listed, not copied. A project holds no file for them, so bumping
  the core pin refreshes them with the next build, and `mb upgrade` has
  nothing to migrate. The core's app guides always match the core version
  the project pins (decision 6).
- **A project's own pages are never rewritten.** No upgrade, no build and no
  `mb upgrade` writes a project's business guides, its own app guides or its
  replacements of core guides. They stay byte for byte as the project wrote
  them (decision 6).
- A project page may not use the `metrics-book/` path. Today
  `apps/cli/src/metrics_book/semantic_rules/pages.py` refuses a page whose
  path is `book` or matches `BOOK_AREA_PATH`, with the code
  `PAGES_RESERVED_PATH`. That check extends to `metrics-book` and every path
  under it, with the same code.
- Why compile instead of rendering Markdown in the app: compiled pages
  reuse every part the guides spec built, including the frame, the sheet,
  `get_page`, reading time and the decisions. Writers still work in plain
  Markdown on the docs site, which the docs tests already guard. The guides
  spec's objection was to Markdown files in a project, and none are added.

### A3. One Metrics Book, two groups: the business, and using Metrics Book

The Metrics Book becomes the one place for guides. Inside it, a reader tells
the two kinds apart by grouping, not by a second section.

- **The groups.** The first is the business guides and areas, exactly as G1
  to G3 define them. The second is "Using Metrics Book": the project's own
  app guides first, then the core's app guides in `order:` (A4).
- **Overview at `/book`.** The order is G1's, with one addition at the end:
  1. the start guide;
  2. "For <team>";
  3. the other guides;
  4. the other areas;
  5. "Using Metrics Book", one list of rows, each a title with its one-line
     description.
- **The left column.** Under Metrics Book: Overview, the start guide, the
  team's areas, the other guides, then "Using Metrics Book" as one sub-link.
  - That sub-link opens `/book/using`, the group on its own.
  - The sidebar does not list twelve app guides under the business ones.
  - It is current when the reader is on any app guide.
- **The guide header.** A business guide shows its minutes, as G2 says. An
  app guide shows "Using Metrics Book" above its title, plus its minutes. That
  eyebrow is the one visible difference.
- **The Metrics Book is always there.** The core's app guides always exist,
  so the Metrics Book shows in every project. When `shell.yml` has no book
  group, `getShell` adds one, named "Metrics Book", with no business guides
  and every core app guide. Overview then holds only "Using Metrics Book".
  This changes G1, where the section showed only with a book group.
- **Each screen's help link.** A screen with an app guide shows a "Help for
  this page" icon button in its header actions. It opens the guide whose
  `screens` match the route. A replacement carries the screens of the core
  guide it replaces, so it takes that link. A project's added app guide has
  no screens. A screen with no guide shows no button. Where it sits
  (amended 9 December 2026): from 1024 px it is an icon button in the
  account row at the foot of the left column, beside the settings and theme
  buttons, shown only when a guide names the screen; below 1024 px it stays
  in the top bar. It is no longer in the page's own header row, so no page
  title moves between screens with and without a guide.
- **Hidden features.** An app guide whose `feature:` the project has off is
  left out everywhere, its replacement too. For example, the Goals guide is
  gone when no plan is deployed.
- **The shell carries the group.** `getShell` copies only a group's `name`,
  `teams` and `book` today, and it drops a group with no visible page. The
  book group gains `using`, a list of `{ path, title, screens }`. It holds
  what remains after `hide:`, `replaces:`, the feature rule and the reader's
  page decisions are applied. The empty-group filter keeps a book group that
  has app guides but no business guides. `useBookPlace` then marks "Using
  Metrics Book" current on any of those paths, as it marks the book on a
  business guide. The help link reads `screens` from the same list.

### A4. Maintainers add, replace or hide guides of either kind

Business guides are already the project's: it lists them in the book group,
and removing one removes it. App guides gain the same control through one
optional key on the book group:

```yaml
  - name: Metrics Book
    book: true
    pages:
      - guides/how-the-shop-makes-money
      - guides/reading-a-metric-name
    using:
      hide: [budgets]
      pages:
        - guides/asking-for-access
        - { page: guides/our-goals, replaces: goals }
```

- **`using.pages`** lists the project's own app guides, which are pages of
  `kind: guide` like any other.
  - A plain entry comes first in the group, before the core app guides, in
    the order written.
  - `{ page, replaces: <slug> }` takes that core guide's place, both in the
    list and in its screen's help link.
  - `reviewed: <digest>` on a replacement records the core guide's `digest`
    the maintainer last read. It is optional.
- **A replaced core guide that changes upstream.** The replacement does not
  change. `mb check` adds a note, `shell.app_guide_replaced_changed`, that
  never fails the check. It names the core guide, says that its text changed
  since the `reviewed:` digest, or that none is recorded, and gives the
  current digest to record once the maintainer has read it.
- **`using.hide`** lists core app guides the project does not show.
- **A replacement the reader may not open.** When the reader's audience
  excludes a replacement, that place stays empty and the screen shows no
  help link. The core guide does not come back: the project replaced it
  because it was wrong for them.
- **No book group.** A project with no book group gets every core app
  guide (A3). To change them it writes a book group with `pages: []` and a
  `using:` key. `pages: []` is already valid in the schema.

**Project format.** One optional key, `using`, on the book group in
`shell.schema.json`, with the optional `reviewed:` on a replacement. Every existing project passes unchanged, so under rule
16 this is a minor version with no `mb upgrade` migration. It comes with the
reserved `metrics-book/` path for pages, which refuses no project that
passes today. A project that uses `using:`
needs a core at least that new, which its pin already guarantees.

**Template.** The e-commerce template ships one example app guide,
`pages/guides/how-we-work-here.yml`, in `using.pages`. It takes about 2
minutes: who to ask for access, which dashboards each of the shop's teams
starts from, and where the Metrics Book is. It carries the template label
(rule 9). Removing the template removes all its shell groups, the book group
included (`apps/cli/src/metrics_book/templates/shell.py`), so the example
guide goes with it. The project then falls back to the core app guides on
their own (A3) and passes `mb check --all`.

### A5. Agents read the same guides

- `GET /api/v1/book` and `get_page("book")` gain the "Using Metrics Book"
  group, with hidden and replaced guides already applied. Each guide comes as
  a path the agent fetches with `get_page`, such as `metrics-book/goals`.
  The group comes last, after the other guides, so the business stays first
  in what an agent reads.
- The `get_page` tool description gains one line: before you explain to a
  person how to do something in the app, read that screen's guide in "Using
  Metrics Book".
- No new route and no new tool. App guides are pages, so the existing page
  routes serve them through the same Cerbos decision and audit read (rule 5).
  Nothing writes a guide (rule 6).
- The core app guides stay public at `/docs/use/` and in `llms.txt`, as all
  docs are today. A project's own guides are never public.

### A6. Reading time: the business stays in 15 minutes

- `pages.book_too_long` (G2) keeps measuring only the book group's `pages`,
  the business guides. App guides are not part of "understand the business
  in 15 minutes", so they do not count against its 11 minutes.
- Each app guide has its own limit of 3 minutes, computed by the same
  `reading_time.py`:
  - for a core guide, a fast-suite test reads the committed YAML in
    `assets/app_guides/` and fails on one over 3 minutes, naming it;
  - for a project guide in `using.pages`, `pages.app_guide_too_long`
    refuses one over 3 minutes, with the measured minutes and a suggestion
    to split it by screen.
- There is no total for the "Using Metrics Book" group. A reader opens the
  guide for the screen they are on, not the whole group.

### A7. Checks that can fail

**`mb check` (apps/cli):**

| Code | Refuses | Suggestion |
|---|---|---|
| `shell.using_outside_book` | `using:` on a group without `book: true` | Move it to the book group, which is named |
| `shell.app_guide_not_guide` | A `using.pages` entry that is not a `kind: guide` page, an `{ app: goals }` entry included | Set `kind: guide` on the named page |
| `shell.app_guide_unknown` | A `hide:` or `replaces:` slug the pinned core does not ship | The nearest slug, from the list of valid ones |
| `shell.app_guide_replaced_twice` | Two entries that replace one slug | Keep one |
| `shell.app_guide_replaced_changed` (a note, never a failure) | A replaced core guide whose digest differs from `reviewed:`, or a replacement with no `reviewed:` | Read the named core guide, then set `reviewed:` to the digest given |
| `shell.guide_listed_twice` | A page in both `pages` and `using.pages` | Keep it in one group |
| `pages.reserved_path` | A project page under `pages/metrics-book/` | Move it, with a free path named |
| `pages.app_guide_too_long` | A project app guide over 3 minutes | Split it by screen, with the minutes of each section |

**CLI tests (`apps/cli/tests/test_app_guides.py` and the asset sync):**

- `assets/app_guides/` is what the compiler makes of `use/`.
- Every core app guide is 3 minutes or less.
- The compiler refuses a page it cannot turn into a guide: an H1, an image,
  raw HTML, `[[...]]`, a link other than `use/` or `app:`, and wrong
  frontmatter.
- **An upgrade leaves a project's guides alone.** A test builds a project
  that holds a business guide, its own app guide and a replacement with
  `reviewed:`. It records every file's bytes under `pages/` and `shell.yml`,
  then runs `mb upgrade` to the current core and `mb build`, with a changed
  core guide among the app guides. Every one of those files must be
  byte-identical afterwards. The app guides in the built catalog must be the
  new core's, and `mb check` must give the `shell.app_guide_replaced_changed`
  note and still pass.

**Docs (`apps/docs` vitest, beside `conventions.test.ts`):**

- **Frontmatter.** Every `use/` page has `title`, `description`, `screens` and
  `order`, and its `feature` is a known value.
- **Markdown.** A `use/` page has no H1 in its body, no raw HTML, no image
  and no `[[...]]`, and links only to `use/` pages or `app:/...`. A link to
  `features/`, `guides/`, `reference/` or the site fails, naming the line.
- **Reader voice.** A `use/` page has none of these, and the test names the
  line and the word:
  - an `mb ` command;
  - a path ending in `.yml`, `.yaml`, `.sql` or `.md`;
  - the words "AML", "dbt", "Cerbos", "MCP server", "repository" or "pull
    request".

**App (`apps/web`):**

- **Coverage.** Each section in `section.ts` has an app guide whose `screens`
  match its route, or sits on an exemption list with a reason, such as
  Settings > Admin, which is for admins and documented on the docs site. A
  new screen fails the test until it gets a guide or a reason.
- **Order.** On Overview, "Using Metrics Book" comes after every business
  group.

**Api:**

- `get_page("book")` and `GET /api/v1/book` leave out a project app guide
  whose audience excludes the caller. This goes in the book's existing
  security test, which only gains cases.

### A8. The screens

Checked at 1920, 1280, 768 and 375, in light and dark. No screen carries a
file path, an `mb` command or "agents read this" text. A9 shows the guide
pages themselves.

| Width | Overview and `/book/using` | An app guide | A screen's help link |
|---|---|---|---|
| 1920, 1280 | G1's Overview, with "Using Metrics Book" as the last group: rows of title and description at the reading measure. | The guide frame from the guides spec, with the "Using Metrics Book" eyebrow and minutes. | An icon button in the account row at the foot of the left column, beside the settings and theme buttons, with the tooltip "Help for this page" (amended 9 December 2026). |
| 768 | The same, with the left column folded to the rail. | The same. | In the top bar, beside its other buttons. |
| 375 | The top bar says "Metrics Book". Each row is a card: title over description. | The top bar says "Metrics Book / Read a dashboard", with no repeated large heading. | In the top bar, with a 44 px tap target. |

### A9. Guides read in the docs' look

The docs site's reading look is already built from the shared tokens
(`apps/docs/src/styles/docs.css`, "Reading text" and "Tables"). The app's
guides have their own look today: `apps/web/src/pages/guide.css` and the
utility classes in `apps/web/src/catalog/markdown/markdown-content.tsx`. The
two differ in links, lists, tables and callouts. This decision makes the
docs' look the only one, kept in one place.

**One stylesheet, in the tokens package.**

- `packages/tokens/prose.css` holds the reading rules scoped to `.prose`.
  It is exported as `@enum-studio/tokens/prose.css`, listed in the package's
  `files`, and named in `packages/tokens/AGENTS.md` under "What is here".
- Each rule keeps the docs' `:not(:where(.not-content *))` exclusion, so it
  never styles a Starlight component inside the content, such as the Steps
  list, a link card or tabs.
- **These rules move out of `docs.css` with the same values:**
  - reading text at `--type-body`, line height 1.7, `--ink-2`;
  - H2 at `--type-heading`, weight 600, with `2 x --space-6` above, and H3
    at the body size;
  - strong text in `--ink`;
  - links in `--accent`, underlined at 40% of it;
  - lists with `--ink-3` markers;
  - inline code on `--raised`;
  - a blockquote as the grey panel at `--radius-card`, with no border;
  - a table as a card on `--shadow-sheet` with a `--raised` header, which
    scrolls inside itself on a phone.
- **These rules are new:**
  - `.callout`, the blockquote's panel, for a block that is not a quote;
  - `.panel`, a grey card at `--radius-sheet` like the docs' cards, for a
    figure the app draws.
- Every value is a token, so dark mode needs no rule of its own. `tokens.css`
  already switches on `data-theme`, which the docs' theme switch and the
  app's own theme setting each set.
- The package's rule holds: a change to the look is one pull request in
  `packages/tokens`, then a version bump in each product, never a patch in
  one app's CSS. The mock pages below use a draft of the file.

**The docs wear it.** A Starlight `MarkdownContent` override adds `prose`
to the content wrapper. `docs.css` keeps only Starlight's own parts: the
sidebar, "On this page", code frames, tabs, steps, Starlight's asides, link
cards and badges. A docs test refuses a rule in `docs.css` that styles a
reading element (`p`, `h2` to `h4`, `a`, `ul`, `ol`, `li`, `code`,
`blockquote`, `table`, `th`, `td`) inside the content, so the look cannot
fork back.

**The app wears it on guides.** `apps/web/src/styles.css` imports
`prose.css`. On a `kind: guide` page:

- **`prose`** renders inside `.prose`. `MarkdownContent` takes a
  `look: "prose" | "compact"` prop and drops its own link, list and table
  utilities for `prose`. Every other place keeps `compact`, such as a metric
  card or the sheet.
- **Section titles** become the prose H2, inside the reading column.
- **The header** takes the docs' page head:
  - an eyebrow, "Start guide" or "Using Metrics Book";
  - the title at `--type-title`, weight 600;
  - the subtitle as a lede at `--type-lede`;
  - one meta line at `--type-meta` with the minutes and, on a business
    guide, the values' period.

  The rule under today's header goes, and space takes its place.
- **`glossary` and `naming`** take the prose table.
- **`equation`, `bridge`, `drivers`, `metric_card`, `areas`, `metrics` and
  `metric_list`** stay the app's own components, because they draw values,
  changes, sheet links and "Not visible to you". Each sits on `.panel`.
  Cards inside it are `--surface`, and the result card is ringed in
  `--accent` as the chosen thing.

**The frame inside the app shell.**

- The guide is one column at `--measure`, centred in the content area.
- At 1280 and wider, "On this page" sits on the right and lists the section
  titles, as on the docs site. Below 1280 it is a folded "On this page" bar
  under the lede.
- The metric sheet opens over that column.
- The left column, the top bar, the metric sheet, value formatting and change
  colours stay the app's own.

**The screens.** A business guide (the template's start guide) and an app
guide ("Read a dashboard"), drawn as static mock pages from `tokens.css` and
the draft `prose.css`. The values are made up for the picture.

| Width | Business guide | App guide |
|---|---|---|
| 1920 | [light](../assets/specs/2026-12-02-app-guides/business-guide-1920-light.png) | [light](../assets/specs/2026-12-02-app-guides/app-guide-1920-light.png) |
| 1280 | [light](../assets/specs/2026-12-02-app-guides/business-guide-1280-light.png), [dark](../assets/specs/2026-12-02-app-guides/business-guide-1280-dark.png) | [light](../assets/specs/2026-12-02-app-guides/app-guide-1280-light.png), [dark](../assets/specs/2026-12-02-app-guides/app-guide-1280-dark.png) |
| 768 | [light](../assets/specs/2026-12-02-app-guides/business-guide-768-light.png) | [light](../assets/specs/2026-12-02-app-guides/app-guide-768-light.png) |
| 375 | [light](../assets/specs/2026-12-02-app-guides/business-guide-375-light.png), [dark](../assets/specs/2026-12-02-app-guides/business-guide-375-dark.png) | [light](../assets/specs/2026-12-02-app-guides/app-guide-375-light.png), [dark](../assets/specs/2026-12-02-app-guides/app-guide-375-dark.png) |

None of them scrolls sideways. At 375 the top bar names the guide, with no
repeated large heading, and the figures stack into one column.

**What changes in the template's start guide.** The guide spec's G8 renamed
`how-the-business-works.yml` to `how-the-shop-makes-money.yml`. It needs no
new block or key. Two things change so it reads well in this look:

- Its section titles become claims, per the voice guide:

  | Now | Becomes |
  |---|---|
  | The one sum | Every number adds up to one sum |
  | Where a euro goes | Each cost takes its share of a euro |
  | What moves sales | Orders and order value move sales |
  | The eight areas | Eight areas each answer one question |
  | Read it with care | Read recent weeks with care |
  | Where to go next | Read the metric names next |

- The three cautions become one callout: the `prose` block's list turns into
  a Markdown blockquote, so it reads as the docs' grey panel.

Its reading time does not change, because the words are the same.
`reading-a-metric-name.yml` gets the same pass on its titles.

## What changes in the guides spec

- **G1.** The Metrics Book shows in every project, and Overview ends with
  "Using Metrics Book". The left column gains that one sub-link.
- **G2.** Unchanged for the business guides. App guides get a 3-minute limit
  each and stay out of the 11 minutes.
- **G7.** `get_page("book")` lists the app guides last. The `onboarding` eval
  is unchanged: it measures whether an agent learns the business, and its
  eight questions are about the business. An app guide that crowded out a
  business answer would show there as a lower score, which makes the eval
  the guard. No new eval: how to use a screen is checked by the docs tests
  and the coverage test, not by an agent's answer.
- **G5, G6.** Unchanged. The metric sheet and the definition page keep the
  app's own look.
- **G8.** The template adds one app guide, `how-we-work-here.yml`, and its
  start guide's titles and cautions change (A9).
- **The guide frame.** `guide.css` keeps only the frame. The reading rules
  come from `prose.css` (A9).

## Security

- App guides are pages. Each is decided by Cerbos through `audience`, as
  every page is, and every read goes through the same audited service.
- The core app guides are public already, through `/docs/`. Nothing new
  becomes public, and the public-paths list does not change (rule 1).
- `get_page`'s output and its tool description change, so the change gets a
  security review (agents rule 3). No boundary moves, so
  `docs/security/threat_model.md` is unchanged.
- An app guide's Markdown goes through the `prose` block's renderer.
  A9 changes only that component's classes. Its URL handling and element
  rules stay as they are, and `markdown_security_test.tsx` still covers
  them. The compiler turns `app:` links into internal paths first, and the
  docs test refuses raw HTML and images at the source, so the component
  needs no new scheme or element.

## Waves

| Wave | Area | Work |
|---|---|---|
| T | packages/tokens, apps/docs | `prose.css` moved out of `docs.css` and exported; the `MarkdownContent` override; the test that keeps reading rules out of `docs.css`; a tokens version bump |
| A | apps/docs | The `use/` folder and its 12 guides, `readers.md` linking the group, the sidebar group, the `app:` remark plugin, the compiler in `app_guides.py` with its committed output and tests, the asset sync, and the frontmatter, Markdown and voice tests |
| B | apps/cli, templates | `mb build` adding them under `metrics-book/`; the `using` key with `reviewed:`, the seven refusals and the `shell.app_guide_replaced_changed` note; the test that an upgrade leaves a project's guide files byte-identical; the template's example guide and its start guide's titles and callout; `mb pages --help` documenting `using` |
| C | apps/api | `getShell`'s `using` list and the book group it adds when a project has none; the book answer's "Using Metrics Book" group; `get_page("book")`; the tool description line; the security test cases |
| D | apps/web | The Overview group, `/book/using`, the left column's sub-link, the guide header's eyebrow, the Metrics Book in every project, each screen's help link, the guide look (A9: `prose.css` imported, `MarkdownContent`'s `look` prop, the header, section titles and `.panel` on the figure blocks, "On this page"), and the coverage and order tests |

T and A can start at once. B needs A's compiled guides, and C needs B's
catalog entries. D's look needs T, and the rest of D builds on C's answer
shape, which this spec fixes, so D can start against a stub.
The 12 guides in A are the most work. They go through the site's copy review,
the copywriting skill and the site's voice guide, before wave A merges.

## Not in this spec

- **A separate Help section.** Martin placed the app guides in the Metrics
  Book on 2 December 2026.
- **Searching app guides from the app's Search.** Overview and the help link
  cover twelve guides. Search can index them when there are more.
- **Editing a guide on screen.** Guides change in git (rule 6).
- **A chat or support widget.** Agents already read the guides through MCP.
- **Guides for admins in the app.** Settings > Admin and the access screens
  stay documented on the docs site, for the people who run the project.
- **Translating guides.** The app has one language today.
- **The docs' look on metric and term pages.** A9 gives it to guide pages
  only. Whether a metric's definition page and a term's page read in it too
  is decided after the guides are in use (Martin, 2 December 2026).

## Decided

Martin settled these on 2 December 2026, the draft's five open questions
and one more:

1. **The project's own app guides come first** in "Using Metrics Book",
   before the core's. A replacement still keeps the core guide's place (A3,
   A4).
2. **The template ships the example app guide** `how-we-work-here.yml`,
   labelled as a template file like every other. Removing the template
   leaves a project that passes `mb check --all` (rule 9, A4).
3. **The group is named "Using Metrics Book"**, on Overview, in the left
   column and on the docs site.
4. **The 12 core guides go through the site's copy review**, the
   copywriting skill and the site's voice guide, before wave A merges.
5. **The docs' look stays on guide pages for now.** Metric and term pages
   are a later decision, after the guides are in use.
6. **The core's guides follow the core, and a project's own pages stay put.**
   In Martin's words: "if we update the docs and the version is updated then
   the content of their guides are updated to the latest version so they
   stay in sync. Any custom guides like their metrics books or other custom
   guide pages stay as they are". So:
   - the core's app guides always match the core version a project pins;
   - no upgrade, build or `mb upgrade` rewrites a project's own pages, which
     are its business guides, its own app guides and its replacements of
     core guides;
   - when a core guide the project replaced changes, the replacement stays
     as it is, and a `mb check` note that never fails names the core guide,
     so the maintainer can review it (A4);
   - a test proves an upgrade leaves those files byte-identical (A7).
