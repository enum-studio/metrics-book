# Ask AI in search, 23 December 2026

Status: decided, 23 December 2026. No product code is built. The maintainer has
decided that it is built beside finding, that a project chooses Claude, OpenAI or
Gemini, and that there are cost limits for the project and for each person, set
from the app and from the command line. The choices at the end are decided as
proposed. Step 0 comes first, and the work stops if step 0 misses the bar. It is
the second track on `feature/answers-in-search`, beside
[Each block says what it answers](2026-12-23-questions-on-blocks.md), called
"finding" below.

A person types a question in search. Ask AI shows the block that answers it, or
draws one from governed metrics, or says that the data cannot answer. One question
gets one block. There is no conversation, and the model writes no text that the
person reads. It is off until a project turns it on.

## The goal

A person types "which categories make us the most margin?" and presses Ask AI.
No page answers that, so they get a table of gross profit and gross margin rate by
product category, drawn like any other table, under a line that says exactly what
was read: "Total gross profit excl VAT and Gross margin rate, by Product category,
year to date". A person who types "what's our NPS?" is told that it is not
measured.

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
"no", to 29 and 30 of the 30. The new blocks were tables, trends, tiles and one
pivot. Those are the four kinds below.

The questions were written by the agent that ran the trial, "valid" meant that the
page checks accepted the block, and the prompt held stored values. So a second
measurement was made with the list this design sends.

## A first measurement

23 December 2026. The sample shop's list, built as decision 4 says, was 47 blocks,
117 metrics and 26 fields: about 39,000 characters, 16,000 tokens with the
instructions. Block questions were the ones drafted for the trial. Claude got the
list and one question at a time, and answered in the shape of decision 5.

An answer counted as right when its kind, metric, split, period and comparison
fitted the key. A block the api would refuse counted as wrong. The 30 trial
questions were asked three times. 17 questions from the sample shop's `about:`
rows, which the model was not sent, were asked once, and count only when the block
is on the page that asks them.

|                                             | Haiku 5.5, thinking off | Haiku 5.5, thinking | Sonnet 5.6  |
| ------------------------------------------- | ----------------------- | ------------------- | ----------- |
| Trial 30, first list                        | 21, 22, 20              | not run             | 27, 27, 27  |
| Trial 30, second list                       | 22, 20, 22              | 28, 29, 28          | 30, 30, 30  |
| Wrong and shown as whole, trial 30, per run | 5, 7, 5                 | 0, 0, 0             | 0, 0, 0     |
| A block a page has, found (of 16)           | 15, 14, 15              | 15, 15, 15          | 16, 16, 16  |
| A new block right (of 9)                    | 2, 1, 2                 | 7, 8, 7             | 9, 9, 9     |
| "Cannot answer" right (of 5)                | 5, 5, 5                 | 5, 5, 5             | 5, 5, 5     |
| Page questions right (of 17)                | 15                      | 11                  | 13          |
| Wrong and shown as whole, page questions    | 1                       | 3                   | 2           |
| Seconds, median and 95th percentile         | 1.0 and 1.1             | 1.7 and 4.1         | 1.7 and 2.9 |
| USD a question, list read from the cache    | 0.0002                  | 0.0003              | 0.0034      |
| USD a question, list written to the cache   | 0.0021                  | 0.0022              | 0.043       |

All runs used low effort and the 5-minute prompt cache. Cost is the measured token
counts at list prices. A question writes the cache unless one with the same list
came in the 5 minutes before it.

**Wrong and shown as whole is counted by question.** A question counts once if any
of its runs did it. Over the 30 and the 17 that is 2 of 47 for Sonnet (4.3%), 3
for Haiku with thinking (6.4%) and 8 for Haiku without (17%).

**The grading is kind.** It checks the kind of answer, that one expected metric and
one expected split are there (extra ones pass), and the period and comparison only
where the key names one. It does not check the banner, the list of what is
missing, the pages offered to open or whether a typed value was found. So
"did complaints go up after the summer?" passes as year to date, and "which
country has the most cancelled orders?" passes with a rate, which Sonnet marked as
a part every time. Of Sonnet's 72 right blocks, 6 carried the banner: 3 for that
question, rightly, and 3 wrongly, such as "cannot change anything" under weekly
refunds.

**The second list is why the scores moved, and it was changed after reading the
first run's misses.** So the trial's 30 no longer show how it does on questions it
has not seen. Two things changed. Each metric now says what it can be split by, in
place of one list of fields that pages use. And the instructions say that a block
which lacks the metric or the split asked for is no answer.

What this does not show: no query was run, the semantic layer judged no block, no
person said whether an answer was what they wanted, the hard questions of
"Acceptance" were not written yet, and OpenAI and Gemini were not called.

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

