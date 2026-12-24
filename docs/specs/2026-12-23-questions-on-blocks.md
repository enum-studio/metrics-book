# Each block says what it answers, 23 December 2026

Status: agreed to build, 23 December 2026. Nothing is built yet. The work stays on
`feature/answers-in-search`, beside an assistant that answers from what this finds,
until both are ready ("Execution"). What is still open is under "Open points".

A page file already says which questions the page answers, and which decision and
action follow (`about:`). This extends that to the blocks on the page. Each block
that shows data gets the questions it answers, in the words people use, and may
have a title. Search then finds the block itself, and an agent reading the page
knows what each part is for.

## The goal

A person types "why are people sending stuff back?" and search offers the table
"Returns by reason", on Operations and returns, and opens the page at that table.
An agent with the same question finds the same table before it writes a query of
its own.

It needs no language model. An assistant in search is built beside it on the same
branch, with a spec of its own, and this has to be worth having with that one off.

## Why: what a trial showed

On 23 December 2026 we asked 30 everyday questions of the sample shop. 16
of them were already answered by one of its 62 blocks. An agent that had not seen
the questions wrote 3 to 5 question lines for each block. We then ranked the
blocks with and without those lines:

| Right block found in | First place | Top 5 | Top 20 |
|---|---|---|---|
| Words, without lines | 5 | 10 | 12 |
| Words, with lines | 6 | 12 | 15 |
| Small on-device meaning model, without lines | 2 | 5 | 10 |
| The same model, with lines | 7 | 11 | 14 |

Read it as a direction, not a measurement: 16 questions, one run, tidy sample
data, and a simple word ranking outside the product. The search on the public
demo returned a useful page or metric for about 7 of the 25 questions that had
something to show.

A second test asked how far the lines reach. Each of the 223 lines was taken out
and used as a question, with only the other lines left in. Its own block came first
for 55 of them (25%) and in the top 5 for 150 (67%). So lines help with the words
they hold, and a new way of asking still often misses. Word search with lines is
better, not solved.

One question failed every way: "is facebook worth the money?" The page says
Platform and Return on ad spend, and nothing says that Meta is Facebook. That
belongs with the definition of the platform's values, not in a block (T5).

## What exists on 96cc508d

- **Page answers.** `about:` rows in the page file, checked by
  `semantic_rules/page_about.py` and scored by `quality/build.py`. A missing
  answer is a warning. They show behind the (?) at the page title.
