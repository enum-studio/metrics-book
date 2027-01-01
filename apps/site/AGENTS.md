# apps/site

The landing page of metricsbook.io, in Astro without Starlight. Its build
also builds the docs for the public site and copies them to `dist/docs/`,
so `dist/` is the whole site of the day it is built. `editions/` beside it holds
what changes on each day to come on which a page goes live ("Schedule a page"
below).

`docs-versions.json` lists released docs archives by version, URL and
SHA-256. The site build verifies each archive and installs it under
`dist/docs/<version>/`; an invalid or unavailable archive fails the build.

Spec: `docs/specs/2026-10-27-website.md`. Look: `packages/tokens`. The
front page, the product pages (`/build/`, `/read/`, `/ask/`, `/govern/`)
and Pricing (`/pricing/`) share one design. Every page uses
`components/Page.astro` for its head, header and footer, and the product
pages are built from `components/product/`.
`/compare/`, `/blog/` and `/glossary/` are written, not drawn: each comparison is
one MDX file in `src/content/compare/`, each post one in `src/content/blog/`,
each term one in `src/content/glossary/`, and `src/content.config.ts` says which
parts a file has. The `[slug].astro` page of each folder under `pages/` draws
them, so every page of a kind has the same parts in the same order. "Write a
comparison, a post or a glossary term" below has the rules.
`/news/` has one YAML file a month in `src/content/news/`:
`docs/agents/site-page-types.md` says how to write it.
`/integrations/` renders `src/data/integrations.json` and the warehouses and
projects in `src/lib/stack.ts`, which the front page's `#oss` shares. A person
regenerates the JSON's dlt half by hand, with network, after every dlt
upgrade: `uv run python apps/site/scripts/integrations.py`, after moving its
verified-sources commit with the pin. It imports dlt's private
`dlt._workspace.cli._init_command`, the first thing an upgrade breaks.

## Rules here

- A product page shows the result before the file behind it: a table, a chart or
  rows of figures (`Months`, `NoteChart`, `Figures` in `components/product/`),
  with figures read from the demo and the day they were read. The file or command
  goes under it in `Behind.astro`, folded. Only a section written for whoever
  sets it up opens on code. Say what the reader gets before what is refused.
- Every product page ends with `Foundations.astro`, the same two lines, and its
  questions. Say more about access and integrations on their own pages.
- Every claim on the page traces to the spec's "Facts the copy relies on"
  table. A new claim adds its row. No invented numbers, quotes or logos.
- Every number's sources fold under its section (`SourceFold.astro`).
  The sources live in `src/lib/sources.ts`, which the README's footnotes
  share; `src/pages/test_home_sources.py` holds the page to them.
- Star counts and the date they were read live in `src/data/stars.json`.
  Refresh both with `node scripts/stars.mjs`; a visitor's browser never
  asks GitHub.
- Product screenshots are AVIF and WebP files in `public/shots/`, made by
  `scripts/encode-shots.sh` from 3x PNG captures of the demo. Each has a
  width and height, and those below the fold load lazily.
- The README's cover, cards and recording are `docs/assets/readme/cover-*`,
  `card-*` and `ask.gif`, drawn by `scripts/readme-pictures.py` from the demo
  in one run. Look at them in both themes, at 838 and 324 pixels wide, which
  is what GitHub gives a README on a computer and on a phone.
- The films in `public/films/` are drawn by `scripts/films/films.py` from
  pictures that `scripts/films/captures.py` takes of the demo.
  `docs/agents/site-films.md` says how.
- Nothing on the page says a feature works before the release that ships it.
- Colours, type sizes, radii and spaces come from the tokens, with the root's
  `data-corners="round"`. A picture may mix two tokens; a new value is a new
  token for both products. No icons in tinted squares, and an eyebrow
  only in a product page's hero (`components/product/ProductHero.astro`).
- Motion shows how the product works, never decorates, and few things move
  at once. It starts when its block comes into view.