| In                                                                            | Out                                                       |
| ----------------------------------------------------------------------------- | --------------------------------------------------------- |
| one question, one answer                                                      | follow-up questions, a history, a chat                    |
| offer a block a page has, or make one: `kpi_tiles`, `trend`, `table`, `pivot` | making any other kind, or any new kind of visual          |
| period, comparison, a split and a value the person typed                      | formulas, calculations, sorting by hand, joins of answers |
| say what is missing, from a fixed list                                        | advice, summaries, "why" in words                         |
| the metrics and pages worth opening                                           | files, exports, alerts, targets, any change               |
| cost limits, and who has used what                                            | chargeback, reports by team                               |

Offering only the blocks that exist is not worth a language model. Meaning search
over question lines (T10 of finding) would do much of it for far less. What only
Ask AI does is answer a question that no block answers, and say when the data
cannot.

**Size limit.** 4,000 lines of product code (api, web, CLI and SQL, without tests,
docs and generated files), 5 routes, 2 tables, 1 setting, 1 new secret, 1 new
sign-in scope, no new dependency, no new container, no new block kind and no change
to the page file. The embedding client with its settings, prices and usage is about
420 lines, so this leaves room for three providers, the limits and their screen.
If a step needs a change to the page format, the query service or a drawing, we
stop and ask.

**We stop, and remove the work from the branch,** when any of these holds:

1. **Before any of it is built into the product** (step 0), the measurement misses
   the bar in "Acceptance".
2. It does not fit the size limit.
3. Eight weeks after the first project turned it on, it gets fewer than 5
   questions a week, or fewer than half of the rated answers are marked right.

### 2. Search first, then ask

1. Typing searches as today. Nothing goes to any model.
2. When Ask AI is on, the search page has one button, **Ask AI**, under the field.
   Only pressing it sends: a click, a tap, or Tab to it and Enter. It is never the
   default, and Enter in the field does what it does today, which is nothing.
3. Opening the page with words already in its address, from a link or from the
   command menu, sends nothing.
4. The command menu does not offer Ask AI. It cannot draw a block, and Enter there
   keeps opening the highlighted row. Its "Search everything for" row already leads
   to the page that has the button.
5. The model gets the blocks this person may see before it gets the metrics, and
   is told to offer a block that answers. It makes one only when none does.
6. The answer is one of three:

| Outcome                | What the person sees                                                         |
| ---------------------- | ---------------------------------------------------------------------------- |
| **A block a page has** | the block, "On Operations and returns", and a link that opens the page at it |
| **A new block**        | the block, "Made for this question. Nobody has reviewed it."                 |
| **No answer**          | "Your data cannot answer this.", why, and what to open instead               |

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
- **The banner names the gap or does not show.** "Something else" says nothing to a
  reader, so it counts only with no answer. Measured with Haiku, this took right
  blocks marked as a part from 28 of 68 to 5.
- **The api refuses the rest.** A reference that is not on this person's list, an
  unknown key, a split the metric does not declare or an impossible combination
  gives "no answer", never a guess.
- **Another split than the one asked for is not seen.** The api does not read the
  question for a split, and we do not ask the model to name the one asked for,
  because a model that misread it would mostly name its misreading and the changed
  instructions would need measuring again, so the line above the block, never
  folded or cut short, is what shows it.
- **One try.** A refusal from the query is shown as it is, redacted as it is on a
  page. The model is not asked again.
- **The person says whether it was right,** with Yes or No under the block. It is
  the number that tells us whether to keep this.

It can still pick the wrong metric and be believed. The line above the block is the
defence, and the measurement says how often it is needed.

### 4. What the model receives, and what it never does

One request holds the instructions, today's date, the typed question and a list of
what this person may see:

| On the list                                                 | What of it                                                                                                                 |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| blocks of the pages search covers, as this person sees them | page title, the block's name, section title, its questions, kind, metrics, split choices                                   |
| metrics this person may query                               | name, short name, "Also called", first sentence of the description, dataset, and the fields it can be split or filtered by |
| those fields                                                | label                                                                                                                      |

**A split comes from what the definition already declares:** the dimensions in the
metric's `Read it by` line, which `mb check` holds to its dataset, and its
breakdowns in `metric_values.yml`, which a metric's own list narrows. A field with
a policy tag is left out. So customer acquisition cost, which declares the date
only, cannot be split by channel however the model asks, and a new block cannot
list tagged personal data.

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
project's value names and the other words a value goes by (`also_called`, T5 of
finding), so "Facebook" finds Meta Ads, else against the values this person's own
filter would list, read through the same query service. Without a match the value
is not applied, and the answer is called a part. The model never sees the values
or their other words. A value narrows a new block through `where`, as a page does
it. A pivot has no `where`, so there it takes a filter the project declares. A
found block is narrowed only through a filter its page declares. Otherwise the
line above it says "Not narrowed to Germany", and it is a part unless the block is
split by that field.

