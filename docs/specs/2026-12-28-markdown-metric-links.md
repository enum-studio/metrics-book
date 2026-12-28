# Metric links in standard Markdown, 28 December 2026

Status: agreed, being built. Project format 7.

A link to a metric is written as every other link: `[net sales](/catalog/metrics/orders/net_sales)`.
The `[[net_sales]]` form goes. `mb upgrade` rewrites it.

## Why

Texts had two ways to link. Terms, fields and pages used Markdown links. Metrics
used brackets of our own, which no editor, Git host or assistant knows. A writer
who tried `[[churn]]` for a term got plain words on a metric's page and a refusal
from `mb check`. One form for every target is one rule to learn and to check.

What we give up: a bracket link always read as the metric's current name. A
Markdown link holds words its writer chose, so a rename leaves old words behind.
Use instead and When it moves are drawn from data, so they still show the
current name.

## The form

`[words](/catalog/metrics/<dataset>/<metric>)`, by the rule links to pages
follow (`page_link_spelling` in `semantic_rules/rules.py`):

- one spelling: no title, no reference link, no bracket in the words, not in code,
  no escape or percent sign in the address, and the words are never empty;
- the metric must exist in the dataset the address names. A wrong dataset or key
  is refused with the right address as the suggestion;
- it holds in metric and field descriptions, terms, `prose` blocks and hints.

Use instead: `- [Orders](/catalog/metrics/orders/number_of_orders): what it shows`.
When it moves: the same link, then `: same way, why`. Left out and Also called
still take no link. The rules on self links, on linking every metric of the AQL
in Formula, and on look-alikes keep their meaning.

## Who may see a link

The words can name a metric the reader may not see, so the api treats the whole
link as one token, words and address together:

- a link whose metric is missing or not visible becomes "another metric", with
  neither its words nor its address left. This happens where a bracket link is
  redacted today (`metric-text.ts`), in the text's own scope;
- a Formula, a Use instead line, a When it moves line, a hint and a `prose` block
  are withheld for a hidden metric exactly as they are now;
- anything that looks like the start of such an address but is not the one
  spelling is redacted too, never passed on;
- short text, search text and exports read a link left after redaction as its
  words. The runner's search text and embeddings keep only links within the same
  dataset, as now, and write "another metric" for the rest;
- the api and the runner keep redacting `[[key]]`: a build made before the
  upgrade still holds it. Nothing about it is loosened.

## Drawing it

The web app draws a link to a metric with a page as it draws a bracket link
today, with the metric opening in the side sheet where it does now. Pointing at
it shows the metric's name and first sentence, as a term's link does. A metric
that AML hides has no page: its words stand as plain text.

## Moving a project

`upgrade/format_7.py` rewrites every `[[key]]` in `semantic/`, `terms/`, `pages/`
and `blocks/`. The words are the metric's short name, else its label, else its
key in words, and the address is its dataset's. `[[dataset.key]]` moves the same
way. It leaves code alone, changes nothing else in a file, runs twice without a
second change, and keeps an unedited template file counted as unedited. A key no
metric has is left and reported.

From format 7 `mb check` refuses `[[key]]` and suggests the link to write. A key
that is a term's gets the term's link as the suggestion.

## When this stops being right

If renames leave so many old words behind that readers are misled, `mb fmt` can
bring the words of a link up to date. Do not bring back a second form for it.
