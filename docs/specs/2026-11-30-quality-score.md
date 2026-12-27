# Quality score

Proposed 30 November 2026, for Martin's review. The design reference is
version 19 of the prototype artifact: a Quality tab on every metric, dataset,
dbt model and source page, and a Quality page in Settings.

## What it is for

Martin asked for it on 30 November 2026:

- every resource gets a score from 0 to 100;
- it is mostly a way for an AI agent maintaining the project to find the
  biggest gaps first;
- people see it as a tab on each resource, and as a graph over time that
  keeps maintainers motivated;
- metrics, dbt models and datasets are documented by different criteria;
- the documentation criteria follow the documentation templates the project
  defines.

Secoda's data quality score was the inspiration: 100 points across four
dimensions, a Quality tab on the table page, and Good, Moderate and Poor
bands. We keep the shape and choose our own points. We also score every
resource type, not only tables, and rank what to fix by its effect on the
whole project.

## Decisions

### Q1. Four dimensions, weighted per resource type

| Type | Documentation | Ownership | Tests | Freshness |
|---|---|---|---|---|
| Metric | 55 | 15 | 15 | 15 |
| Dataset | 50 | 10 | 20 | 20 |
| dbt model | 45 | 10 | 35 | 10 |
| Source (raw table) | 35 | 10 | 20 | 35 |
| Page | 100 | 0 | 0 | 0 |

A page, which the app calls a report, is scored on what it says it is for and
nothing else: its numbers are scored as metrics already. A guide is not scored,
and a sub page is scored only when it has its own `about:`.

Bands: Good is 80 or more, Fair is 50 to 79, Poor is below 50.

A check scores all or nothing unless marked "share", where it earns its
points in proportion, such as the share of columns described.

### Q2. Documentation follows the project's templates

- `conventions.yml` gains an optional `documentation:` key: one template per
  resource type (`metric`, `dataset`, `model`, `source`, `page`). Each template lists
  sections, and each section may carry:
  - `required: true`;
  - `applies_to:`, a tag such as `unit:money`;
  - `share: columns` or `share: dimensions`.
  It is a typed key like the rest of the file (`docs/decisions/conventions.md`):
  no expressions, and no plugins.
- Omitted, each type uses the core standard:

  | Type | Sections |
  |---|---|
  | Metric | `docs/standards/naming.md`: Definition, Question and Formula (required); Decision, Watch out, Use instead, When it moves, Also called, Read it by. Left out and Short name are allowed and not asked for |
  | dbt model | `docs/standards/sql.md`: a description that says the grain first (required); Purpose and How it is worked out, for a mart or an intermediate model; Leaves out and Known limits, for a mart; columns described (share); the primary key named |
  | Source | `docs/standards/pipelines.md`: description (required); columns described (share); loader and schedule named |
  | Dataset | description (required); dimensions described (share); who it is for |
  | Page | `docs/standards/naming.md`: Question, Decision, Action. Each row of the page's `about:` answers all three; a section the project adds is answered once per page |

- A project may add a section, such as "Accounting treatment" for every
  `unit:money` metric. It may also turn a core section off. Turning off a
  required section is refused, because `mb check` already requires it.
- The documentation points are split evenly, in whole points, across the
  sections that apply. So changing a template re-weights the score by itself.
- The tab names each project-added section ("added by this project"), and
  says which file the template came from.

### Q3. The other checks

| Type | Ownership | Tests | Freshness |
|---|---|---|---|
| Metric | Business owner assigned in the app (10); owning team tag (5) | Tests pass on the models it reads (15, share) | Inputs within their freshness target (15) |
| Dataset | Owning team declared (10) | Tests pass on its models (20, share) | Inputs within their freshness target (20) |
| dbt model | Owning team declared (10) | Primary key tested, one column unique and not null or several unique together (15); a mart's foreign keys have a relationship test, there or in a model the column comes from (5, share); tests passing (15, share) | Built in the last run (10) |
| Source | Owning team declared (10) | Key tested unique and not null (10); tests passing (10, share) | Freshness target declared (10); loaded within its target (25) |

"Within its freshness target" uses the same 36-hour rule as page freshness
(`apps/api/src/services/page-freshness.ts`), or the source's own declared
target where it has one. By the 36-hour rule a source that was asked and had no new
rows counts from when it was asked; a declared target counts from the last load. A source that says it is frozen (`frozen:` in its
`pipeline.yml`) is within it once its load is on record.

Every check says who fixes it:

- **In git:** an agent or a person, through a pull request.
- **In the app:** a person; only the business owner is set this way.
- **Measured:** fix the data or the pipeline, and the score follows.

### Q4. Rolling up, and what to fix first

- A type's score is the weighted mean of its resources. A metric weighs 3 if
  it is critical or a north star, 2 if high or a guardrail, and 1 otherwise.
  A model or source weighs 1 plus the number of critical metrics it feeds. A
  dataset weighs 2.