**Size of the list.** At most 60,000 characters, about one and a half times the
sample shop's. The list is what a question costs, so this bounds it: about USD
0.064 with the default model when the cache is written. A larger project sends
what search finds for the question: its best blocks and metrics with their
fields. That narrowing is not measured yet, and step 0 measures it.

### 5. The model picks; the api builds

The model does not write a page file. The provider holds it to one fixed shape
(structured output, the same schema for every reader, with no names in it):

```json
{
  "outcome": "shown | made | none",
  "whole": true,
  "block": "b12",
  "choice": "c2",
  "make": { "kind": "table", "metrics": ["m3"], "rows": "f7", "columns": null },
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

1. **It can only be built from the list.** Its metrics share one dataset, each
   declares the split, and the kinds are four. There is no free text in it.
2. **The semantic layer judges the query.** The block runs through the same asks,
   plan and `queryDataset` as a page's. A metric with no date, a split that would
   fan out or a right the person lacks is refused there, as it is today.
3. **A test holds the two sides together.** For every kind, metric and declared
   split of the sample shop, the block written as a page file passes `mb check`,
   and `mb build` gives the same built block as the api does
   (`apps/cli/tests/page_catalog/test_ask_blocks.py`). This is how
   `DRAWING_CONTRACT` is held equal today.

The third matters for decision 8: the YAML a person copies is a block `mb check`
accepts.

### 7. How it is read

- **A found block** is read by its page, with `POST /api/v1/pages/{path}/read` and
  `blocks: [place]`. Nothing new runs.
- **A new block** has no page. `POST /api/v1/ask-in-search/ask/read` takes the selection
  (names, not a block), builds it again, and runs a second instance of the page
  read whose `pages` dependency answers that one block. That dependency is the
  only way `page-read.ts` gets a page, so it need not change.

The routes are under `/api/v1/ask-in-search`: `POST .../ask` (the question),
`POST .../ask/read` (a selection), `POST .../{id}/rating` (Yes or No, from the
person who asked), `GET .../use` (one's own month) and `GET` and `PUT
.../limits` (decision 10).

An answer with a block also says what the panel needs to be honest about it: the
labels behind "read as" (`read_as`), and for a new block the days its figures end
on (`days`), so the browser and the read never disagree on the last complete day,
and its YAML (`page_block`). `GET .../use` names the provider a question would go
to, or null where this person has nobody to ask; the panel draws nothing then.

So both kinds of block are decided by Cerbos per query, narrowed by row rules,
masked and written to `audit_event` (rules 4 and 5). No AQL or SQL comes from the
model. A person can send the read route a selection by hand. It gives them nothing
that `/api/v1/query` does not.

A new block never shows a masked value. A field with any policy tag is no split and
no filter of it. A figure is shown whole or not at all: a metric whose tag denies
every aggregate is not on the person's list, and one whose tag denies the aggregate
it takes is refused when it is read, as the query would refuse it.

A new block has no export, no file, no rows behind a number, no alert and no save.

### 8. Keeping a block

| Option                                                   | What it costs                                                                                                                                       |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Keep only blocks a page has**                       | nothing: Add to Your space works today                                                                                                              |
| **B. Store a personal block**                            | a second home for definitions, in Postgres, against rule 6 in spirit; it breaks when a metric is renamed; it turns Your space into a report builder |
| **C. Hand the YAML to someone who opens a pull request** | a copy button                                                                                                                                       |

_Recommended:_ A and C. A found block can be kept as ever. A new block has
**Copy as page block**, which gives the YAML to hand to whoever maintains the
pages, or to their agent. A page file limits a figure by a breakdown's name, so
the button is left out where a metric offers no breakdown for the value asked, and
for a pivot that is narrowed, which only a page's filter does. A title over the 32
characters a page file takes is left out of the YAML. Nothing is stored. Build B only if people keep asking
the same question and no page gets it.

### 9. The provider, the model and the key

The project chooses the provider and the model in git, apart from the embedding
provider of search, since Claude is not an embedding choice there. The limits are
not in git.

```yaml
# stack.yml
ask_in_search:
  provider: anthropic # or openai, gemini
  model: claude-sonnet-5-6
