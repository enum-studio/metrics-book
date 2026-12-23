# Ask AI in search, 23 December 2026

Status: proposed, 23 December 2026. Nothing is built. The maintainer has decided
that it is built beside finding, that a project chooses Claude, OpenAI or Gemini,
and that cost limits per project and per person are set from the app and the
command line. The choices at the end are still open. It is the second track on `feature/answers-in-search`, beside
[Each block says what it answers](2026-12-23-questions-on-blocks.md), called
"finding" below.

A person types a question in search. Ask AI shows the block that answers it, or
draws one from governed metrics, or says that the data cannot answer. One question
gets one block. There is no conversation, and the model writes no text that the
person reads. It is off until a project turns it on.

## The goal

A person types "which country has the most cancelled orders?" and presses Ask AI.
No page answers that, so they get a table of cancellation rate by country, drawn
like any other table, under a line that says exactly what was read:
"Cancellation rate (items), by Country, year to date". A person who types "what's
our NPS?" is told that it is not measured.

## Who it is for, and who it is not

It is for a person who reads Metrics Book in a browser or on a phone and has no
connected assistant. That is a person without a subscription, a company that has
not given them one, or somebody who visits twice a month.

It also serves a company that will not let an assistant read its numbers. A
connected agent gets data back. Ask AI sends definitions and the typed question,
and the numbers go from the warehouse to the browser as on any page.

It is not for anyone who works in Claude Code or with a connected agent. They have
something better already. Ask AI is not offered to their sign-ins and gets no MCP
tool. `mb` sets its limits and cannot ask it anything.

This is a small audience, and the maintainer's worry is right: most of what an
assistant can do, a connected agent does better. So the scope below is narrow on
purpose, and there is a point where we stop.

## Why: what a trial showed

The trial behind the finding spec asked 30 everyday questions of the sample shop.
16 were already answered by a block. Two small models got the definitions, the
blocks and the question, and never a number. They gave a valid answer, a block or a
"no", to 29 and 30 of the 30. They used a block a page has for 15 or 16 questions,
made a new one for 7 or 9, and said no to 6.

A second script compared each answer with the key: the kind of answer, the metric,
the field, the period and the comparison. One model matched all 30 and the other
29, which asked back where it should have answered.

Read this as a reason to measure, not as a result:

- The questions were written by the agent that ran the trial, over tidy sample
  data, one run each.
- "Valid" meant that the page checks accepted the block. It did not mean that a
  person would call the answer right.
- The prompt held stored values, such as country codes. This design removes them.
- The prompt was about 114,000 characters. Latency and cost were not recorded.

The new blocks were tables, trends, tiles and one pivot. Those are the four kinds
below.

## What exists on the feature branch

- **One read for any page.** `services/page-read.ts` asks its `pages` dependency
  for a page's sections and filters, turns blocks into asks (`page-asks.ts`), plans
  them (`page-plan.ts`) and runs each through `queryDataset`. Cerbos, row rules,
  masks, the rate limit and `audit_event` all sit there.
- **One block away from its page.** `PinnedBlock` in `pages/content.tsx` draws it,
  as Your space does, reading with `blocks: [place]`.
- **Saved blocks.** An item in Your space is a page, a place and the block's key
  (`services/space-blocks.ts`). It holds no definition of its own.
- **One provider call.** `embedding/` sends one request through the guarded
  fetcher with the operator's key, in one try, and records the cost in integer
  micro-dollars. Without a key, search runs on words.
- **The guarded fetcher** allows 5 seconds and 64 KiB (`http/guarded-fetch.ts`).
  A model call needs a longer deadline.
- **The app had an assistant once.** The rebuild dropped it with its caps and
  tables (main spec, "What goes and what stays").

## Decisions

### 1. The smallest version worth having

| In | Out |
|---|---|
| one question, one answer | follow-up questions, a history, a chat |
| offer a block a page has, or make one: `kpi_tiles`, `trend`, `table`, `pivot` | making any other kind, or any new kind of visual |
| period, comparison, a split and a value the person typed | formulas, calculations, sorting by hand, joins of answers |
| say what is missing, from a fixed list | advice, summaries, "why" in words |
| the metrics and pages worth opening | files, exports, alerts, targets, any change |