- The project score gives each type a fixed share: metrics 40%, dbt models
  25%, datasets 20%, sources 15% and pages 15%, divided by the shares of the
  types the project has. A project with three sources and a hundred
  metrics then cannot be steered by its sources.
- A gap's priority is what fixing it adds to the project score: its missing
  points, times its resource's weight within the type, times the type's
  share of all five types' shares. "Fix first" groups gaps by resource and sorts by that total. That is
  how an agent should choose its next pull request.

### Q5. Where it is computed

Documentation is git state; tests, freshness and owners are measured. Each
part is computed once:

- **At compile (apps/cli).** The project build writes `quality.json` beside
  the page catalog. For every resource it holds the template that applied,
  and each in-git check with its points and whether it is earned. It reads
  the same parsed descriptions and dbt manifest `mb check` reads, so there is
  no second parser.
- **After each run (stack/runner).** A job, `jobs/quality_score.py`, runs after
  every chain run and every catalog publish. It combines `quality.json` with:
  - the test results and load times the runner already records;
  - the owners in the app database.

  It writes two tables:
  - `quality_score`: the current score, dimensions and checks per resource;
  - `quality_score_day`: one row per resource per day, with the score and
    the documentation score, kept for 400 days.

  An owner set in the app shows at the next run.
- **Served by the API (apps/api).** `GET /api/v1/quality` returns the
  project, type and area scores, their weekly history and the grouped gaps.
  `GET /api/v1/quality/{type}/{name}` returns one resource's score, history,
  checks and gaps. Rows for resources the reader may not see are left out;
  the project and type scores are totals and name no resource.
- Drizzle in apps/api owns both tables and their migration (AGENTS.md: the
  API owns every migration). The runner writes through the role the
  migration grants it.

### Q6. Agents get the same list

- `mb quality --json` reads `GET /api/v1/quality` with the person's or the
  agent's read sign-in. It returns every gap, ranked by what it adds to the
  project. Each gap carries:
  - the resource and the check;
  - who fixes it;
  - the file to edit;
  - a suggestion in the refusal format (code, field, measured value, rule,
    suggestion).
  - `--fixable` keeps the in-git gaps only.
  - `--type metric|model|source|dataset` and `--area <area>` narrow the list.
- `mb quality --local --json` scores the documentation and in-git checks
  from the working tree, with no sign-in. That lets an agent see its own
  pull request move the score before merge. Measured checks show as "not
  measured locally".
- The project's `AGENTS.md` managed block tells an agent maintaining the
  project to start from `mb quality --fixable --json`.
- No MCP tool for it. MCP serves the business; quality is maintenance work
  done through `mb`.

### Q7. What people see

- **A Quality tab** on metric, dataset, dbt model and source pages, after
  the existing tabs. It holds:
  - the score in a ring, with its band, its change since 13 weeks ago, its
    rank among its type, and what fixing everything missing adds to the
    project;
  - the four dimensions as bars with points;
  - the score and the documentation score over the last 13 weeks, weekly,
    with merged pull requests that moved it marked on the line;
  - "Missing", most points first, each with who fixes it;
  - every check grouped by dimension, each required section marked
    "Required", and each project-added section marked as the project's.
- **A Quality page** in Settings, at `/settings/quality`, in the Workspace
  group before Usage (Martin, 30 November 2026). Every signed-in person who
  may read the catalog sees it; it names only resources they may see. It
  holds:
  - the project score, and a score for each type with its count of Poor
    resources;
  - the history chart, which switches between "Project" (the project and
    documentation lines) and "By type" (one line per type), with merged
    pull requests marked;
  - "Fix first", grouped by resource and filterable by who fixes it;
  - metrics by area, lowest first.
- The URL holds the tab (`?tab=quality`), the chart switch and the filter.
- Colours come only from palette roles. The lines are told apart by width
  and dash as well as by colour, and each is named in a legend with its
  latest value.

### Q8. Not in this version

- A score on reports or pages.
- Alerts or automations on a score, such as "notify the owner when Poor".
- Usage (views, queries) in the score. It measures demand, not quality.
  It can weight the priority later if gaps on unused resources crowd out
  those on used ones.

## Security

- Scores reveal documentation and test state, never data values. Per-resource
  rows follow catalog visibility through the existing service layer.
- `quality_score` and `quality_score_day` are written only by the runner's
  role and read only by the API's. Neither the web nor MCP writes them.
- `mb quality` uses a read sign-in. Nothing in this spec changes access or
  writes a definition (rule 6).

## Waves

| Wave | Area | Work |
|---|---|---|
| A | apps/cli | `documentation:` in `conventions.yml` with its schema, defaults and refusals; `quality.json` at compile; `mb quality --local`; the `mb quality` command over the API |
| B | apps/api | The two tables and their migration; `GET /api/v1/quality` and the per-resource route, with authorization tests |
| C | stack/runner | `jobs/quality_score.py` after chain runs and catalog publishes; the 400-day retention |
| D | apps/web | The Quality tab on four page types; the Quality page under Resources; the history chart |

B and C share the table shapes, which B defines first. D builds against B's
response shapes. A runs alongside B.