- **Page search.** `services/search-pages.ts` ranks the pages the caller may open
  by title and `about:` text, in Postgres, by English word stems. The page's text
  is never sent to an embedding provider (`docs/decisions/pages.md`, "A report
  says what it is for, in its own file").
- **Block text.** A block may hold a `hint:`. Only `kpi_tiles` takes a `title`: at
  most 32 characters, shown as a small heading and printed by `get_page`. The heading
  is drawn inside `kpi-tiles.tsx`, so tiles a project draws itself lose it.
  The others go by their section's title. That is enough for the 42 of 49 data
  sections in the sample shop that hold one block and says too little in the other 7:
  three blocks on Operations and returns are all called "Delivery and returns".
- **Block identity.** `services/space-blocks.ts` gives each block a key that
  survives a change of title or place, for Your space.
- **Block access.** `visibleSections` in `services/pages.ts` leaves out blocks the
  reader may not see, and trims others.

## One way: contract, frame, template

A block is a data contract, and every drawing of it is a template: ours, a tuned or
copied one, or a project's own (`2026-12-20-drawn-blocks-keep-their-block.md`). There is
no standard visual. This spec adds to the declaration and the frame, and nothing to any
template.

| Layer | What this spec puts there | What it must not do |
|---|---|---|
| **Declaration** (the page file) | `title` and `about`, the same on every kind of data block | depend on `template:`, `draw:` or `settings:` |
| **Contract** | nothing new. A question that opens a choice names one the contract has (T4) | repeat a metric's meaning or a value's other names, which stay in the definitions (T5) |
| **Frame** (drawn by the core around every block) | the heading, the questions behind the page's (?), the mark on a block opened from search | differ between our drawing and a project's |
| **Template** | nothing | draw the title or the questions, or be told the questions |
| **Search, `get_page`, the check, the score** | read the declaration and the definitions | read a drawing, or know which template is chosen |

**The test for it:** take any page, swap a block's template, and nothing in this spec
changes: same title, same questions, same place in search, same score, same saved block.

- **It holds for a block that a project draws from scratch.** `custom` takes both keys.
  Search finds it by them and by the metrics it names.
- **The contract's words keep their meaning.** In contract 2, "answers" are the named
  results of a block's calculation, such as the best price. So a block here has
  *questions*, and no key is called `answers`.
- **"Template" means a drawing, and only that.** What a project wants documented is
  called *documentation sections* (D10), and our example project is the *sample shop*.
- **It is in `/api/v1`,** so a project with its own frontend gets the titles, the
  questions and the search too.
- **Later contracts join by taking the two keys.** Work on apps adds an `app` block, a
  piece of an outside tool on a page. It names no metric, so its title and questions are
  all that search can find it by.

## Decisions

### D1. Every data block takes `title` and `about`

```yaml
- table:
    title: Returns by reason
    about:
      - question: Why are customers sending things back?
      - question: What is the most common return reason?
    rows: fct_orders_base__returns.return_reason
    columns:
      - { metric: return_rate_items, bar: true }
      - return_rate_value
```

| Key | Rule |
|---|---|
| `title` | the key `kpi_tiles` has today, with its rule: 1 to 32 characters on one line |
| `about` | 1 or more rows, at most 5 with a question |
| `question` in a row | 1 to 200 characters on one line, ending with `?` |
| any other key in a row | one of the project's documentation sections for blocks (D10); the page's rule for text |

- **`title` is not a new key.** `get_page` prints it, Your space shows it first, and a
  saved block ignores it when it is matched. The other data blocks get the same key,
  and there is no second word for a block's name.
- **The frame draws it, for every kind and every template.** `PageBlock` in
  `content.tsx` draws the heading and its (?), and the heading in `kpi-tiles.tsx` is
  deleted in the same pull request. Tiles that a project draws get their title back.
- **`about` has the page's name and shape,** so there is one thing to learn.
- **Only the question is expected.** A block with no `decision` or `action` leans on
  the page's rows. Give a block its own when it leads to a different action.
- **Five questions, not four.** A page past four does too much. A block's rows are
  different ways to ask for one thing.
- **Blocks that take them:** `kpi_tiles`, `trend`, `table`, `pivot`, `map`,
  `waterfall`, `bridge`, `drivers`, `statement`, `profit_and_loss`, `metric_card` and
  `custom`. The schema refuses both keys on the rest: they are text, lists of
  definitions, or about the person reading.

**What a block is called** where it stands without its page is `blockLabel`, unchanged:
its `title`, else the section's title, else its kind on its page.

**Leave `title` out where the section's title already names the block.** 51 of the 62
names the trial's agent wrote fit in 32 characters, so the limit stays.

### D2. What makes a good question line

This text goes in `docs/standards/naming.md` and the project's agent files:

- Write what a colleague would type, not the metric's name. Search already knows
  the metric's name, short name and "Also called".
- Write only what the block answers as it opens, or after pressing one of its
  own buttons.
- Leave out another word for a metric or a value, such as Facebook for Meta. It
  belongs in the definition, where every block gets it (T5).
- State no figure. It will be wrong next month.

### D3. The check warns, and `mb quality` counts it

| Finding | Code | Severity |
|---|---|---|
| A page has blocks that leave out a documentation section that is asked for | `pages.block_about_missing` | warning, one per page, naming each block and section; a refusal for a `required` section |
| A row has a key that is no documentation section for blocks | `pages.about_unknown_section` | refusal, naming the nearest section |
| Two blocks of the project hold the same question, ignoring case and punctuation | `pages.block_question_repeated` | warning, naming both |
| Two blocks of a page share a `title` | `pages.block_title_repeated` | warning: tiles may share one today |
| A section holds several data blocks and one has no `title`. Tile blocks that share a dashboard's row are asked for none: a title would start a row of its own. A project may turn this rule off | `pages.block_title_missing` | warning |
| A key, length or block kind the schema does not allow | the schema's own | refusal |

- **A missing question never refuses** unless the project says so, as for pages.
  Otherwise every existing project would fail on upgrade. So the file format keeps its
  version, and there is no `mb upgrade` step.
- **`mb quality --local` adds one check to each page**, the share of its blocks that
  have every documentation section asked for, and names the first gaps. It reads the
  project's own files. Local page scores will fall until a project writes them.
- **The served score counts no blocks.** `quality.json`, which the quality job stores
  and the api serves, holds no block check, so a page's score, gaps, rank, history
  and totals are as they were. A count over blocks, or a score withheld because of
  one, would tell a reader of a block they may not see.
- **Guides are exempt**, as they are for `about:`. A sub page's blocks are its
  own: they never take the parent's.
- **A repeated question is worth a look, not an error.** It often means two
  blocks show the same thing.

### D4. Who sees a block's words

A question names what a block shows, so it can reveal a metric the reader may
not know exists.

- A block's `title` and `about` reach only a reader who sees the block whole.
- Where the reader's view leaves the block out, its words are absent from the page
  answer, search, `get_page` and exports. They change no rank, count or
  `truncated`.
- Where the view trims the block, such as one column they may not read, the block
  is served without `title` and `about` and goes by its section's title. The author
  wrote the words for the whole block, and nothing can tell which line is about the
  missing column.
- A print and a preview do not get `about`, as for the page's own rows today. A
  project's script does not get it either: `scriptInputs` hands a script every input it
  does not name, so `about` must be taken out there, with a test. `title` stays readable to
  a script, since a contract only grows, and `mb help` says that the frame draws it.
- Tiles trimmed for a reader keep their `title` today. The rule above changes that, so
  the security review looks at it.

### D5. Search returns blocks

`GET /api/v1/search` and the MCP `search` tool gain the kind `block`:

```json
{
  "kind": "block",
  "id": "block:operations/performance/2.0-3f9a61c07b2e",
  "name": "Returns by reason",
  "summary": "Why are customers sending things back?",
  "page": { "path": "operations/performance", "title": "Operations and returns" }
}
```

- **The id** is the page's path, the block's place as this reader sees the page,
  and the first 12 characters of its key. Opening it goes through `findBlock`: the
  block at that place when the key still fits, else the first block with that key.
- **`page` is a new optional field** of a search answer. Only blocks carry it.
- **What is matched**, best first: the block's `title` and the section's title; the
  block's questions; the short names and "Also called" of its metrics and the
  labels of its fields; the page's title.
- **What is searched:** the visible blocks of the pages `searchPages` searches
  today, so guides and pages with `search: false` stay out. Blocks on an entity
  page such as `products/[product]` stay out too, since they need an entity first.
- **All of it comes from the declaration and the definitions.** The index never reads a
  drawing, its script or its text, so a template cannot change what is found.
- **A block without questions is still found** by its other words.
- **The query must not hide a good match.** Pages count only when they hold half of
  the asked words. Blocks are ranked without that rule and cut by `limit`, because
  in the trial the right block often shared one word with the question.
- **A weak block is not an answer.** A block hit says whether it is `strong`: it
  holds at least half of the asked words, as a page must to be found. The app
  says there is no strong match above blocks that are not. In All, beside a
  strong block it lists no weak one; the "On your pages" tab, the API and MCP
  list them all.
- **Blocks do not crowd out the rest.** At most 5 come back, and at most 2 from
  one page, unless the caller asks for blocks alone: with `kinds=block` only
  `limit` applies. The app's search names every kind, so it is capped too.
- **Limits:** the same 64-word cap as pages, and one statement ranks all blocks.
  Postgres stems their words; the api keeps each text's stems between searches, by
  the exact text, up to 16 MiB, the least recently used first out
  (`services/search-words.ts`). Only texts not held are sent, in one statement.
  The texts themselves are put together on every search, from the reader's view.

### D6. In the app

- **Search page:** a group "On your pages" above Reports, with the block's title and
  its page. Search shortcuts that ask for one type get a Blocks type. ⌘K lists at
  most three of the strong hits under the same name, above its pages.
- **Opening one** goes to `/pages/<path>#block=<place>-<key>`, scrolls to the block
  once the page is laid out. The frame marks it briefly, whatever draws it. With
  reduced motion it jumps. A key the page no longer has opens the page at the top.
  The page answer carries the keys as `block_keys`, made of the blocks its reader
  gets. The arrival follows while blocks above still answer, and ends at the
  reader's first wheel, key, touch or scroll, or after ten seconds. Focus goes to
  the block, named by its title or its section's.
- **Behind the page's (?)**, the sheet that shows the page's answers also lists
  its blocks by title with their questions. Blocks get no new icon.
- **A block's title** looks as the tiles' heading does today, from the kit's heading.
  Your space already shows it first.

### D7. For agents

- `get_page` prints a block's title as its heading, as it does for tiles, and its
  questions under it.
- The MCP `search` description says that a block is something a page already
  shows, to be read with `get_page` before writing a query.
- `pages.md` in the project's agent files gets D1 and D2, and asks an agent to
  write both keys when it adds a block. `mb check` names what is missing.
- **An agent may draft a block's questions; it still may not make up a page's
  answers.** What a block answers can be read from its metrics and fields, and a
  person reviews the lines in the pull request. A `decision` or an `action` is a
  person's to give, on a block as on a page. `pages.md` says "Never make an answer
  up" today, so it has to state this difference.
- The lines hold no restricted figure, as the page's rows today.
- No new command. The file is the interface, and `mb check` names each gap.

### D8. The sample shop shows it

Every block that takes the keys in the sample shop gets 2 to 5 questions, and
a `title` where its section holds several blocks. The agent that writes them must not
have read the test questions of "Acceptance", or the test proves nothing.

### D9. Saved blocks keep their key

`about` joins `title` and `hint` in the list of cosmetic keys in `space-blocks.ts`. Without
that, a block with no plain metric list, such as a `waterfall` or a
`profit_and_loss`, gets a new key the day someone adds a question, and it
vanishes from the space of everyone who saved it. A run of `blockKey` on both kinds
confirmed it on 96cc508d; a `table` with metric columns keeps its key.

The same function has to learn the split between a block and its drawing. `draw` is
ignored today, but the coming `settings:` changes the key of every block that has it,
and `template:` changes it for the blocks above. Tuning a drawing would then remove the
block from people's spaces. So `template` and `settings` are ignored too, except on
`custom`, where the script and its settings are what the block is.

### D10. The project decides what a block documents

Projects already shape the documentation of metrics, models, datasets, sources and
pages under `documentation:` in `conventions.yml`. Blocks become the sixth type and
work the same way. This is about words, not drawings: a project edits what must be
written about a block here, and how it looks in its template. Neither touches the other.

```yaml
documentation:
  block:
    sections:
      - { name: Decision }                      # now asked of every block
      - { name: Target, applies_to: "block:kpi_tiles" }
      - { name: Known gaps, applies_to: ["block:table", "label:finance"] }
      - { name: Data owner, required: true }    # mb check refuses a block without it
```

```yaml
- table:
    about:
      - question: Why are customers sending things back?
        decision: Which reason to remove first.
      - known_gaps: Returns without a reason are left out.
        data_owner: Operations
```

| Section | From the core | Effect |
|---|---|---|
| Question | asked | warned about and scored when missing |
| Decision, Action | allowed | shown when written, never warned about or scored |
| a project's own | none | asked where it applies; `required: true` makes it a refusal |

- **A project can ask for more, or less.** Listing Decision or Action asks for it.
  `off: [Question]` turns the core's own request off, and a project's own sections
  stand alone.
- **`applies_to` takes `block:<kind>`** beside the page's labels, so a table can owe
  something a tile does not. It is the one new tag. Today's rule that one of several
  tags is enough stays.
- **`block:<kind>` names the contract, never the drawing.** `block:table` holds for our
  table, for bars and for a project's own drawing of it. There is no tag for a template.
- **"Allowed, not asked" is new to documentation sections**, as a flag on a core one. No
  other type uses it.
- **One function reads the sections** for the check, the score, the page's (?) sheet and
  `get_page`. A section a project adds shows under its own name in all four with no
  code. As on a page, it is answered once per block.
- **Search reads a project's sections too**, below the questions in weight. D4 covers
  them like any other words of the block.
- **`mb conventions show` lists the sections** of all six types: each one,
  whether it is core or the project's, where it applies and whether it is required.
  It leaves `documentation:` out today, so an agent has to know the defaults.
- **`mb conventions apply` writes the sections for blocks into the project's agent files**,
  so an agent adding a block knows what this project wants written.
- **The file is how a project edits it**, as for the other five types. A command that
  adds a section would serve all six, so it is not part of this change.

## Not in this change

- **Meaning search over page text.** It would send question lines to the
  project's embedding provider, which `docs/decisions/pages.md` rules out today.
  See T10.
- **An assistant in the app**, or charts written from a question. That is the other track
  on this branch, and has a spec of its own.
- **Editing questions on screen.** They change in git (rule 6).
- **Suggesting lines from searches that found nothing.** The app counts those
  already (`search_miss`), and an admin's agent can read them with
  `mb usage --json`. A tool on top can come later.

## Security

The change touches what search and pages reveal, so it gets a security review and
an entry in `docs/security/threat_model.md`. It adds no route, no outbound call
and no new store. Tests named `*_security_test` must show:

1. For a block left out of the reader's view, no answer carries its name, its
   questions or a hit for them, and rank, count and `truncated` match those of a
   project without the block.
2. A trimmed block comes back without `title` and `about`, and is not found by a
   word that only its questions hold.
3. A search for a block on a page Cerbos refuses gives the same answer as a search
   for a block that does not exist.
4. A block id opens nothing the reader could not open from the page.
5. A project's script is never handed `about`, on any kind of block.

## Acceptance

1. **Search is better on fixed questions.** The trial's 30 questions, with the
   blocks that answer them, become a fixture before the sample shop's lines are
   written. Through the real search and `kinds=block`, the right block is in the
   top 5 for at least 12 of the 16 that have one. Report the result with the lines
   removed beside it.
2. **Old projects pass.** A project with neither key passes `mb check` with
   warnings only, and its page answers change in nothing.
3. **Saved blocks survive.** A saved `waterfall`, `profit_and_loss` and `table` stay
   in a person's space after a title and questions are added to each.
4. **Opening works** at 1920, 1280, 768 and 375 wide: a search hit lands on its
   block, also when it is the last on a long page.
5. **Search stays fast.** On a server in a quiet window, the search time for a
   project with 100 pages and 1,000 blocks is reported before and after. Its p95
   stays under 800 ms, the limit the main spec sets for a query.
6. **The drawing makes no difference.** For each kind that takes the keys, one test draws
   it with our drawing and with a project's script. The heading, the page answer's
   `about`, the search hit, the quality score and the block's key are the same in both.
7. **No drawing draws a title.** A test finds no use of a block's `title` in a core
   drawing.
8. **The security tests above pass** on real Postgres.

## Execution

**The feature branch.** `feature/answers-in-search` is cut from `main` and holds this
spec. Every part gets a branch of its own, cut from the feature branch and merged
back into it through a pull request. Nothing goes to `main` before everything in
"What ready means" holds. Then one pull request takes the whole branch to `main`.

**Two tracks, side by side.** The maintainer decided on 23 December 2026 to build both at
once and join them at the end. One session coordinates, reviews and merges.

| Track | Holds | Owns |
|---|---|---|
| **Finding** | this spec | the page format and its checks, quality, conventions, `page_catalog.py`, `page-catalog.ts`, `pages.ts`, `space-blocks.ts`, every `search*.ts` service, `page-markdown.ts`, the frame in `content.tsx`, the search results in the web app |
| **Assistant** | its own spec, written first | new files of its own in the api and the web app, its setting, its limits and its record of use |

- **They meet in one place: a search hit of the kind `block` (D5).** The assistant asks
  search first and offers what it finds before it makes anything. Its shape is fixed
  here, so the assistant can be built against it before search returns one.
- **A track that needs a file the other owns asks for the change.** It does not make it.
- **Finding works alone.** With the assistant off, which is the default, a project has no
  new request, no new outbound call and nothing on the screen that says it exists.

**What ready means:** the open points below are settled, both tracks are merged into the
feature branch, the acceptance lists of both specs pass on it with `main` merged in, and
the security review covers the branch as a whole.

**Keeping up with `main`.** The cost of waiting is drift, and it is uneven. In the 14
days to 23 December 2026, `main` changed these files this many times:

| File | Commits |
|---|---|
| `openapi.json` | 140 |
| `page.schema.json` | 54 |
| `page-markdown.ts` | 47 |
| `page_catalog.py`, `page-catalog.ts` | 45 each |
| `services/pages.ts` | 40 |
| `services/search.ts` | 8 |
| `services/space-blocks.ts` | 5 |
| `services/search-pages.ts` | 2 |

- Merge `main` into the feature branch at least every second day while work is going
  on, and before each part is merged. Never rebase it.
- Build search first, against a fixture catalog, since `main` rarely touches it. The
  file format comes last of the server parts, so it waits the shortest time.
- `openapi.json` and the client are generated: after a merge, generate them again
  and do not resolve them by hand.
- New logic goes in files of its own (`services/search-blocks.ts`,
  `services/block-about.ts`, `block_about.py`), with one call from the busy file.

**Overlap to agree on first.** Work on apps changes `page-catalog.ts`, `pages.ts` and
`page_catalog.py` now. The drawn-blocks work adds `template:` and `settings:` to the
same blocks, and moves the tiles onto their contract in its step 3. Whichever comes first
moves the tiles' heading into the frame, and the other finds it there. None conflicts in
meaning, but all three edit the same files.

**Checks.** The light gate runs on every pull request, whatever branch it goes to, so
each part is gated as usual. Only a push to `main` starts it a second time.

| Part | Holds | Check |
|---|---|---|
| 1. Fixture and search | D5, D7's search text, acceptance 1 against a fixture catalog | the search tests and security tests, the OpenAPI test |
| 2. The format | D1 to D3, D8 to D10, the served keys and D4, the rest of D7 | the page checks, quality tests, the page and saved security tests |
| 3. The app | the heading in the frame (D1), D6 | acceptance 6 and 7, web tests, screenshots at four widths, light and dark |

The fixture's questions are committed before anyone writes the sample shop's lines. Each
part updates the texts that explain what it changes: the standard,
`docs/decisions/pages.md`, the agent files and the app's guide to search.

To undo it after the merge, revert that merge. The keys live in files and nothing is
stored, so there is no data to move. A project that already wrote the keys must
remove them before it goes back to an older core, which refuses keys it does not
know.

## Open points

| | Point | State |
|---|---|---|
| T1 | How big the product is | decided: finding and an assistant, two tracks on one branch |
| T2, T4, T6, T7, T9 | what to ask of a block, `opens`, keeping questions true, `mb quality`, language | built as recommended, unless the maintainer says otherwise |
| T5 | other words for a value | built as recommended, on this branch and not on `main` first |
| T3 | small headings on pages | decided 23 December 2026: titles, chosen block by block |
| T8 | real questions from people | waits for the maintainer; the trial's questions are used until then |
| T10 | question lines to the embedding provider | waits for a key and a yes; words only until then |

**T1. How big is this product?** Finding what the project already shows, and an assistant
that answers from it. The assistant is off by default and has its own spec, because it
adds an outbound call, a cost and a new way to be wrong. The apps work already designs
what a connected assistant may do, and this one lives under the same rules.

**T2. What should the core ask of a block?** A project can now change it (D10), so this
is only the default. Pages ask for a question, a decision and an action. This spec asks
blocks for the question alone. The case for more: a block that supports no decision
may not belong on the page, and asking would show it. The case against: 62 blocks with
three lines each is where invented text starts. *Recommended:* ask for the question,
allow the other two, and let a project that wants all three turn them on.

**T3. Do we want more small headings on pages?** Using `title` means that naming a block
also shows a heading over it. That is honest, since the reader lands on the words they
searched for, but pages with several blocks in a section get busier. The questions
themselves stay behind the page's (?). *Recommended:* yes, judged on a picture of
Operations and returns at 1920 and 375 before the sample shop is changed.

*Decided 23 December 2026, on the pictures:* blocks have titles, and each block's
author chooses whether it has one. Leaving `title` out is the one way to choose
none. A project that wants no warning for that turns off
`pages.block_title_missing` in `conventions.yml`.

*Considered, not done:* putting a title on the line of a chart's buttons. CSS cannot
tell whether that line has room, so the page would have to measure each drawing in
the browser, again on every resize, and the title would move up a line when the data
arrives. That is too much for one saved line.

**T4. A block is often the answer only after one press.** 6 tables in the sample shop have
row buttons. In the trial, "return rate by brand" and "do new customers spend more per
order than returning ones?" are answered by such a table, but it opens on Category and
on Channel. Landing there looks like a wrong answer. *Recommended:* let a question name
one of the contract's choices, `{question: Which brands come back most?, opens: {split:
products.brand}}`. The page checks the value as it checks a reader's click and keeps it
in the address. Periods stay out: the reader picks those.

**T5. Where does "Facebook means Meta" live?** The contracts settle the place: with the
value's own name in `value_names`, once, so every block, filter and search has it. What
is open is when. *Recommended:* the first step of the finding track, since search and
filters gain from it at once.

**T6. What keeps a question true?** Someone swaps the metric in a block and the question
stays. Nothing notices, and search then sends people to a wrong answer with
confidence. *Recommended:* `mb check` compares with the merge base, as `checks/changes.py`
already can, and warns when a block's key changed and its questions did not. The
reviewer then looks at both. A key leaves out a table's rows, so the comparison needs
those too.

**T7. How does a project know its lines work?** The trial's fixture tests our sample
shop, not theirs. *Recommended:* `mb quality --questions` asks each question of the
project's own search and says where each block came, or that it is not in the top 5. It
asks only `mb dev` on this machine, so that a project's lines enter no deployed stack's
`search_miss` or search limit, with a sign-in that is served every question. It stores
nothing. In the trial all 223
lines passed, so a line that fails stands out. It proves blocks can be told apart, not
that people ask that way.

**T8. What do real people type?** All 30 questions were written by the agent that ran the
trial, who knew the data. *Recommended:* before part 2, collect real questions from a
project in use, from searches that found nothing and from asking three or four people
for the last five things they wanted to know. Put them in the fixture.

**T9. Which language?** Page search uses English word stems, and catalog search uses none.
A project that writes its questions in Danish gets poor matches. *Recommended:* say so in
the docs now, and let a project set its search language in `stack.yml` when the first
one needs it.

**T10. May question lines go to the embedding provider?** The page decision rules it out
today. They hold no figures and no rows, and metric descriptions go there already. The
second trial test weakens the case for waiting: new ways of asking are what words miss
and what meaning search is for. *Recommended:* measure both in part 1 with a real provider
on the sample project, whose text is public, and decide on the difference.