- Every page opens light, whatever the system prefers, and turns dark only
  when the reader presses the header's switch. A page's <head> renders
  `ThemeHead.astro` and its <html> carries `data-theme="light"` (Page.astro
  does both). The pick is stored under `starlight-theme`, shared with the
  docs; `src/pages/test_theme.py` holds every page to it in a browser.
- Every interactive part shows its first state without JavaScript, works
  from the keyboard and holds still under `prefers-reduced-motion`. Tabs
  follow the WAI-ARIA pattern (`src/scripts/tabs.ts`).
- An outside project, product or company named as a label (a tile, a chip,
  a card, the stack table) shows its logo from `src/assets/logos/` through
  `components/Logo.astro`, one colour in the ink. Each file comes from an
  official source pinned in `SOURCES.md` beside it, rebuilt from its path data;
  `src/lib/logos_security_test.ts` refuses anything that runs or fetches. A
  name with no official logo keeps its first-letter tile. Prose stays text.
- `robots.txt`, `sitemap.xml` and `llms.txt` are written by
  `scripts/page-files.mjs` from the built pages. A page's title and
  description are what a search result and an assistant show, so write them
  to stand alone. The docs keep their own under `/docs/`.
- What search engines read beyond the text is in `src/lib/seo.ts`: a title
  past 60 characters loses "| Metrics Book", each page under the front one
  gets a breadcrumb under its name there (name a new product page), and the
  front page names the organisation, the site and the software. The docs' own
  head writes theirs (`apps/docs/src/components/Head.astro`). Schema says only
  what the page shows or links: no rating, review or person.
- `sitemap.xml` dates blog posts only, by `updated` or `published`. The image
  build has no git history, so no other page has a true date.
- Read posts and glossary words through `src/lib/live.ts`, never with
  `getCollection`: a page scheduled for later must show in no list, feed or card
  before its day. `src/lib/schedule.test.ts` holds that.
- `/blog/rss.xml` is the blog's feed. A post and a glossary term link the ones
  before and after them under "Keep reading".
- `nginx.conf` compresses text and sends `/x/index.html` to `/x/`.
  `src/pages/test_search.py` holds all of this.
- Every address the page links to is in `src/links.ts`; `src/links.test.ts`
  fails when a docs link has no page. A link with nothing real behind it is
  left out.

## Write a comparison, a post or a glossary term

Read `docs/agents/site-writing-style.md` first: how a title, a line, a heading
and a film's caption sound here, with before and after. Product news, customer
stories and the pages under Tools have their parts in
`docs/agents/site-page-types.md`.

1. Add the file. Its name is its address: `src/content/glossary/net-sales.mdx`
   is `/glossary/net-sales/`. A missing or misspelled part fails the build. Its
   `published` is the day it goes live: today, or a later one ("Schedule a page").
2. The title, the description and the first lines hold the answer, in the words
   a reader or their agent would search for. Many agents read only those.
3. Read every fact about another product on its own site that day, put the day
   in `read`, and link the page in the cell or cite it with
   `<Sources cites={["key"]} />` from `src/lib/sources.ts`.
4. A comparison says who should stay where they are and what a reader gives up.
5. Take our prices from the cost page's code: `<WarehouseBill />` draws the
   BigQuery table, and `src/lib/compare-figures.test.ts` holds the ones in the text.
6. Say "reports" or "data apps" of our own screens, "dashboard" only of others'.
7. Write Markdown tables. On a phone a wide one becomes a card per row. One with
   short cells stays a table, so a reader can still follow a column of figures:
   keep a small example to five short columns.
8. Name the page in `PAGES` of `test_phone.py` and `test_theme.py`. A comparison
   also needs a row in the header's Compare menu and in `src/links.ts`. A
   glossary term needs neither: `/glossary/` lists it by its `shelf`.