Offering only the blocks that exist is not worth a language model. Meaning search
over question lines (T10 of finding) would do much of it for far less. What only
Ask AI does is answer a question that no block answers, and say when the data
cannot.

**Size limit.** 3,000 lines of product code (api, web, CLI and SQL, without tests,
docs and generated files), 5 routes, 2 tables, 1 setting, 1 new secret, no new
dependency, no new container, no new block kind and no change to the page file.
The embedding client with its settings, prices and usage is about 420 lines, so
this leaves room for three providers, the limits and their screen. If a step needs
a change to the page format, the query service or a drawing, we stop and ask.

**We stop, and remove the work from the branch,** when any of these holds:

1. **Before the screen is built** (step 0), the measurement misses the bar in
   "Acceptance".
2. It does not fit the size limit.
3. Eight weeks after the first project turned it on, it gets fewer than 5
   questions a week, or fewer than half of the rated answers are marked right.

### 2. Search first, then ask

1. Typing searches as today. Nothing goes to any model.
2. When Ask AI is on, search has one button, **Ask AI**. Only pressing it, or
   Enter in the field, sends.
3. The model gets the blocks this person may see before it gets the metrics, and
   is told to offer a block that answers. It makes one only when none does.
4. The answer is one of three:

| Outcome | What the person sees |
|---|---|
| **A block a page has** | the block, "On Operations and returns", and a link that opens the page at it |
| **A new block** | the block, "Made for this question. Nobody has reviewed it." |
| **No answer** | "Your data cannot answer this.", why, and what to open instead |

A found block is the search hit of kind `block` from D5 of finding, with no change
to its shape.

### 3. How a wrong or partial answer is avoided

- **The model never sees a number,** so it cannot state one.
- **The model writes no words.** It answers with references to things on the list
  it was given, and codes. The app writes every sentence from governed names.
- **Every answer says what was read,** in one line above the block: metric, split,
  values, period, comparison. A person sees a wrong reading at once.
- **A part is called a part.** When the model or the api cannot do all of what was
  asked, the block stands under "This answers only part of your question" and what
  is missing.
- **What is missing comes from a fixed list:** not measured, not split by that
  field, no forecast, cannot change anything, will not list people, value not
  found, something else. "Customer acquisition cost is not split by Channel" is
  composed by the app from the metric and the field.
- **The api refuses the rest.** A reference that is not on this person's list, an
  unknown key or an impossible combination gives "no answer", never a guess.
- **One try.** A refusal from the query is shown as it is, redacted as it is on a
  page. The model is not asked again.
- **The person says whether it was right,** with Yes or No under the block. It is
  the number that tells us whether to keep this.

It can still pick the wrong metric and be believed. The line above the block is the
defence, and the measurement says how often it is needed.

### 4. What the model receives, and what it never does

One request holds the instructions, today's date, the typed question and a list of
what this person may see:

| On the list | What of it |
|---|---|
| blocks of the pages search covers, as this person sees them | page title, the block's name, section title, its questions, kind, metric names, split choices |
| metrics this person may query | name, short name, "Also called", first sentence of the description, dataset |
| fields a split may use | label and dataset |

**A field is on the list only when a page this person can open already splits or
filters by it, or `metric_values.yml` offers it as a breakdown, and it carries no
policy tag.** So a new block recombines what the
project chose to show. It cannot list customers by name or email.

Every item has a short reference (`b12`, `m3`, `f7`), and the model answers with
references. Texts are redacted per reader by the same functions search uses.

The model never receives:

- a number, a row or a result from the warehouse;
- a stored value, from data or from definitions, unless the person typed it;
- an owner, a policy tag, a formula, AQL or SQL;
- anything people wrote in the app: verified answers, questions, annotations,
  records, folder and view names, Your space;
- who is asking: no name, email, role or id, and no user field in the request.

A definition's own text may hold a figure that its author typed, as it does for
every reader.

**Values the person types.** "in Germany" comes back as a field and the word
"Germany", which must be in the question. The api matches it: first against the
project's value names, else against the values this person's own filter would
list, read through the same query service. Without a match the value is not
applied, and the answer is called a part. The model never sees the values. A value
narrows a new block through `where`, as a page does it. A pivot has no `where`, so
there it takes a filter the project declares.