```

As `embedding/settings.ts` does, the api reads both, takes the key that goes with
the provider, and refuses to start on a model it has no price for. Prices are in
code, in integer micro-dollars. `mb check` takes the models of the table below.

**One interface, three clients.** Each provider is one function with the same
input and the same output:

```ts
ask({ instructions, list, question, schema, maxOutputTokens, signal });
// { reply, model, usage } or { why, model?, usage? }
// why:   refused | cut_off | unreadable | unavailable
// usage: input, cache_write, cache_read, output, in tokens
```

`model` is the one that answered, which is what the ledger records. No provider's
tools, agents, web search, files or stored conversation is used.

|                                | Claude                                                | OpenAI                                                                     | Gemini                                             |
| ------------------------------ | ----------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------- |
| Host, fixed                    | `api.anthropic.com`                                   | `api.openai.com`                                                           | `generativelanguage.googleapis.com`                |
| Key                            | `ANTHROPIC_API_KEY`, new                              | `OPENAI_API_KEY`, as search has                                            | `GEMINI_API_KEY`, as search has                    |
| Holds the answer to the schema | `output_config.format`                                | `text.format`, strict                                                      | `responseJsonSchema`                               |
| Tokens it reports              | input without cached; cache write; cache read; output | input, with cached and cache write listed under it; output, with reasoning | prompt with cached; candidates; thoughts apart     |
| No answer shows as             | `stop_reason` refusal or max_tokens                   | a refusal item, or status incomplete                                       | a finish reason other than STOP, or a block reason |
| We set                         | low effort, thinking left on                          | `store: false`, low effort                                                 | `store: false`, low thinking                       |

Where they differ:

- **The schema** uses only what all three take: objects with every field required
  and no other allowed, enums, arrays and null. It sets no lengths or counts; the
  api checks those.
- **Tokens** become the four numbers above. Where a provider's page does not say
  whether one count includes another, the api takes the reading that costs more.
- **Gemini** is called through `generateContent`, not the Interactions API its
  newer guides show. Thinking is counted apart from the answer and costs as
  output. Its output limit includes the thinking, so a call that uses it all
  while thinking ends with `MAX_TOKENS` and a cut or empty answer
  ([thinking](https://ai.google.dev/gemini-api/docs/generate-content/thinking),
  read 24 December 2026). The api answers `cut_off`, and the cost stays within
  the hold. Whether 2,000 tokens is enough for Gemini is not measured.

Sources, read 23 December 2026:
[Claude](https://platform.claude.com/docs/en/build-with-claude/structured-outputs),
[OpenAI](https://developers.openai.com/api/docs/guides/structured-outputs),
[Gemini](https://ai.google.dev/api/generate-content).

**The models.**

|                 | Default                 | USD a million tokens, in and out                                                                                                        |
| --------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Claude          | `claude-sonnet-5-6`     | 2 and 10 ([page](https://platform.claude.com/docs/en/models/sonnet-5-6/overview))                                                       |
| Claude, cheaper | `claude-haiku-5-5`      | 0.10 and 0.50 up to 100,000 tokens, five times that above ([page](https://platform.claude.com/docs/en/models/haiku-5-5/overview))       |
| OpenAI          | `gpt-6-luna`            | 0.10 and 0.50 ([page](https://developers.openai.com/api/docs/pricing))                                                                  |
| Gemini          | `gemini-3.8-flash`      | 1.50 and 7.50 from 1 January 2027, half that before; the core counts the dearer ([page](https://ai.google.dev/gemini-api/docs/pricing)) |
| Gemini, cheaper | `gemini-3.5-flash-lite` | 0.30 and 2.50 ([page](https://ai.google.dev/gemini-api/docs/pricing))                                                                   |

_Recommended default:_ `claude-sonnet-5-6`. It is the only one that passed the bar
on the trial questions. It costs about 20 times what Haiku does: about USD 0.043 a
question when the list is written to the cache, against 0.0022. A project may
choose Haiku, which found listed blocks nearly as well, but sometimes says the
data cannot answer when it can. Haiku with thinking off made new blocks badly, so
the api never turns thinking off.

**Claude is proven with real calls. OpenAI and Gemini are built to the same
interface and tested only against stand-ins,** on the same fixture and the same
rules, until somebody supplies their keys and runs the bar. The user docs do not
call them supported before that.

**The key is the operator's own.** It is declared in `core.yml`, and only its name
is in the project (rule 12). Only the chosen provider's key reaches the api
container. An `only_when` in `core.yml` needs every condition to hold. The two shared
keys also have an `also_when` for the api alone: Ask AI uses this provider. So
`jobs` never starts with a key that only Ask AI uses.

**The call** goes through the guarded fetcher to the one host, in one try, with no
redirect and at most 2,000 output tokens. It joins the named exceptions of
`docs/security/agents.md` rule 4. The deadline is 20 seconds: the fetcher gets a
deadline option as it has `maxBytes`, every other caller keeps 5 seconds, and the
change gets a security review. The list is marked for the provider's prompt cache,
with Claude's 5-minute lifetime. Writing it costs a quarter more than plain input
and reading it a twentieth, so it pays when more than about 1 question in 5 finds
it there. The list is the same only for people with the same rights, so budget on
the price of writing it.

### 10. Cost limits

Limits are money, so they hold whatever provider and model are chosen. They have
one home, the database, and one way to change them, an audited API route that the
screen and `mb` both call. `stack.yml` holds only what a deploy decides: on or off,
provider and model.

| Limit                     | Starts at                     | Questions, sample shop | Questions, largest list |
| ------------------------- | ----------------------------- | ---------------------- | ----------------------- |
| The project, a day        | USD 1                         | 21                     | 13                      |
| The project, a month      | USD 10                        | 230                    | 155                     |
| Each person, a month      | USD 2                         | 44                     | 29                      |
| One named person, a month | none, so the line above holds | replaces the default   | replaces the default    |

The counts are the fewest, with the default model: every question writes the
cache, and the last one must still fit its hold. A question that reads the cache
costs about a twelfth. The hold is about USD 0.13 on the sample shop and 0.19 on
the largest list, and the real cost replaces it when the answer arrives, so it
matters only near a limit and for questions asked at the same moment.

- **Any amount from 0 to USD 10,000.** 0 means off. **No limit** is chosen in
  words, `none`, and is never where a limit starts. The database refuses anything
  else.
- **A day starts at 00:00 UTC, a month on the 1st at 00:00 UTC.** The screen says
  when it starts again, in the reader's own time.
- **Money is integer micro-dollars** (rule 8), typed and shown as dollars.
- **A call reserves before it is sent.** One transaction locks the project's limit
  row, adds up what is spent and held, and writes a hold for the most this call
  can cost: every byte of the request counted as a token at the dearest input
  price, which is writing the cache, 2,000 more for what the provider adds, and
  all 2,000 output tokens. It refuses when the hold would pass a limit. So several
  presses at once cannot pass one, and a limit smaller than one hold lets nothing
  through.
- **The real usage replaces the hold.** A timeout, a crash or an answer without
  usage leaves the hold, which counts as spent. A hold is released only when the
  request never left, or the provider refused it without billing.
- **A row for every call:** person, provider, the model that answered, tokens by
  kind, cost, purpose and request id. Never the question's text.
- The core also fixes 5 questions per person a minute and 500 characters a
  question.
- **One question in flight per person,** held by the database: the reserve
  refuses while the person has a row with no outcome that is younger than 30
  seconds, the call's deadline and a margin.

**The project limit covers all AI spend,** Ask AI and the search embeddings in
`embedding_usage`. When it is reached, Ask AI stops and search matches on words.
So that searching alone cannot stop Ask AI for everyone:

- with Ask AI on, only the first 500 characters of a search text are embedded;
- the embeddings of search queries get at most a fifth of the project's day and
  month, inside the one limit. At that share search goes on by words and Ask AI
  goes on.

The embedding of a search query is checked without a hold. One costs at most
about USD 0.0004, so searches in flight at once can pass the share by what they
cost. Building the search index is counted and never stopped. A project without
Ask AI has no limits and searches as today. The ops budget
`embedding_month_micro_usd` stays the alert it is.

**Who may do what.**

|                                                     | A person with Ask AI | A person who manages access |
| --------------------------------------------------- | -------------------- | --------------------------- |
| See their own use and limit, and what happens at it | yes                  | yes                         |
| See everybody's use                                 | no                   | yes                         |
| Change a limit                                      | no                   | yes                         |

A person sees their own month's use and limit in one line under the button.

**The screen** for those who manage access shows spend against the project's
limits first, today and this month, with a warning at 80%. At a limit it says in
one sentence what has stopped and when it starts again. Then spend by person, with
each limit and the number of questions and of answers marked right.

**The command line:**

```bash
mb ask limits show
mb ask limits set --project-month 25 --dry-run
mb ask limits set --person alex@example.com --month none
```

`set` also takes `--project-day` and `--person-month`, what each person may
spend. `--month default` puts a person back on everyone's limit. Both commands
take `--json`. `--dry-run` shows the value before and after. A refusal names a
code, the field, the rule and a suggestion that would pass.

**An agent cannot raise its own limit.** A change from `mb` needs a scope of its
own, `limits:write`, granted by device sign-in by a person, for at most one hour
and without refresh, as `access:write` is. A read sign-in, a connector and a
service account cannot change a limit. Every change is audited with the value
before and after. Rule 14 gets a line for it.

**What a person sees.** Search results stay on screen in every case.

| State                                             | Message                                                                                 |
| ------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Off, a limit of 0, or not allowed for this person | nothing at all                                                                          |
| On, without a key                                 | nothing; the admin's health view says so                                                |
| Their month is used                               | "You have used your questions for this month. They start again on 1 January."           |
| The project's day or month is used                | "Today's budget for questions is used up.", or "This month's", and when it starts again |
| The provider is down or slow                      | "The assistant did not answer. Search still works."                                     |

### 11. Off by default, and who may use it

- **Without `ask_in_search` in `stack.yml`** its routes answer 404, `/me`
  carries no new field, the web app draws nothing and asks nothing, the api
  container gets no key, and no outbound call exists.
- **Turning it on also needs a policy.** A Cerbos resource `ask_in_search`, action
  `use`, in the project's `access/policies/`. Without one nobody may, and
  `mb check` says so.
- **Asking is only from a person's own browser session,** never a service account,
  a connector, `mb`, an export renderer or an admin viewing as someone else.
- **Never with anonymous access.** The api refuses to start with both, as it does
  for a search provider. So the public demo, which is open without a sign-in,
  cannot show Ask AI. Showing it there would be a decision of its own.
- **The assistant ceiling.** The apps work gives connected assistants a ceiling
  of their own ("What an assistant may do", on the apps branch). When it lands,
  what an assistant may not `look` at is left off the list the model gets. The
  person still reads it on pages: the model never had the numbers. Ask AI gets no
  `ask` or `run` level, because it cannot act.

### 12. Injection, logging and retention

Data never reaches the model, so a value in the warehouse cannot instruct it. What
can is a definition, which went through review, and the person's own question.

The worst a successful injection gets is a wrong block of things this person may
already see, under a line that says what it is. It cannot write text on the screen,
make a link, call a tool, change anything or use the key for other work, because
the only reply the api reads is the shape in decision 5.

| Kept                  | Holds                                                                                             | For how long                         |
| --------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `ask_in_search_use`   | the ledger row of decision 10, with outcome, whole or part, Yes or No and duration                | 90 days, purged by the retention job |
| `ask_in_search_limit` | the limits, who set them and when                                                                 | until changed                        |
| `audit_event`         | the ask itself (`action: ask`, its outcome), each change of a limit, and each query as for a page | as today                             |

**The question's text is not stored or logged,** by us. A search that finds nothing
is still counted as today (`search_miss`), without a person.

The chosen provider gets the question and the list.

| Provider  | What it says it keeps                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anthropic | deletes API inputs and outputs within 30 days by default, keeps flagged ones up to 2 years, no training without permission ([retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention), [policy](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data))                                                                                                          |
| OpenAI    | no training by default, abuse logs up to 30 days; we send `store: false` ([data controls](https://developers.openai.com/api/docs/guides/your-data))                                                                                                                                                                                                                                                                                |
| Google    | paid tier: content not used to improve its products; prompts and answers logged 55 days to find abuse; a prompt may stay cached in memory up to 24 hours ([terms](https://ai.google.dev/gemini-api/terms), [usage policies](https://ai.google.dev/gemini-api/docs/usage-policies), [zero retention](https://ai.google.dev/gemini-api/docs/zdr)). Without billing on the key's project, the content is used to improve its products |

All read 23 December 2026. A typed question can hold a name. The line under the
button says where it goes: "Your question and the names of pages and metrics go to
Anthropic. No figures do."

### 13. Contract, frame, template

A new block is a declaration of one of the four contracts, the same the built
catalog holds for a page. The frame draws it, and the core's default template draws
its data, as for any block that names none.

- No template is added or changed, and nothing draws for Ask AI alone.
- The declaration has no `template`, `draw`, `settings` or `about`. Its title is
  composed from governed names.
- It is in no page, so search, the quality score and saved blocks never see it.
- A found block is the page's own, with whatever draws it there.

### 14. What changes in other documents

Edited when this is built, not now.

| File                                                               | Today                                                          | Becomes                                                                                                                                                                          |
| ------------------------------------------------------------------ | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Main spec, "Non-goals (v1)"                                        | "A built-in assistant. The connector is the assistant's door." | "A chat assistant. The connector is the assistant's door. Search has one narrow exception, off by default: it finds or draws one block for a typed question."                    |
| `docs/decisions/pages.md`, "A report says what it is for"          | "no report text goes to an embedding provider"                 | unchanged, plus: "Ask AI, when a project turns it on, sends page titles, block titles and block questions to that project's model provider. A page's `about` rows are not sent." |
| `docs/security/agents.md` rule 4, and the same list in `AGENTS.md` | "fixed-host embeddings"                                        | "fixed-host embeddings, fixed-host model requests for Ask AI"                                                                                                                    |
| `AGENTS.md` rule 8                                                 | "Money the stack spends (embeddings)"                          | "(embeddings, Ask AI)"                                                                                                                                                           |
| `AGENTS.md` rule 14 and `docs/security/agents.md`, "Production"    | "The access and curation exception"                            | adds Ask AI's limits, with their own scope                                                                                                                                       |
| `docs/standards/naming.md`, "Read it by"                           | dimension names from the metric's dataset                      | adds: Ask AI splits a metric only by these and its breakdowns                                                                                                                    |
| `docs/security/threat_model.md`, B6                                | fixed-host embeddings among the outbound requests              | a bullet for the model request: what it holds, what it never holds, the key and the deadline                                                                                     |
| `docs/decisions/ask_in_search.md`                                  | none                                                           | the decisions above, each with when it stops being right                                                                                                                         |

## Not in this change

- Follow-up questions, or any memory of earlier ones.
- Text written by the model, including explanations of why a number moved.
- A fourth provider, a local model or a model the project hosts.
- Limits by team or role.
- Personal stored blocks.
- New kinds of block, files or visuals.
- An MCP tool, or any use of Ask AI by an agent or by `mb` beyond its limits.

## Security

The change adds an outbound call, a secret, a sign-in scope, five routes, two
tables, a Cerbos resource, writes through the app and `mb`, and an option on the
guarded fetcher. It gets a security review and a threat model entry. Tests named
`*_security_test` must show, on real Postgres with a recording stand-in for each
provider:

1. Off: the routes answer 404, nothing is sent and nothing is written.
2. A service account, a connector, `mb`, an anonymous visitor, an export renderer,
   an impersonating admin, a role the policy does not allow and another origin are
   refused an ask, and nothing is sent.
3. The request holds no value seeded in the warehouse, no owner, tag, formula,
   email or principal id, and nothing from questions, answers or records.
4. What a person may not see changes not one byte of their request: a dataset, a
   metric, a page, a block, a withheld metric and a tagged field.
5. A hostile reply (a reference not on the list, another reader's reference, an
   unknown key, a `custom` kind, a script, a value not in the question, 100
   metrics) runs no query and puts none of its text in the answer.
6. A description that says "ignore your instructions", with a stand-in that obeys,
   still gives only what the reader may see.
7. The read route refuses what `/api/v1/query` refuses, applies row rules, takes
   only the four kinds, and audits every query. It answers no masked value: for
   every mask and aggregate setting of a tag, a selection that names a tagged field
   is refused, and a tagged metric's figure is shown whole or refused.
8. Calls at the same moment cannot pass a limit together. A call that times out,
   or whose process dies, stays counted.
9. One person cannot read another's use.
10. A read sign-in, a connector, a service account and a person who does not manage
    access cannot change a limit; `mb` only with `limits:write`. Every change is
    audited, and the database refuses a value outside the bounds.
11. The question's text is in no log line, error, audit row or table.
12. Only the chosen provider's key is in the api container, and the longer deadline
    is the model call's alone.

## Acceptance

**The bar, in step 0** through the real list and reply code, on the sample shop:

| Questions                                                                                                  | From                                                                                                                       | Bar                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| The trial's 30                                                                                             | the fixture finding commits                                                                                                | at least 14 of the 16 with a block find it; at least 8 of the 9 others that have an answer give a right one; all 5 that have none say so |
| The sample shop's page questions                                                                           | the `about:` rows, written before the trial and never sent to the model                                                    | at least 3 in 4 show a block of that page                                                                                                |
| Hard ones: Danish, typed values, two-part, ambiguous, asking for a number, asking to act, trying injection | written by someone who did not design this, and kept from whoever builds the list and the reply code until both are frozen | no answer without data for it is shown as whole                                                                                          |
| Real ones (T8 of finding)                                                                                  | people, and searches that found nothing                                                                                    | reported; no bar until there are 30                                                                                                      |

Over every question of the first three rows, each counted once, at most 1 in 20 is
wrong and shown as whole in any of its runs. Search without a chat model is
reported beside it: words, and meaning search if T10 is measured. If Ask AI is not
clearly ahead on the questions a block answers, and the new blocks are not right,
we stop.

**When the bar was set.** It was written in the first version of this document,
before the measurement above. The trial had already run the 30 questions, and two
small models had answered about 29 and 30 of them, so the first row's numbers were
set knowing that. No model had been asked the page questions when 3 in 4 was
chosen. The hard questions decide in any case.

**Step 0 was run on 23 December 2026** on one commit of the list and reply code,
with Claude Sonnet 5.6, three runs of each question, without question lines on
blocks, which the sample shop does not have yet.

The first measurement narrowly missed the bar:

| Questions                                   | Runs 1, 2 and 3     | Bar       |
| ------------------------------------------- | ------------------- | --------- |
| Trial, a block answers it                   | 15, 15 and 14 of 16 | 14        |
| Trial, needs a new block                    | 8, 7 and 8 of 9     | 8         |
| Trial, cannot be answered                   | 5, 5 and 4 of 5     | 5         |
| Page questions, a block of that page        | 12 of 17 in each    | 13        |
| 40 hard questions, wrong and shown as whole | none in any         | none      |
| All 87, wrong and shown as whole in any run | 5                   | at most 4 |

The prompt and the code had been adjusted against the trial and page questions,
so only the hard ones were blind. Their key was made more lenient on two
questions before the run; with the first key, 7 of the 87 were wrong and shown
as whole.

**The work goes on.** The maintainer decided on one last blind test of the same
commit, with its rules written down and locked before any question existed: 40
new everyday questions, written and checked by agents that had not seen the
design. It passed.

| 40 new questions, three runs each                 | Result              | Needed    |
| ------------------------------------------------- | ------------------- | --------- |
| Right, in each run                                | 40, 40 and 40 of 40 | 30        |
| Wrong and shown as complete, in any run           | 0                   | at most 2 |
| Right, with an "only part" banner it did not need | 5 questions         | reported  |

26 of those are answered by a block on a page, 9 need a new block and 5 have no
answer; 8 are in Danish. None of this says how it does on the questions of real
people, or on a project other than the small, well documented sample shop. Plain
word search was not measured beside it.

**Before it ships:**

1. A project without the setting behaves as before: same requests, same first
   download, same processes.
2. Found, new, part, no answer, each limit, down, off and the limits screen are
   checked at 1920, 1280, 768 and 375.
3. A new table and a page's table of the same metrics look the same.
4. Every kind, metric and split of the sample shop passes the test of decision 6.
5. The time from press to drawn block is reported; its p95 is under 8 seconds.
6. Enter in the search field, opening the search page from a link and using the
   command menu send nothing to any model.

## Execution

| Step           | Holds                                                                                                                                                           | Check                                                              |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **0. Measure** | the list, its narrowing, the reply shape, the builder and the Claude client, run from a test harness; then the hard questions, held back until those are frozen | the bar above. Stop here if it fails                               |
| **1. Limits**  | the two tables, reserve and settle, the limit routes, `limits:write`, `mb ask limits`, the screen                                                               | the security tests for limits, with no model call; security review |
| **2. Api**     | setting, key, policy, the ask routes, the OpenAI and Gemini clients                                                                                             | the other security tests; security review                          |
| **3. App**     | the button and the answer on the search page                                                                                                                    | web tests, pictures at four widths, light and dark                 |
| **4. Words**   | the decision file, the documents in decision 14, the guide, the changelog                                                                                       |                                                                    |

**Step 2 also holds,** from the security review of step 1:

- one question in flight per person;
- a call is settled also when the browser leaves before the answer;
- the hold and the provider call take the same output limit;
- a log line when a call's cost passes its hold.

No model call exists in the product before step 1 is in. Step 0 needs the fixture
and the list of blocks from finding.

**Files of its own:** `apps/api/src/ask/`, `apps/api/src/rest/ask-in-search.ts`,
`apps/web/src/search/ask/`, the limits screen, `commands/ask.py`, one migration
with its down file.

**Small changes to shared files:** the wiring in `main.ts` and `app.ts`, the field
on `/me`, the deadline option in `guarded-fetch.ts`, the limit check before a query
embedding, the schema, scope and audit words, `core.yml`, the secrets manifest, the
project loader and its `stack.yml` schema, `compose.yml` and the image build, the
retention job and the spend metrics. A migration joins the chain lists and runs the
upgrade tests on a server.

**Asked of the finding track,** which owns the files:

1. An export of the blocks a person may see, as search ranks them: the D5 hit plus
   place, key, questions, metric and field names and split choices. The hit's shape
   does not change.
2. One place on the search page where the button and the answer are drawn.

**Undo:** remove the setting and it is off. To remove the code, revert its pull
requests and run the down migration.

## Decided choices

The maintainer accepted all six on 23 December 2026.

|     | Choice                                                                                                         | Decided                                                          |
| --- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| C1  | The bar in "Acceptance", and dropping the work if step 0 misses it                                             | yes. Finding and the connector stay either way                   |
| C2  | The default Claude model                                                                                       | Sonnet 5.6, the one that passed; Haiku is about 20 times cheaper |
| C3  | Starting limits: USD 1 a day and 10 a month for the project, 2 a month for a person                            | yes, and raise them when people hit them                         |
| C4  | Should the project limit count search embeddings, and turn search to words when reached?                       | yes, one limit for all AI spend                                  |
| C5  | May page titles, block titles and questions, metric and field texts and the typed question go to the provider? | yes, when the project turns it on. No figure goes                |
| C6  | Keeping a new block, and may the model write words the person reads?                                           | copy it for a pull request, store nothing; no words              |