9. A post is one of three kinds. A guide helps a reader choose between tools: our
   pick with the facts behind it, one table, the same parts for each tool, who it
   isn't for, "choose X if", and no scripts ("Take a side" in the style page). A
   deep dive takes apart a hard problem we solved in this repository, so that a
   reader with the same problem can solve it: what was hard, what we tried and
   dropped, how it works, what we measured and what it costs. Feature news shows
   one released feature: the job it does, how it looks in use and how to turn it
   on. Make up no person or scene, and say what we don't know.
10. A glossary term answers in its first sentence. A metric names the sample
    shop's own `metric`, says what its definition says, and shows the sum with
    figures from the live demo, with their period and the day they were read.
    A made-up example says that it is one. Leave out a term when all there is to
    say is what a dictionary says.
11. Run every code sample of a post before it goes in, on the newest version of
    the tool too, and write down both versions. Say so when a newer one has
    fixed the problem. A long program that readers copy and don't have to read
    goes in `<CodeFold file="name.py">`, which shows its name and length. Code
    the text walks through stays open.
12. Every post has a drawing, a component in `components/article/drawings/`:
    steps with icons (`Flow`), bars, days, lanes or two programs talking. It shows
    one idea and reads without colour. Use one of these before you draw a new kind.
13. Draw the page's shared picture: `uv run python
    apps/cli/scripts/site_social.py` writes it to `public/og/`, from the still
    of the page's film or else from its headline. Run it again when either
    changes. Without one the page shows `og.png`.
14. Without a post `/blog/` isn't built and no menu may link it;
    `test_page_list.py` holds both.

## Schedule a page

A post or a glossary word goes live by itself at 06:00 UTC on the day in its
`published`. Nobody builds or deploys on that day. Before it, the address
answers 404 and no list, feed, sitemap or card names the page.

1. Run `pnpm --filter @metrics-book/site schedule`. It lists each day to come with
   its pages, names the next free day and marks a day with more than five posts.
   With `pnpm --silent` and `--json` an agent can read it.
2. Write the day in `published`, as in `published: 2027-03-01`. A day further ahead than `MAX_DAYS_AHEAD` in `src/lib/schedule.ts` fails
   the build.
3. Only `related` may name a page of a later day: its card waits until that page
   is live. A link in the text, in `mixed` or in a component must lead to a page
   that is live on the same day or before. The build refuses any other, and names
   the page, the link and the day.
4. Look at it before its day with
   `MB_SITE_DAY=2027-03-01 pnpm --filter @metrics-book/site dev`. The variable
   sets the site's day for the build and the schedule too.
5. Merge main in, build with `pnpm --filter @metrics-book/site build` and run the
   site's tests before you merge. GitHub's checks do not build the site, so a dead
   link would stop the deploy instead, and the page would not come. After the
   merge, check that the deploy went through.
6. To move a page, change its day and merge again. The day it is merged on
   doesn't matter: a page whose day has come goes live with that deploy, also
   before 06:00.

A scheduled page is unannounced, not secret: its file is in the public
repository, and its film and shared picture are served from the day they merge.

How it works: `scripts/editions.mjs` builds the site once more for each of those
days and keeps the files that differ in `editions/<day>/`. nginx picks the folder
by its clock from the map in `editions/editions.conf`, and takes any other file
from today's site. The Python tests read the days from `editions/editions.json`,
never from the clock, and check the site of the last scheduled day
(`src/pages/editions_support.py`), so that a page fails when it is merged and
not when its day comes. Why it is built this way: "Pages that go live on a later
day" in `docs/decisions/release.md`.

## Make a film

Read `docs/agents/site-films.md` before you make or change a film: one of the
demo's screens, or the short story that opens a post or a glossary word.

## Check

```bash
pnpm --filter @metrics-book/site build
pnpm --filter @metrics-book/site test
uv run pytest apps/site
```

The Python tests in `src/pages/` read the built `dist/`, so they run after
the build. `mb check` runs both as one check, `site_pages`, whenever a file
of apps/site, apps/docs, packages/tokens or the README changes; rerun it
alone with `mb check --only site_pages --json`. The light set's test
selection skips test files under `src/`, so `site_pages` is their only route
into `mb check`.