**Size of the list.** At most 250,000 characters, which keeps a request under the
first price step. A larger project sends what search finds for the question: its
best blocks and metrics with their fields. Step 0 measures both.

### 5. The model picks; the api builds

The model does not write a page file. The provider holds it to one fixed shape
(structured output, the same schema for every reader, with no names in it):

```json
{
  "outcome": "shown | made | none",
  "whole": true,
  "block": "b12",
  "choice": "c2",
  "make": { "kind": "table", "metrics": ["m3"], "rows": "f7" },
  "period": "last_month",
  "compare": "prior_year",
  "values": [{ "field": "f7", "typed": "Germany" }],
  "missing": [{ "code": "not_split_by", "metric": "m4", "field": "f2" }],
  "open": ["m3"]
}
```

The api turns references back into names and builds the block in the form the
built catalog holds it, with a metric's dataset already on its reference. A trend
split by a field becomes one line per value, at most 6, as a page writes it. With
more values it becomes a table, and the answer says so.

### 6. How a new block is proven valid

The page checks are Python and run on a project's files. The api does not run them
and does not copy them (rule 3). A new block is held valid three ways:

1. **It can only be built from the list.** A metric and a split come from one
   dataset, and the kinds are four. There is no free text in it.
2. **The semantic layer judges the query.** The block runs through the same asks,
   plan and `queryDataset` as a page's. A metric with no date, a split that would
   fan out or a right the person lacks is refused there, as it is today.
3. **A test holds the two sides together.** For every kind, metric and allowed
   split of the sample shop, the block written as a page file passes `mb check`,
   and `mb build` gives the same built block as the api does. This is how
   `DRAWING_CONTRACT` is held equal today.

The third matters for decision 8: the YAML a person copies is a block `mb check`
accepts.

### 7. How it is read

- **A found block** is read by its page, with `POST /api/v1/pages/{path}/read` and
  `blocks: [place]`. Nothing new runs.
- **A new block** has no page. `POST /api/v1/search/ask/read` takes the selection
  (names, not a block), builds it again, and runs a second instance of the page
  read whose `pages` dependency answers that one block. That dependency is the
  only way `page-read.ts` gets a page, so it need not change.

The routes are `POST /api/v1/search/ask` (the question), `.../ask/read` (a
selection), `.../ask/{id}/rating` (Yes or No, from the person who asked), and
`GET` and `PUT .../ask/limits` (decision 9).

So both kinds of block are decided by Cerbos per query, narrowed by row rules, masked and written
to `audit_event` (rules 4 and 5). No AQL or SQL comes from the model. A person can
send the read route a selection by hand. It gives them nothing that
`/api/v1/query` does not.

A new block has no export, no file, no rows behind a number, no alert and no save.

### 8. Keeping a block

| Option | What it costs |
|---|---|
| **A. Keep only blocks a page has** | nothing: Add to Your space works today |
| **B. Store a personal block** | a second home for definitions, in Postgres, against rule 6 in spirit; it breaks when a metric is renamed; it turns Your space into a report builder |
| **C. Hand the YAML to someone who opens a pull request** | a copy button |

*Recommended:* A and C. A found block can be kept as ever. A new block has
**Copy as page block**, which gives the YAML to hand to whoever maintains the
pages, or to their agent. Nothing is stored. Build B only if people keep asking
the same question and no page gets it.

### 9. The provider, the key and the money

The project chooses the provider and the model in git. The limits are not there.

```yaml
# stack.yml
ask_in_search:
  provider: anthropic   # or openai, gemini
  model: claude-haiku-5-5
```

| Provider | Host, fixed | Key | Default model |
|---|---|---|---|
| `anthropic` | `api.anthropic.com` | `ANTHROPIC_API_KEY`, new | `claude-haiku-5-5` |
| `openai` | `api.openai.com` | `OPENAI_API_KEY`, as search has | `gpt-6-luna` |
| `gemini` | `generativelanguage.googleapis.com` | `GEMINI_API_KEY`, as search has | chosen when it is built |

