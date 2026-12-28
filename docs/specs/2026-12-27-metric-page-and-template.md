# The metric page and its template, 27 December 2026

Status: built. Project format 6.

A metric's description has eleven sections, each with one job, and its page opens
with the number. `docs/standards/naming.md` is the source for how each section is
written.

## Why

In the sample shop's format 5 descriptions, 110 of 117 metrics named the same
neighbouring metric in both "When to use" and "Not the same as". Two homes for
one fact means a writer keeps both true and a reader reads it twice. The page
opened with labelled blocks of text, so a reader who came for the number had to
look for it.

## The template

Definition, Question and Formula are required, first and in this order. The rest
are optional.

| Section | The one thing said there |
|---|---|
| Definition | What the number is |
| Question | What it answers, as a person asks it |
| Formula | How it is calculated, what one row is, which day it counts on |
| Decision | Who decides what with it |
| Left out | What is not in the number, as one line without links |
| Watch out | How it misleads |
| Use instead | Which metric answers a nearby question, each named once |
| When it moves | What to check first, and which metrics move with it |
| Short name | What people say aloud |
| Also called | Other words that search finds it by |
| Read it by | Which dimensions to split it by |

`mb check` warns a critical or high metric about a missing Decision, Watch out or
When it moves. Neither it nor the quality score asks for Left out or Short name,
because many metrics have nothing to say there. It also warns of four habits of
moved or hurried texts, which `docs/standards/naming.md` lists. Terms, reports and dataset fields
keep their own sections.

## The page

The title is the short name, with the full label below it, or else the label.
The Overview tab reads:

1. The definition, beside the number, its change and a chart against last year.
2. The question and the decision.
3. "How it adds up", an equation of other metrics with amounts, or "How it is
   counted". Left out stands with it.
4. "Watch out" beside "When it moves, look at".
5. "Looking for another number?", each metric in Use instead with its value.
6. Closed rows: Split it by, Used on, Built from, Related metrics, Freshness and
   tests, Name, owner and code, Changes.

An unwritten section is left off the page. How many sections are written, and
which are not, is on the Quality tab, for whoever keeps the metric. The page
carries no file path and no command.

## The amounts are proven before they are shown

The equation comes from the metric tree's first edge, or for a
`plan_variance_of_` metric from the metric and its plan. It has two to five
terms. The browser checks the amounts in `apps/web/src/catalog/metric/adds-up.ts`:

- Every term answers for the same days as the metric. In a sum, one term that is
  read to an earlier day, such as refunds that still arrive, is what the others
  leave. That is worked out only where every term is in the metric's own dataset,
  so the same row rules narrow them all, and the term has a value of its own. A
  negative rest is not accepted.
- The equation of the amounts gives the metric's number. Values are not rounded
  when they are read, so only floating point may miss, by one part in a million.

Where the check fails, the equation shows the names alone. An amount that looks
like arithmetic and does not add up is worse than none.

## Every number is a governed read

The metric's number, each term and each metric under "Looking for another
number?" is an ordinary values read; the one amount the browser works out itself is
named above. Cerbos decides it, row rules and masks
apply, it is audited and it counts against the reader's quota. The page adds no
route. It reads two at a time, its own number first, and keeps an answer for five
minutes. A reader who may not read a metric sees no number for it.

## What hiding does

- Where Use instead or When it moves names a metric the reader may not see, by its
  link or key, only its `- [[key]]: ...` lines that name no such metric stay,
  because what the rest says would tell that the metric exists. A section left
  empty goes, and so does an entry of `moves_with` or `use_instead` whose reason
  names one.
- In all other prose a hidden name reads "another metric".
- A definition that names a hidden metric withholds Formula and AQL together, and
  the page draws no equation.

## The upgrade

`mb upgrade` moves each metric's text by rule
(`apps/cli/src/metrics_book/upgrade/format_6.py`) and keeps the written text:

| Format 5 | Format 6 |
|---|---|
| When to use | Question, Use instead, Watch out |
| Decisions, Why it matters | Decision |
| Caveats, Not for | Watch out |
| Not the same as | Use instead |
| When it moves, Moves with | When it moves |

A rule cannot write a good question or name what is left out, so the report asks
the agent to read each metric again. API answers rename `when_to_use` to
`question` and `caveats` to `watch_out`, and give a metric `use_instead` where it
had `not_the_same_as`.

## Decisions, and when they stop being right

- **One home for each fact.** Stops being right when two sections keep getting
  the same sentence, or a question has no section to go in.
- **The number first.** Stops being right if most visits to a metric's page come
  to learn what it means and not what it reads.
- **The browser proves the amounts** from reads the reader may make, so the page
  needs no calculation of its own on the server. Stops being right when another
  client, or an agent, needs the same proven equation. Then the api computes it.