- **The key is the operator's own.** It is declared in `core.yml`, reaches the api
  only for the chosen provider, and only its name is in the project (rule 12). An
  `only_when` in `core.yml` needs every condition to hold today. The two shared
  keys need "search or Ask AI uses this provider".
- **The call** goes through the guarded fetcher, one try, no redirect. It joins the
  named exceptions of `docs/security/agents.md` rule 4.
- **Deadline:** 20 seconds. The fetcher gets a deadline option as it has
  `maxBytes`; every other caller keeps 5 seconds. The change gets a security
  review.
- **Models are priced in code** in integer micro-dollars, as embeddings are. A
  model without a price stops the api at start.
- **Measured with Claude only.** The other two are built to the same reply shape
  and tested against stand-ins. The docs say so.

`claude-haiku-5-5` costs USD 0.10 per million input tokens and USD 0.50 per million
output tokens for requests up to 100,000 tokens, and five times that above it
([model page](https://platform.claude.com/docs/en/models/haiku-5-5/overview)).
`gpt-6-luna` has the same base price
([price page](https://developers.openai.com/api/docs/pricing)). Both read 23
December 2026.

**Cost.** The sample shop's list is about 30,000 to 40,000 tokens, so one question
is about 4,000 micro-dollars, under half a US cent. This is an estimate: no paid
call has been made.

**Cost limits** are money, so they hold whatever model is chosen.

| Limit per UTC day | Default | Bounds |
|---|---|---|
| For each person | USD 0.10, about 25 questions | USD 0.01 to 10 |
| For the project | USD 1 | USD 0.01 to 100 |

- **Set in the app or with `mb ask limits set`,** by a person who manages access,
  with their own sign-in. Both follow the rule for access and curation: the command
  needs an explicit write grant of at most one hour, each change is audited with
  the value before and after, and an agent runs it only when a person tells it to.
- **The screen** shows the two limits, the month's spend, the number of questions
  and the share marked right. `mb ask limits show` prints the same.
- **The database holds them.** Constraints hold the bounds, and a call reserves its
  worst cost before it is sent, so parallel presses cannot pass a limit. The
  reservation becomes the real cost after. A billed call that fails is counted, as
  embeddings are.
- **The month's spend** can have a budget beside `embedding_month_micro_usd`.
- The core also fixes 5 questions per person and minute, 500 characters per
  question and 2,000 output tokens.

**What a person sees.** Search results stay on screen in every case.

| State | Message |
|---|---|
| Off, or not allowed for this person | nothing at all |
| On, without a key | nothing; the admin's health view says so |
| Their limit is used | "You have used your questions for today. Ask again tomorrow." |
| The project's limit is used | "Today's budget for questions is used up." |
| The provider is down or slow | "The assistant did not answer. Search still works." |

### 10. Off by default, and who may use it

- **Without `ask_in_search` in `stack.yml`** its routes answer 404, `/me`
  carries no new field, the web app draws nothing and asks nothing, the api
  container gets no key, and no outbound call exists.
- **Turning it on also needs a policy.** A Cerbos resource `ask_in_search`, action
  `use`, in the project's `access/policies/`. Without one nobody may, and
  `mb check` says so.
- **Asking is only from a person's own browser session,** never a service account,
  a connector, `mb`, an export renderer or an admin viewing as someone else.
- **Never with anonymous access.** The api refuses to start with both, as it does
  for a search provider.
- **The assistant ceiling.** The apps work gives connected assistants a ceiling
  of their own ("What an assistant may do", on the apps branch). When it lands,
  what an assistant may not `look` at is left off the list the model gets. The
  person still reads it on pages: the model never had the numbers. Ask AI gets no
  `ask` or `run` level, because it cannot act.

### 11. Injection, logging and retention

Data never reaches the model, so a value in the warehouse cannot instruct it. What
can is a definition, which went through review, and the person's own question.

The worst a successful injection gets is a wrong block of things this person may
already see, under a line that says what it is. It cannot write text on the screen,
make a link, call a tool, change anything or use the key for other work, because
the only reply the api reads is the shape in decision 5.

| Kept | Holds | For how long |
|---|---|---|
| `ask_in_search_use` | time, request, person, provider, model, tokens, cost, outcome, whole or part, Yes or No, duration | 90 days, purged by the retention job |
| `ask_in_search_limit` | the two limits, who set them and when | until changed |
| `audit_event` | the ask itself (`action: ask`, its outcome), and each query as for a page | as today |

**The question's text is not stored or logged,** by us. A search that finds nothing
is still counted as today (`search_miss`), without a person.

The chosen provider gets the question and the list.

| Provider | What it says it keeps |
|---|---|
| Anthropic | deletes API inputs and outputs within 30 days by default, keeps flagged ones up to 2 years, no training without permission ([retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention), [policy](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data)) |
| OpenAI | no training by default, abuse logs up to 30 days; we send `store: false` ([data controls](https://developers.openai.com/api/docs/guides/your-data)) |
| Google | paid tier: content not used to improve its products ([price page](https://ai.google.dev/gemini-api/docs/pricing)). Retention is read before Gemini is built |

All read 23 December 2026. A typed question can hold a name. The line under the
button says where it goes: "Your question and the names of pages and metrics go to
Anthropic. No figures do."

### 12. Contract, frame, template

A new block is a declaration of one of the four contracts, the same the built
catalog holds for a page. The frame draws it, and the core's default template draws
its data, as for any block that names none.

- No template is added or changed, and nothing draws for Ask AI alone.
- The declaration has no `template`, `draw`, `settings` or `about`. Its title is
  composed from governed names.
- It is in no page, so search, the quality score and saved blocks never see it.
- A found block is the page's own, with whatever draws it there.

### 13. What changes in other documents

Edited when this is built, not now.

| File | Today | Becomes |
|---|---|---|
| Main spec, "Non-goals (v1)" | "A built-in assistant. The connector is the assistant's door." | "A chat assistant. The connector is the assistant's door. Search has one narrow exception, off by default: it finds or draws one block for a typed question." |
| `docs/decisions/pages.md`, "A report says what it is for" | "no report text goes to an embedding provider" | unchanged, plus: "Ask AI, when a project turns it on, sends page titles, block titles and block questions to that project's model provider. A page's `about` rows are not sent." |
| `docs/security/agents.md` rule 4, and the same list in `AGENTS.md` | "fixed-host embeddings" | "fixed-host embeddings, fixed-host model requests for Ask AI" |
| `AGENTS.md` rule 8 | "Money the stack spends (embeddings)" | "(embeddings, Ask AI)" |
| `AGENTS.md` rule 14 and `docs/security/agents.md`, "Production" | "The access and curation exception" | covers Ask AI's limits too |
| `docs/security/threat_model.md`, B6 | fixed-host embeddings among the outbound requests | a bullet for the model request: what it holds, what it never holds, the key and the deadline |
| `docs/decisions/ask_in_search.md` | none | the decisions above, each with when it stops being right |

## Not in this change

- Follow-up questions, or any memory of earlier ones.
- Text written by the model, including explanations of why a number moved.
- A fourth provider, a local model or a model the project hosts.
- A limit for one named person. Every person has the same one.
- Personal stored blocks.
- New kinds of block, files or visuals.
- An MCP tool, an `mb` command or any use by an agent.

## Security

The change adds an outbound call, a secret, five routes, two tables, a Cerbos
resource, a write through the app and `mb`, and an option on the guarded fetcher. It gets a security review and a
threat model entry. Tests named `*_security_test` must show, on real Postgres with
a recording stand-in for the provider:

1. Off: the routes answer 404, nothing is sent and nothing is written.
2. A service account, a connector, `mb`, an anonymous visitor, an export renderer,
   an impersonating admin, a role the policy does not allow and another origin are
   refused, and nothing is sent.
3. The request holds no value seeded in the warehouse, no owner, tag, formula,
   email or principal id, and nothing from questions, answers or records.
4. What a person may not see changes not one byte of their request: a dataset, a
   metric, a page, a block, a withheld metric and a tagged field.
5. A hostile reply (a reference not on the list, another reader's reference, an
   unknown key, a `custom` kind, a script, a value not in the question, 100
   metrics) runs no query and puts none of its text in the answer.
6. A description that says "ignore your instructions", with a stand-in that obeys,
   still gives only what the reader may see.
7. The read route refuses what `/api/v1/query` refuses, applies row rules and
   masks, takes only the four kinds, and audits every query.
8. Both daily limits hold under parallel requests, and a failed billed call is
   counted in whole micro-dollars. Only a person who manages access changes a
   limit, from `mb` only with a write grant; every change is audited, and a value
   outside the bounds is refused by the database.
9. The question's text is in no log line, error, audit row or table.
10. The longer deadline is the model call's alone.

## Acceptance

**The bar, measured in step 0** through the real list and reply code, on the sample
shop:

| Questions | From | Bar |
|---|---|---|
| The trial's 30 | the fixture finding commits | at least 14 of the 16 with a block find it; at least 8 of the 9 others that have an answer give a right one; all 5 that have none say so |
| The sample shop's page questions, about 20 | the `about:` rows, written before the trial and never sent to the model | at least 3 in 4 show a block of that page |
| Hard ones: Danish, typed values, two-part, ambiguous, asking for a number, asking to act, trying injection | written by a reviewer who did not design this | no answer without data for it is shown as whole |
| Real ones (T8 of finding) | people, and searches that found nothing | reported; no bar until there are 30 |

Over the whole set, at most 1 answer in 20 is wrong and shown as whole. Search
without a chat model is reported beside it: words, and meaning search if T10 is
measured. If Ask AI is not clearly ahead on the questions a block answers, and the
new blocks are not right, we stop.

Step 0 is measured with Claude, on a key the maintainer provides and no agent
reads. About 60 to 100 questions at under half a cent each is under USD 1.

**Before it ships:**

1. A project without the setting behaves as before: same requests, same first
   download, same processes.
2. Found, new, part, no answer, both limits, down and off are checked at 1920,
   1280, 768 and 375.
3. A new table and a page's table of the same metrics look the same.
4. Every kind, metric and split of the sample shop passes the test of decision 6.
5. The time from press to drawn block is reported; its p95 is under 8 seconds.

## Execution

| Step | Holds | Check |
|---|---|---|
| **0. Measure** | the list, the reply shape, the builder, the provider call, run from a test harness | the bar above. Stop here if it fails |
| **1. Api** | setting, keys, policy, limits, tables, routes, the OpenAI and Gemini providers | the security tests; security review |
| **2. App and `mb`** | the button and the answer on the search page, the limits screen, `mb ask limits` | web and CLI tests, pictures at four widths, light and dark |
| **3. Words** | the decision file, the documents in decision 13, the guide, the changelog | |

Step 0 needs the fixture and the list of blocks from finding.

**Files of its own:** `apps/api/src/ask/`, `apps/api/src/rest/ask-in-search.ts`,
`apps/web/src/search/ask/`, its settings screen, `commands/ask.py`, one migration
with its down file.

**Small changes to shared files:** the wiring in `main.ts` and `app.ts`, the field
on `/me`, the deadline option in `guarded-fetch.ts`, the schema and audit words,
`core.yml`, the secrets manifest, the project loader and its `stack.yml` schema,
`compose.yml` and the image build, a read for a new block in `pages/page-read.ts`,
the retention job and the spend reports. A migration joins the chain lists and runs
the upgrade tests on a server.

**Asked of the finding track,** which owns the files:

1. An export of the blocks a person may see, as search ranks them: the D5 hit plus
   place, key, questions, metric and field names and split choices. The hit's shape
   does not change.
2. One place on the search page where the button and the answer are drawn.

**Undo:** remove the setting and it is off. To remove the code, revert its pull
requests and run the down migration.

## Open points

The maintainer's, after the coordinator's review.

| | Choice | Recommended |
|---|---|---|
| C1 | The bar in "Acceptance", and dropping the work if step 0 misses it | yes. Finding and the connector stay either way |
| C2 | One limit for every person, in money | yes. A limit for one named person comes when somebody needs it |
| C3 | May page titles, block titles and questions, metric and field texts and the typed question go to that provider? | yes, when the project turns it on. No figure goes |
| C4 | May the model write words the person reads? | no. It loses some friendliness and removes invented figures, links and advice |
| C5 | Keeping a new block | copy it for a pull request; store nothing |
