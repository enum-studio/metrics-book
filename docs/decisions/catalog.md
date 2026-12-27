# The catalog and the connector

Phase 5 builds one lineage graph, hybrid search over it, the MCP tools and
`/api/v1`. These are the choices the spec left open, each with when it stops
being right. Settled 2026-10-27; Martin may overrule any of them.

## Settled questions

| Question                   | Decision                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------ |
| Q1: semantic input         | Read AML with the shared Python reader; pin anfra 0.13.3's known lineage omissions in the parity test. |
| Q2: dbt artifacts          | Run `dbt docs generate` against served marts through `Warehouse.dbt_catalog_environment()`.            |
| Q3: shared-node visibility | Intersect downstream `datasets` with allowed datasets; an unused node stays hidden.                    |
| Q4: uninstalled templates  | Index the bundled library separately with `template:<template>@<version>/` ids.                        |
| Q5: catalog audit          | Write one row per catalog request; queries retain their decision and result rows.                      |
| Q6: rate limits            | Search shares the query limit; detail reads and lineage use the deadlined pool.                        |
| Q7: Gemini accounting      | Estimate tokens from prefixed characters / 4, rounded up; date prices and record prefixes below.       |
| Q8: provider fixtures      | Use marked synthetic documented answers; Martin confirms real answers before release.                  |
| Q9: repeated totals        | Flag the result with `repeated_total`; defer static refusal.                                           |
| Q10: UI URLs               | Return report definitions as JSON, retain `.html` paths, cap query links at 2048 characters.           |
| Q11: image contents        | Ship read-only `semantic/` and `terms/` in jobs and therefore serve_init.                              |
| Q12: validation            | Use pinned `zod@4.6.7` for REST, OpenAPI and MCP input schemas.                                        |
| Q13: search settings       | Bake `MB_SEARCH_PROVIDER` and `MB_SEARCH_MODEL` from validated `stack.yml` at build.                   |
| Q14: metric owner          | Return `owner: null`; a new AML field needs a project-format decision.                                 |
| Q15: code layout           | Keep `jobs/catalog.py` thin over `metrics_book_runner/catalog/`.                                       |
| Q16: pgvector setup        | Recreate pre-extension dev/test volumes; require a superuser upgrade step once production exists.      |

## The catalog job reads the AML itself, not anfra

The `jobs` container cannot reach anfra: anfra sits on the `query` and
`warehouse` networks only, and rule 4 lets nothing but the api reach it. So
the spec's "Semantic: read from anfra `core.show` and `core.lineage`" cannot
run inside the job.

The job reads the AML with the Python reader `mb check` already trusts
(`metrics_book.semantic_rules.aml`). A test serves the template's dev build
with the real anfra image and proves, for every metric, that every field
`core.lineage` reports is in our graph. The graph's lineage is a superset of
anfra 0.13.3's: anfra omits dependencies through references to dataset-defined
dimensions, the right endpoint of `with_relationships`, and cross-model
measures. The test pins exactly the seven known metric-to-field omissions as
data and checks the graph's extras equal those pins, per metric. It fails if
anfra reports a pinned field, so the pin must be removed. Evidence from the
lineage and compiled-query probes is in
[the tracked anfra 0.13.3 evidence](evidence/catalog_anfra_0_13_3_lineage.md).

Stops being right: when anfra reports any pinned dependency, remove that pin;
when anfra is upgraded, rerun the probe and update the pins for its new
lineage behavior. Report queries are already checked against anfra by
`anfra_validate` in `mb check`.

The other two ways were worse:

- the api writes a snapshot at start, which ties a job run to an api start
  and needs a second report and term reader in TypeScript;
- `mb build` runs anfra and bakes the answer into the jobs image, which needs
  a published port to anfra's HTTP.

Stops being right: when anfra's AML grows a feature the Python reader does
not parse. The equality test fails first, and then the job should take its
semantic layer from the api.

The jobs image therefore carries `semantic/` and `terms/`, read-only. So
does `serve_init`, which runs the same image.

## Reuse the current published transform's compiled manifest

The catalog runs `dbt docs generate` against served warehouse metadata as a
`lineage` step. When that generation is this run's successful transform, it
copies the worker-private compiled manifest into its fresh target directory
and uses `--no-compile`. The existing artifact reader verifies the recorded
run, SHA, successful step, bundle digest and matching invocation. Transform
names its `prod` target explicitly; catalog requires that target in the
digest-bound run results and the warehouse's adapter type in the manifest.
It never reads a project's step-writable `transform/target` for reuse.

dbt leaves the SQL of a `microbatch` model out of that manifest, and a build of part of the
project leaves out the models it skipped. Then dbt compiles the project again, and each
model whose SQL the build did leave gets that SQL back. Compiled again, a model finds the
table it just wrote and may take another branch, and the policy tag check must read what ran.
For a `microbatch` model nobody has what ran. When its SQL holds Jinja other than `ref`,
`source` and `config`, the check treats its columns as untraced: each needs every tag of what
the model reads.

A standalone catalog, unpublished build, different SHA or different target
keeps the full compile. Corrupt current-run evidence remains a refusal;
recompilation cannot conceal tampering. The warehouse module still supplies
the served generation and metadata connection. No model is rebuilt.

In a chain whose project declares policy tags, the `policy_tag_lineage` step
has already had dbt describe this run's build. The worker keeps the two files
it read then in its own memory, and the catalog job takes them instead of
running dbt again, which saves a second start and parse of the whole project.
It takes them once, and only when the served run is this run. Publishing moves
what readers see and changes no column, which a test proves on `duckdb` and
`postgres`. Nothing is written for a later step to read, so no later step can
change what the catalog uses; the files are still that dbt step's own output.
The chain then records one `dbt docs generate` step, before publish.

Either way it leaves out `dbt_project_evaluator`, which `mb check` runs on its
own. Compiling an evaluator rule queries the project's exceptions seed, and a
generation built without that seed would stop the catalog.

A run that built a selection compiled only that, so dbt compiles the project
again here. It leaves the generic tests out: they are most of the nodes, and
only the public demo publishes their SQL, so only there they are compiled.
Every model, snapshot and singular test is compiled, which is what the policy
tag check and the lineage read. Adding something that reads a generic test's
compiled SQL means removing this exclusion.

Stops being right when catalog must describe definitions from a different
target than the published build, or dbt changes its no-compile artifact contract.

## Judge a model a run did not build by its last build

A partial run publishes marts it did not build, while the project's files
describe the next build of those marts. So a mart that was not rebuilt keeps its
earlier tags: what the lineage step of its last build recorded for each column,
plus what a later run declared or locked (`earlier_tags` in
`jobs/policy_tag_lineage.py`). A declassify starts to count when a run builds the
model, from nothing where the model reads its own table.

The last build is enough. Asking for a rebuild from nothing, as for a model that
reads its own table, would lock every column of a project that upgrades and then
runs a selection, and it would prove nothing more: the last build's step judged
all the rows. A core before this rule did not judge what a selection read, so its
tables also take the tags of what they read, until that is built again. Refusing
a selection that leaves a changed model out was rejected too, since it would stop
runs whose tags did not change.

Stops being right when something other than a recorded dbt build writes a model's
rows, or when the runner keeps the SQL each relation was built from and can judge
that instead.

## Trace a model's columns again only when something it reads changed

A partial run builds a few models, yet the check in front of publish covers
every column that goes live. Tracing every model's SQL was much of that step,
so the process that runs the job keeps each model's trace in memory and uses
it again while the compiled SQL and everything known of the relations it reads are equal
(`KeptTraces` in `apps/cli/src/metrics_book/column_lineage.py`). Tags, hooks
and flags are never kept: the check works them out for every column, every
run. The step's `traced` and `traces_reused` details count both.

sqlglot gets only the relations a query reads, not the whole project. That is
what makes the comparison complete, and it stops the cost per model from
growing with the project. On 616 project models copied from the example, the
check took 19 s of CPU instead of 44 s, and 0.5 s with nothing changed.

Memory, because no dlt or dbt step can write it, and the core's and sqlglot's
versions cannot change inside a process. The worker runs scheduled and
requested jobs, so their traces serve the next run. `mbr run` is a process of
its own and starts empty: there a trace made by the check's step serves only
the catalog job of the same chain. A deploy starts the worker empty too. Where
a relation's name holds the run id (Postgres, BigQuery and Snowflake) a trace
serves only its own run.

Stops being right when partial runs, which only `mbr run` starts, need the
traces of an earlier run.

## Trace a model in place, in one process

sqlglot's `lineage` can trim each query it passes to the one column it follows.
It copies the whole query to do so, once for each column at each step, so the
cost grew with the square of a model's width. The tracer reads nothing of the
trimmed SQL, only what kind of query a node came from and which table, so it
asks for no trimming (`trim_selects=False`, `column_lineage.py`). On a real
project with about 400 models, reading the dbt layer with nothing kept went from
17.3 s to 3.6 s on a laptop, and every edge, reason and output name stayed equal.
`column_lineage_equality_security_test.py` compares the two ways.

Tracing models in several processes was measured and left out. With the copies
gone, four processes would save about 3 s of 4 s there. Each would hold a part of
what decides masking, and the runner would have to bound them, keep secrets from
them and prove none outlives its lane.

Stops being right when tracing is again a large part of a job on a server, with
the time of its `read catalog graph` or `policy_tag_lineage` step to show it.

## Anchor a fresh deployment before its first publication

Before a non-benchmark publish step has passed, startup records one core
zero-second `noop` deploy request per image SHA. It makes the first-observed
deployment time durable for schedule deadlines without running catalog against
unbuilt marts. Concurrent starts use the existing catalog enqueue lock.
The schedule observer revisits startup enqueueing; after publication it can
request catalog for that SHA unless the chain already cataloged it. The noop
anchor does not count as catalog completion, and a restart cannot move the
first schedule deadline forward.

Stops being right when deployment observation has its own durable record.

## Who sees a node no single dataset owns

Raw tables, staging models and the dimensions of a shared model belong to no
one dataset. Each node carries `datasets`, the datasets downstream of it, and
is visible when it shares one with the datasets the caller may describe.
Cerbos decides those once per request, in batches of 50. Term files are visible
to everyone signed in, and so is the template library.

A metric, dataset or relationship node is also owned by one dataset, and is visible only
when that dataset is among the ones the caller may describe, as well as
sharing one. A metric that a metric of another dataset uses would otherwise
carry that dataset in its `datasets`, and a caller of the other dataset
would read its definition and its name. The rule is part of the one
literal `VISIBLE` predicate every statement holds, and a template library
item is exempt, since it belongs to no installed dataset.

A node no dataset reaches, such as a source table nothing uses, is hidden
from everyone, admins included. Its column names could be anything, and no
connector question needs it.

A node's `datasets` retains its seeded membership and unions its own dataset
with the datasets of the semantic-layer nodes below it. Every dimension is
seeded from its model's AML dataset membership, including fields no metric
references. Reports keep their declared datasets locally. Reports and terms
add nothing to upstream membership. The api also checks report audience
from `reports.json`.

The report service decides `view` from audience, owner and datasets once per
request, in batches of 50. Catalog, lineage and search apply its allowlist
alongside dataset visibility before limits and ranking. Either decision
failing answers 503. Report access grants no dataset query access. Definition
HTML is returned intact to the report's audience, including dataset and metric
names; metadata reference lists are filtered to visible datasets.

Lineage walks go through visible nodes only, so what a caller sees of a
node's neighbours can be incomplete. `trace_lineage` answers
`hidden_count`: how many hidden nodes sit next to the walk, counted at the
depth bound too. It is a count, never a name, kind or dataset, so that an
agent knows the lineage it sees is not the whole of it. It is the only
number about hidden nodes in an answer; a group's members, `first` and
`last` come from visible nodes alone.

Stops being right: when an admin needs to browse unused sources in the
catalog; then a Cerbos `catalog` resource should decide them.

## The kept catalog graph

A page plan and a dataset definition read the catalog's freshness walk and
metric text several times each. On a catalog of 7,430 nodes and 14,100 edges
each of those statements re-read the whole graph, about 600 ms of Postgres
per plan. Instead, the api keeps one graph per process
(`apps/api/src/services/catalog-graph.ts`): every node's id, kind, names,
`dataset`, `datasets`, whether it is hidden, and its freshness keys, and
every edge. Each read asks one question, whether the catalog changed
(`checkChanges`, `docs/decisions/change_marks.md`), and walks the graph in
memory. A changed catalog is read again in the reader's own snapshot, after
its mark.

Who sees what is still decided per request. Cerbos gives the request its
datasets and reports, and the graph applies `VISIBLE` in TypeScript
(`shows`). Answers built under a visibility, the visible nodes, the metric
text redaction and the freshness walk's eligible graph, are kept beside the
graph keyed by that exact visibility, at most 16 per graph. Two readers
share one only when Cerbos gave them the same datasets and reports. Tests
hold the TypeScript rule to the SQL one on every fixture node and
visibility, and the walk and metric text to their statements, on the
hostile fixtures and on a catalog of the larger project's shape
(`apps/api/test/large-catalog.ts`).

The catalog's own statements are kept the same way. A request's snapshot
answers each statement in `KEPT_STATEMENTS` (`catalog.ts`), which reads only
`catalog_node` and `catalog_edge`, from the rows the graph keeps for that
statement and its exact parameters, the visibility among them. The rows are
frozen and shared, and a warm request sends no catalog statement to
Postgres, only the change check. After a change, readers that arrive while
another loads the graph share that load under the same rule a kept graph is
served by.

The model list is answered the same way: which models the caller sees, which
columns' tests count for them and how many metrics read each model come from
the kept rows and graph, per visibility. Builds and test results are not part
of the catalog and change with every run, so `MODEL_BUILDS_STATEMENT` reads
them on each request. A model counts as not built when the last run tried it
and it failed or was skipped, or when no run ever built it. A run builds only
what changed, so a model it left alone is not a failure.

A person's request rarely reads the graph whole. The api reads it at start
and asks every 2 s whether the catalog changed (`keepCatalogGraphWarm`), so
a catalog sync is loaded about 2 s after it lands, plus the read itself. A
request that comes sooner, or whose snapshot is older than the kept graph,
reads its own as before. Each check is a read-only snapshot through the
same `catalogGraph` a request uses, kept and served by the same rules. On
the larger project's catalog the whole read is 92-105 ms of a request's
177 ms; a warm definition takes 41-59 ms. While nothing changed, a check is
two small statements: whether anything changed, and whether its snapshot
holds the kept graph's. A failed check is logged, the wait before the next
doubles up to a minute, and requests read the graph meanwhile.

A graph read by a transaction that has written anything is never kept, so
no reader is served rows that are not committed. A transaction that wrote
to the catalog sees its own change record, so its mark fails and it reads
its own graph. A reader whose snapshot does not hold every transaction the
kept graph's snapshot holds reads its own graph and keeps nothing: a
mark only says nothing changed since the graph, so without this a request
could pair a newer graph with older rows and leave a name it should redact.
The kept graph also names its database.

Stops being right: when the graph and its answers outgrow the api's memory
(`catalog-scale.test.ts` prints both at the larger project's size), when a
kept statement reads a table the catalog change record does not follow, or
when a catalog changes so often that the graph is read again on most
requests; then Postgres should keep the narrow projection itself.

## A sync replaces the whole graph, or leaves the old one

The catalog job swaps every node and edge in one transaction, so a reader
sees the old graph or the new one, never half. Python checks only what the
database cannot express: duplicate node ids, edges to unknown nodes, and the
edge table (which kinds may join which, and a model reads a mart only).
Migration 0014's constraints refuse the rest (rule 3).

A sync that fails rolls back, and the old graph stays served. The job then
writes a `failed` `catalog_sync` row in its own transaction, with
`counts = {"error": {"class", "message"}}` passed through the runner's
redaction, because a database error can carry a row's values. That row is
how ops answers "why is the catalog stale?". A passed sync's `counts` is
`{"nodes": {kind: n}, "edges": {edge_type: n}}`.

Search text and its vector travel apart from the node, as
`NodeSearch(text, embedding | None)`: a node has text to search by words even
when no embedding key is set.

Stops being right: if a graph grows too big to rewrite in one transaction;
then sync by difference against the stored graph.

### Allowed edges

The pairs below are `(child_id, parent_id)`, as `graph.py`'s `EDGE_RULES`
stores them. Containment follows the same stored order; it is not a data
dependency. Column transformations compose as `transformation` stronger than
`rename`, stronger than `pass_through`.

| Child kind     | Parent kind                 | Level  | Edge type                                  |
| -------------- | --------------------------- | ------ | ------------------------------------------ |
| `resource`     | `source`                    | table  | `contains`                                 |
| `raw_table`    | `resource`                  | table  | `loads`                                    |
| `raw_table`    | `raw_table`                 | table  | `child_table`                              |
| `raw_column`   | `raw_table`                 | column | `contains`                                 |
| `dbt_model`    | `dbt_model`, `raw_table`    | table  | `depends_on`                               |
| `dbt_column`   | `dbt_model`                 | column | `contains`                                 |
| `dbt_column`   | `dbt_column`, `raw_column`  | column | `pass_through`, `rename`, `transformation` |
| `model`        | `dbt_model` in layer `mart` | table  | `reads`                                    |
| `dataset`      | `model`                     | table  | `contains`                                 |
| `dimension`    | `model`                     | column | `contains`                                 |
| `dimension`    | `dbt_column`                | column | `reads`                                    |
| `metric`       | `dimension`, `metric`       | column | `uses`                                     |
| `metric`       | `model`                     | table  | `uses`                                     |
| `relationship` | `dimension` (exactly two)   | column | `joins`                                    |
| `report`       | `metric`, `dimension`       | column | `uses`                                     |
| `report`       | `dataset`                   | table  | `uses`                                     |
| `term`         | `metric`, `dimension`       | column | `related`                                  |

Metric-to-metric `built_from` and `mentions` edges point from a metric to
its bare AQL dependencies and its documentation links respectively. Migration
0018 adds these kinds and keys edges by child, parent and kind. `uses` still
carries calculation lineage. Lineage walks, summaries and search provenance
exclude both new kinds. Dataset propagation excludes them too, so a
contextual link never widens visibility. The four metric relation lists read
only their named kind and apply the normal visibility predicate.
Each list returns anchors and a truncation flag after 50 visible neighbours.
`built_from` stays within one dataset; `mentions` may cross datasets.

## The template library is searched as its own layer

Templates not installed are indexed from the `metrics_book` package in the
jobs image, with ids prefixed `template:<template>@<version>/`, and marked
`from_template`. An item whose installed copy exists in the project is left
out. Search ranks a project's own items first, and returns template items
only when asked or when nothing of the project's own matched. That is the
spec's "reuse before building" for a metric nobody has installed yet.

## Catalog reads are audited once

Search, the `get_*` tools and lineage never reach anfra, so they write one
audit row per request (the decision and the row count), not the two that
bracket an anfra call. `query` still writes two. A search by name is the
exception (below): each list of names it reads is a query, with a query's rows.

Stops being right: if search-as-you-type ever makes the audit table grow
faster than its retention can handle; then sample, and say so in the threat
model.

## Search by name

Search finds the entities of a project's entity pages, such as a partner, a
store or a client, by the name the page's own switcher shows
(`apps/api/src/services/search-names.ts`). Decided 22 December 2026.

- **No copy of the names.** Each search lists them with the switcher's query,
  through the query service as the reader. So Cerbos, the row rules, the masks
  and the audit are those of a query, and a name is as fresh as a page. The rows
  come from the kept answers: a letter asks anfra nothing unless the list has
  left memory. An index in Postgres would be a second place that has to know who
  may see which row.
- **No list is stored.** `keepRows` hands the reader's own rows, after the row
  rules and the masks, to the search as they pass. They are counted for the
  audit, and the answer holds none. An answer over 1,000 rows is stored in
  Postgres, so without it a list of 1,001 names would be written on every
  letter. The answer warm-up does not learn these reads either: it would repeat
  them without `keepRows`.
- **A policy tag keeps a list out**, on the key, the name or anything the query
  reads, and for the readers who see it in the clear too. A tag marks what points
  to a person, and finding people by name is not a side effect of having a page.
  `search: false` keeps any other page out.
- **Hidden is missing.** A page the reader may not open, a dataset they may not
  query, a row a rule hides and a tagged list answer as a name nobody has.
  `unsearched` names only lists the reader may read: one over 10,000 names, one
  that failed just now, one whose definition no longer compiles, and those past
  the first ten.
- **One page per kind of entity:** the first in the menu of those the reader may
  open.
- **Two tokens.** The names cost one beside the search's own. A visitor of a
  public demo pays one per list. Their lists are read one after the other, and
  none starts after 5 seconds or once the visitor has left: `unsearched` names
  those left.
- **At most 200 characters.** The text is matched with every name of every list
  on the event loop, so a longer one, which is nobody's name, is not matched.
- **A lost audit row refuses the search,** as it refuses a page read.

Stops being right: if projects need names among more than 10,000, or the audit
rows of typing outgrow their retention. Then keep the names in Postgres, with
the row rules' columns beside them, under a security review.

## Search shares the query limit

Search spends money on embeddings, so it takes from the per-principal query
limit. The `get_*` tools and lineage are bounded by the deadlined pool alone.

## Embedding providers

- Gemini's batch answer carries no token count, so the job estimates it as
  sent characters divided by 4, rounded up, prefixes included, and marks the row
  `tokens_estimated`. The api does the same for a query. A `countTokens`
  call would add a request to every search.
- Prices live in `stack/runner/src/metrics_book_runner/catalog/embedding_prices.json`,
  in integer micro-dollars per million tokens, dated. The api reads the same
  numbers, and a test holds the two equal.
- Gemini takes no `task_type`. Documents send `title: none | text: <text>`;
  queries send `task: search result | query: <text>`. Both ask for 1,536
  dimensions. The api normalizes query text to NFC, trims it and collapses
  whitespace before prefixing and caching it.
- The configured prices as of 2026-10-27 are 130,000 micro-USD per million
  tokens (USD 0.13) for OpenAI `text-embedding-3-large`, and 200,000
  micro-USD per million (USD 0.20) for Gemini `gemini-embedding-2`.
  The price file records the provider model/pricing source URLs. Costs round
  up to whole micro-dollars, including estimated billed failures.
- A document text is sent cut to its first 8,000 bytes, and a request holds at
  most 300,000. A token holds at least one byte in every script, so this stays
  under 8,192 tokens a text and OpenAI's 300,000 a request without counting
  tokens. It also shortens texts that embedded whole before, such as a 12 KB
  English description. Raising it safely needs a token count. The stored search
  text and its digest stay whole, so a text keeps its vector until it changes.
- **For Martin:** the Gemini price and its task prefixes are unconfirmed
  against the provider; check them before release.
- Tests never call a provider. The recorded responses are built from each
  provider's documented examples and marked so. Before release, Martin
  records one real answer per provider with `mb secrets run`, and the
  fixtures are replaced without changing a test.

## A breakdown that repeats a fact's total is flagged

`semantic.md` asks Phase 5 to refuse or flag it. A static refusal needs the
relationship graph and an AQL parser in the api, so for now `query` flags
it: an answer with at least 2 rows, a dimension with 2 or more values and a
measure the same in every row gets a `repeated_total` warning, with the
suggestion to break down by a dimension related to the fact.

Stops being right: once the api reads the relationships; then refuse before
the query runs.

## Metric documentation in the catalog

From 2026-10-29, the AML reader stores metric description sections as
`definition_text`, `when_to_use` and `formula`. The metric summary is the
whole Definition section; anchors cut it at 240 characters. Executable AML
field definitions are stored as `aql` for metrics and dimensions. Dimensions
keep their existing aliases, distinction text and first-sentence summary.

From 2026-12-19 a dimension also keeps `reads`, the names its definition reads, and a
model keeps `measure_reads`, the same for each measure. `null` says that a definition
holds something not known for certain. Only the plan of the rows behind a number uses
them. They are not returned, as a definition may name what a reader may not see.

`get_metric` returns `definition` (the prose), `when_to_use`, `formula` and
`aql`, alongside its identity, dataset, format, owner, tags, terms, reports,
lineage, freshness and catalog stamp. Its optional, nullable `defined_in` names
the AML path recorded on the containing dataset. It is absent on older APIs
and null when the catalog has no path. The query uses the same visibility
filter as the metric read. The executable `aql` returned for display is
not a query input. `metricText` decides what of it a reader may see.
Unreadable structured metric references become "another metric". Prose also
redacts bare hidden keys. Short text people read as words, such as a summary,
an anchor, a lineage or page hover sentence and report answers, goes through
`shortTextFor`: redacted first, then each `[[key]]` left reads as the label of
the metric this reader's visibility shows and AML does not hide, else as its
key in words (`namedReferences` in `@metrics-book/charts`, which the SPA uses
too). Full descriptions keep their links for a renderer that draws them, and
`not_the_same_as` keeps its keys for agents. The SPA's renderer links a key that has a
page. A metric AML hides has none: on a metric's own page, card and sheet its label comes
from the `built_from` and `mentions` anchors of the same answer, which the reader's
visibility decided, and stands as plain words. Any other key reads as its words, so an
unknown metric and one the reader may not see look the same, and no brackets are shown. AQL preserves string literals, functions, named
arguments, syntax words, visible models and their readable fields and measures.
A hidden key that names a visible field of the definition's own model stays.
Prose and AQL both preserve readable `model.word` references, so this display
redaction does not promise to remove every spelling of a hidden key. Cerbos
and catalog visibility govern data access; the threat model records the text
exceptions and residuals.

A metric's definition is its `formula`, its `aql` and the Formula section of
its documentation and description. It is never shown with names replaced.
When redaction would change any of the three for a reader, all three are
withheld from that reader: `formula` and `aql` are null with
`definition_hidden: true`, and the Formula section is left out of
`documentation` and of the described metric's description. A formula with one
name replaced still shows its arrangement, such as a parent less its siblings
less another metric, and a reader who may query the parent and the siblings
could subtract the hidden value. Redaction also changes text that names no
hidden metric, so authors should know these definitions are withheld from
every reader: one naming a model whose name is also a dataset's, one with a
relationship path of three or more parts, such as `orders.customer.country`,
and one naming a model the catalog does not hold. Other sections, such
as Definition and When to use, are prose and keep the per-name replacement.

Metrics, datasets and lineage can also carry `data_freshness` for the serving
warehouse generation. `transformed_at` is the oldest confirmed build among the
dbt tables directly read, or the build time of the model being described.
`inputs` lists the raw tables and the last load that supplied rows to the
serving build, with `checked_at` where the source has since had none. A source update time is absent as a measurement unless the
connector has an upstream watermark. A blocked branch, missing input evidence
or truncated input list makes the set incomplete. The older `freshness` field
still identifies the active publication event.

A dbt seed changes with a commit and is never behind, so it is a known input:
it is not listed and leaves the set complete. A model that names no dependency
at all may still read a table by name, so it does not.

When a live input is left out of `inputs`, because the caller may not see it or
because the catalog hides it or a model on the way to it, the answer carries
`live_input_withheld: true` and nothing more: no name, count or date. A frozen
input left out is not told. Without it the Targets tab compared a period with
its target while a source the viewer could not see had stopped (#996). It now
holds the period back until the metric has actuals from after it, as it does
for a load of unknown date. An answer is given for this alone, with no input
listed. A metric whose own dataset is restricted or row-scoped for the caller
still has no answer.

A load date changes only when a load brought rows (a record type's load
replaces its table, so it always counts). A load of 0 rows, a chain with
`skip_load`, a rebuild and a deploy all keep it.

**An input is up to date as of its last load, or as of the last time its source was
asked and had no new rows.** A source read by its changes has quiet tables, such as
holidays or prices. Until 0.6.1 each of them went behind 36 hours after its last row
and stayed there, so people stopped looking at the warning. A resource's step now says
whether its source had nothing new (`nothing_new`): the resource handed over an empty
page and no row, before any filter, and fills one root table that it does not replace
and that no other resource of the source writes to. The catalog job turns
that into `checked_at` on the raw table, in `catalog/freshness.py`: the newest load
that says so, given only where it is later than the last load with rows, or where no
row ever came. The answer carries it beside
`loaded_at`, which keeps its meaning, so an older web app reads it as before.
`upToDateAt` takes `checked_at`, else `loaded_at`, and everything that judges an age
goes by it: `behind`, the order and the cut of the list, `complete`, the Data
freshness list, a metric's page, the Targets tab, the home and the quality score. In
the score a target that a source declares itself (`warn_after`) goes by loads alone: it
says how often rows must come.

- **Where the answer could mean something else, there is no check.** The worst outcome
  is a source that stopped and looks healthy. So a resource that asked nobody has none,
  and neither has one whose rows were all left out (an unchanged file that is read
  again each night), one that fills several root tables or was given a new table name,
  one whose table is replaced (its empty page takes the rows away), a transformer, or a
  step an older runner recorded. Each goes behind after 36 hours, as does a source that
  was last asked that long ago.
- **`answered` is not enough.** Since 0.5.37 it says that the source handed over
  anything, rows it had already sent included. That is right for how far the days of a
  change go (`read_at`), and it would keep an old file fresh for good.
- **Two resources that write to one table have no check.** dlt records one of them as
  the table's own, so its empty page would count for one that stopped. A resource
  beside one that names its tables with a function has none either, since that one may
  write to any table. What stays unseen is a resource that names the table only as its
  rows come, and that yields nothing, or whose rows are all left out where an `add_map`
  or a transformer gives the name (`docs/standards/pipelines.md`, "A load that brings
  nothing").
- **A failed load takes the check away** with the load date. `read_at`, which says how
  far the days of a change go, stays: a failure takes nothing from it. That is why the
  two are apart.
- **A frozen input has none.** An answer says nothing about how far a copy goes.
- **A partial build counts a check as it counts a load** (below): only one before the
  newest build that made every model reading the table.

A check says when we asked, not how far the source itself had come: a copy that lags
behind its own source still looks up to date. This stops being right when a source
reports that date (#985). The catalog job takes the dates
of the served run whichever commit built it, because a deploy runs that job
alone before any chain at its commit.

A partial build serves the models it skipped with their old rows, and may build
others on them. So a raw table takes the last load before the newest build that
made every model reading it, through any number of models, in one run: a chain
with a selection that loaded new rows clears no warning on what it did not
build. After a deploy of a new commit only the last whole build counts, since
a model that a partial one skipped may have been renamed or removed. Both can
date a table too old for the models that were built, until the next whole
build, which every scheduled chain is.

A failed load of a source may have written some of its rows, so only its loads
after the last failure count. A source that failed and has since passed with 0
rows alone has no load date until it brings rows. It shows when it was checked, or
"No load record" if it has no check either. So an input with a check and no load date
reads "No new rows. Checked 26 Dec, 06:35", never that no row came yet: rows may have
come before the failure.

A source that is meant to bring no new rows, such as a one-time copy, says so
in its `pipeline.yml` (`frozen:`, with the reason). The catalog marks its raw
tables, and their inputs carry `frozen: true` beside their date. They never
count as behind, and a page's age is that of its other inputs, so a warning
that is always on does not hide a real one. A mistaken mark would hide a broken
source, so it is a reviewed line in git, and a load says when a frozen source
brings rows again. An input with no date still warns. The reason stays in git;
the api answers only the mark.

Data sources tells a source's standing apart in ways that are no fault:

- **Not loaded yet:** no row ever reached a table of it, as dlt's schema in the
  warehouse says (`loaded: false`), never the run history, which a move to
  another server leaves behind. Its loads may pass each night.
- **One-time copy:** `frozen:`, with the day from `copied_on:`.
- **No new rows since:** its newest good load read nothing at all, and rows last
  came 36 hours ago or more. A resource that handed dlt an empty page asked and
  got nothing, so its source is on time.
- Loading, and loaded without a schedule, as before.

The headline counts the first three neither as late nor as up to date. A source
that never loaded feeds no dataset, so no dataset's access can decide who sees
it. It is listed for a signed-in person who may read load history, and no other
screen, search, lineage or MCP tool names it. A source that did load and feeds
nothing stays unlisted for everyone.

The dates carry the run they describe. While a newer publish has no catalog job
behind it (a chain between the two, one whose catalog job failed, a
`records_refresh`), the api keeps answering the dates it has: they can only be
too old. After a rollback to a run older than the recorded one, with any
rollback between the recorded run's publish and the served one's, or when the
catalog recorded none, each input is listed with a null `loaded_at` and no
`checked_at`, and a page counts it as behind. Until 0.5.32 all of these answered no `data_freshness`, so
a page of old data drew no warning at all. A catalog job that cannot read the
dates says so in its log (`mbr: catalog.freshness_unread`).

Search holds and embeds the description,
including Definition and When to use, so "Also called Revenue" remains
findable. Past a bound, only its start: search holds 100,000 bytes of a
description and 200,000 of a node's whole text, under Postgres' 1 MiB
`tsvector` limit, and embeds the first 8,000 bytes of that text. A dimension that a dataset's file declares is the exception: search
embeds its summary and names. The catalog parses aliases from Definition's "Also called ..."
sentence, split on commas and "or", for exact-alias search too. Service reads
redact inaccessible `[[key]]` links before shortening summaries. Shared search
text substitutes labels only for same-dataset mention targets; other links
become "another metric". The job resolves targets through mention edges by id.

Stops being right when AML supplies these as structured fields. Then read
those fields and keep the same API meaning.

## The shapes the UI will rely on

- A report's definition is JSON, `{path, html}`, never `text/html`, so no
  project HTML is ever rendered at the api's origin.
- A report path includes `.html`, so `/definition` cannot collide with a
  report's name.
- `query` answers a link, `/catalog/datasets/<dataset>?aql=...`, or null
  past 2048 characters. Phase 8 builds the page it opens.
- One validator library, zod, serves the routes, the OpenAPI file and the
  MCP tools.
- A metric's `owner` is null: AML has no owner field, and adding one is a
  project format change (rule 16), its own decision.
- `get_dataset` answers `models` and `relationships`, which the app's ERD
  draws and an agent reads before it writes a query that joins. A model is
  its anchor plus `label` and `fields`: `{name, type, label, hidden, primary_key}` for each field the caller
  sees, with `type` and `label` null when AML gives none. `primary_key` is
  AML's explicit flag, false when unspecified. A relationship is
  `{from: {model, field}, to: {model, field}, cardinality: "many_to_one" |
"one_to_one", active: boolean, direction: "two_way" | "one_way"}`. `from`
  and `to` keep the order AML writes. The zod shapes are `modelAnswer` and
  `relationshipAnswer` in `catalog-shapes.ts`.
- A relationship that names a model or field the caller cannot see is left
  out, never shown half, and so is one whose fields the answer cut at its
  limit. Hidden looks like missing. The 200 relationship limit applies after
  that, so what a caller cannot see never makes the list read as cut.
- `hidden` is AML's display flag, not an access rule: access is decided by
  datasets. A hidden field stays in a relationship, since join keys often
  have the flag, but is omitted from model `fields` and offered dimensions.
  A relationship to a model AML hides is left out, because the ERD has no
  table to draw it on.
- A metric AML hides stays out of the catalog's lists, search and the home,
  but a page that draws it is still told of it by the same access rules as a
  listed metric: its short name on the figure and its inputs in the page's
  freshness. Whether a metric is listed and how a page writes it are two
  questions.

## Agents read the same documentation as people

From 2026-12-16. anfra has the AML field `ai_context` for notes to agents. We
do not read it. anfra 0.26.0 accepts it on datasets, models, dimensions,
measures and metrics, and returns it from neither `show` nor `search`. The
description sections already say what such a note would: 115 of the template's
116 metrics have "Not the same as" and "Caveats". They are checked by `mb
check`, redacted for each reader and shown to people, so nothing is said to an
agent that a person cannot read. A second text could disagree with them.

What was missing is that an agent did not see them when it chose a field:

- `search` and `get_dataset` answer `not_the_same_as` with each metric that has
  the section, and `search` with each term. The catalog job stores it as its own
  attribute, as it already did for terms.
- The REST dataset detail can include `period_dimensions`, the distinct dates
  from the values definitions of its visible metrics. A custom drawing uses
  these dates for the current and comparison periods. An empty list means
  there is no configured date. Several dates retain the conflicting-dimensions
  refusal. When the list is missing, the drawing reads each metric detail.
  The summary requires a complete dataset and visible date fields. Queries
  retain their own authorization and row rules.
- `get_dataset` answers `details` with each dimension whose description says
  more than its `summary`: the rest of the text, so nothing is sent twice. In
  the template, 148 of 268 visible dimensions had text that neither
  `get_dataset` nor `get_term` gave. A dimension that a dataset's file declares
  keeps its summary alone: other datasets with the same model see it too, and
  its text was written for one dataset's readers. `get_term` does the same for
  such a dimension tagged `term`, with the summary as its `definition`. Every
  other list does too, and search indexes the summary and the names, not the
  description. Without a summary a list shows no text. The cost is that a
  search no longer finds such a dimension by a word that stands only in its
  description: put that word in the first sentence or in `**Aliases:**`.
- The node of such a dimension still lists every dataset of its model. Do not
  shorten that list to the datasets that declare it: `recordDatasets`
  (`apps/api/src/services/records.ts`) reads it to decide who may read records
  and run actions on the dimension, and whose row rules apply. This rule stops
  being right when the node also names the datasets that declare it, in a field
  of its own: then descriptions follow that field and the list stays.
- Of a description that is not a metric's, the catalog keeps the summary,
  `**Aliases:**` and `**Not the same as:**`. Nothing reads another section as
  an attribute, and a label such as `**Hidden:**` must not set one.
- "Not for" and "Caveats" stay in `get_metric`. In `get_dataset` they would add
  about 4,000 characters for the sales dataset, after the choice is made.

The MCP tool `get_dataset` answers an outline: each metric and each field once,
with one line, and `more: true` on a field whose text goes on. The agent reads
that text for the fields it picks, with `fields`. The whole answer lists every
field twice and had grown to 51 KB for the template's sales dataset; its outline
is 23 KB. `GET /datasets/{name}` and `mb dataset` keep the whole answer, because
a screen shows it and a shell can filter it. The outline is made from that same
answer, so it has no rule of its own about who sees what. It leaves out mart
names, the fields of a model AML hides, and the project labels of its metrics,
models and fields, which `get_label` finds by.

Both fields are prose and take the per-name redaction of every other section.
`mb check` warns on `ai_context` with `semantic.ai_context_unread`, since a note
there is lost without a word.

Whether this makes agents pick the right metric more often is not measured.

Stops being right when a project needs to tell agents something that would
mislead or burden a person. Then read `ai_context`, as a project format
decision (rule 16).

## A relationship is a node, and lineage does not walk it

The ERD needs the dataset that declares a join, its two fields, its
cardinality, whether it is active and its direction. An edge carries none of
those, so a relationship is a `relationship` node in the `semantic` layer,
with those in `attrs` and two `joins` edges to the `dimension` nodes it joins.
Migration 0015 allows the kind and the edge type, and refuses a relationship
with no `dataset` (rule 3). Python checks the part the database cannot: that a
relationship has exactly two `joins` edges (`Graph.add_edge` refuses a third,
`Graph.check` an incomplete one, and `downstream_datasets` runs it).

A relationship's `joins` edges give the datasets that read it to the fields it
joins, so a caller of the dataset sees both fields. That widens visibility to
the fields, their models and everything upstream of them, so
`downstream_datasets` refuses a relationship unless the model of each field it
joins is listed by the relationship's own dataset: a `contains` edge from the
dataset node to the model, which is AML's `models` list for the dataset. A
model no dataset lists is refused too, since a model that exists for joining is
listed in the dataset's AML. Lineage skips
`joins` edges like `contains` and `related`, and `trace_lineage` does not start
at a relationship: they say which fields join, not where either comes from,
and a relationship in a lineage walk would be noise in "where does this number
come from?". A relationship id answers as a missing node.

Stops being right: when a relationship joins more than two fields, as a
composite key would; then the edge needs a position.

## How the api learns the search provider

`mb build` bakes `MB_SEARCH_PROVIDER` and `MB_SEARCH_MODEL` into the images
from the validated `stack.yml`, as it bakes `MB_SECRETS_PROVIDER`. A second
reader of the project format in TypeScript would be a second place for the
format to drift.

## Where the code lives

The job is `jobs/catalog.py`, thin, over a `metrics_book_runner/catalog/`
package: the readers, the sqlglot column pass, the graph, its store and the
embedder.

## pgvector

The image is `pgvector/pgvector:pg18`. The init script creates the extension,
because `migrator` is not a superuser. A volume made before that runs needs
recreating (`mb dev reset`); there is no production database yet, so no
migration path is kept for it.

Stops being right: once a production database exists; from then on an
extension change needs an upgrade step a superuser runs.

## Reading dlt and dbt into the graph

The sources and transform layers are read by `catalog/sources.py` and
`catalog/dbt.py`. These are the choices that code makes.

### The catalog reads the warehouse through a destination that cannot write

`Warehouse.dlt_read_destination()` is the destination `read_sources` asks dlt
for the stored schema of each package. It is read-only on both warehouses:

- duckdb opens `build.duckdb` with dlt's `read_only` credential, and returns
  `None` when the file is not there, because opening a missing file would make
  it. No file means nothing has loaded, so each package has its source node
  only.
- postgres logs in as the owner, the one role that sees the raw schemas, with
  the session option `-c default_transaction_read_only=on`, so the server
  refuses a create or a delete.

A security test per warehouse tries a write through it and fails if the flag
or the option is removed. The postgres option is a session default, so a
statement that runs `SET` could lift it; dlt's schema read sends none.

Stops being right: when the catalog gets a login of its own that holds `select`
on the raw schemas and nothing else. Then postgres should use it, and the
option is no longer the only guard.

### Only the manifest's root project is read

`read_dbt` adds the models of the package named in `metadata.project_name`.
The models of any other package are left out: hub and git packages such as
`dbt_utils` and `dbt_project_evaluator` are tooling, and a local package is no
longer how a template is installed (a template's models are copied into the
project's own dbt project).

Until that copy lands, the example project, whose models all sit in the local
package `tpl_ecommerce`, yields no `dbt_model` nodes.

Stops being right: if a project keeps models in a local dbt package of its own.
Then `read_dbt` needs the package names from `packages.yml`.

### A model folder describes itself in a README.md

dbt keeps no description of a folder: folder-level `+meta` in
`dbt_project.yml` is copied onto each model and never stored on the folder. So
a project describes a model folder with a `README.md` in the folder, the file
GitHub and an agent already read. The catalog job reads one from each folder
that holds a root-project model at any depth, by the model paths in the
manifest, and stores it with its first paragraph as plain text in
`catalog_model_folder`, replaced with the graph. A README that is a link, not
UTF-8 or over 32 KiB is left out and counted as a catalog warning. The models
screen shows the paragraph on the folder's card and the whole README at the
top of the folder's page; `mb check` warns about a model folder without one.
The reader is one module, `metrics_book.project.model_folders`, which both
use.

The api shows a folder's README only where it shows the folder: to a caller
who may see the file of a model in it. A folder holding only models the caller
may not place has no README, as it has no counts.

Stops being right: if dbt gains a description of a folder of its own. Then the
catalog reads that, and the README stays a file for GitHub.

### Every sync says how many columns it could not trace

`replace_graph` takes `unresolved_columns`, with no default, and records it in
`catalog_sync.counts` beside the nodes and edges as `{model: n}`. It is `{}`
when every column traced. A caller that has not measured it cannot call
`replace_graph`, so "none" and "not measured" cannot be confused.

A column whose parents sqlglot cannot all name has no edge at all, and so has a
column that reads a table the catalog has no node for, such as a seed. Showing
the parents it did find would pass a part for the whole.

Stops being right: when ops needs the reason as well as the count in the
catalog. Then the sync should store the `UnresolvedColumn` list, and the count
becomes its length.

### A contract column without a type is kept

A model dbt cannot find in `catalog.json` gets its columns from the manifest's
contract. A column that declares no `data_type` is kept, with `data_type`
`None`, and sqlglot is told its type is `unknown`. Leaving it out would hide
a column that exists from search and from lineage.

Stops being right: if lineage starts to depend on a column's type. Then an
untyped column should be unresolved.

## Template ids come from package data

The catalog loads the bundled library with `importlib.resources` from
`metrics_book.templates/library`, then reads each manifest with
`metrics_book.templates.library.load_template`. It never discovers the core
by walking ancestors or trusting checkout markers in a project. If package
data is absent in an editable core install, the core caller must explicitly
pass `core_checkout` to `read_library`; the core's library tests pass their own
checkout. Installed package data takes precedence over that development option.
Without either source, the reader refuses to load a library.

Remaining bundled items keep template-prefixed dataset contexts, including the
bundled dataset's model containment edges. A customised installed dataset never
supplies membership for bundled relationships. Installed items are omitted;
a prefixed dataset is retained when remaining bundled items need its context.

Stops being right: if packaging changes where template data lives, update the
resource reader and rerun the project-local installation security regression.
If development configuration becomes project-controlled, remove that option
before using it to mint template ids.

## A metric's domain nests in its tag

`domain:sales.orders` puts a metric in Orders inside Sales, in the catalog's
tree and on its overview, to any depth. The api passes the tag through and the
SPA splits it, so nothing new crosses the wire and a project's one-word domains
keep working. The dataset's own tag stays one word: it is the dataset's
`domain` attribute, which `domain_reader` compares exactly with
`<domain>_viewer`, and no access rule reads a metric's tag. The separator is a
dot because the one tag spelling in `mb check` already allows it and refuses a
slash.

Stops being right: if access has to differ below a domain, a metric's tag cannot
carry that. Split the dataset, one for each group that needs its own readers.

### A model's page answers its reader first

A dbt model opens on its overview: what one row is, what the model is for, what
it reads, which metrics, datasets and models read it, whether it is fresh and
its tests pass, how many rows it has, then its columns. How it is worked out
and its known limits follow. Storage, contract and access sit folded in
Details. An older link with `view=columns` opens the overview; the measured
values of the columns are on the Data tab.

The overview takes its parts from the description (`docs/standards/sql.md`).
A description in the older template is read under its own names, and what
repeats the page, such as the grain said again, is left out.

Stops being right: if most readers of a model page turn out to be engineers.

### Category frequencies in column profiles

On a dbt model's Data tab, open a categorical column's distribution to see
row counts and shares. The denominator includes nulls. DuckDB and PostgreSQL
use the same bounded sample for the histogram and the column totals. Opening
the dialog reads the saved observation. Older observations without a histogram
show their recorded distinct and null counts.

A project can approve up to eight display labels in dbt column metadata. For
example, the ecommerce customer mart declares its four country codes:

```yaml
config:
  meta:
    metrics_book:
      profile_role: category
      profile_categories: ["DK", "DE", "NL", "SE"]
```

The warehouse returns indices for approved labels and counts for unnamed
groups. The API checks today's label approval when serving historical profiles.
Counts that could reveal a small group follow the profile's disclosure rules.

### Typed column profiles

The Data tab reads the saved sample. Numeric profiles show observed minimum,
quartiles and maximum, non-overlapping quantile buckets, and sign counts.
Decimal boundaries preserve the warehouse's precision. Non-finite measurements
stay outside the finite distribution. Temporal profiles show the range,
calendar buckets and the count of future values at capture time.

A real project can retain numeric or time bounds by setting a compatible
`profile_role` on an approved preview column. The synthetic ecommerce
demo can use its reviewed sample columns directly. Historical bounds require
the same approved role and physical type today. Identifier profiles display
key multiplicity and excess rows. Text profiles show length and blanks.
A recognized structured format adds aggregate match and mismatch counts.
No identifiers or free-text examples appear in these profiles.

### A preview is proved on the SQL that ran

Decided 14 December 2026. A model's preview, and the profile bound to it, needs
proof that its SQL reads only its declared dependencies. The proof used to
compare the raw file with the compiled one, so any macro in a model or above it
lost the preview: on a larger real project 3 of 282 models passed. It now reads
the compiled SQL alone (`compiled_reads_declared`). Every relation must be one
the model depends on. These refuse the model:

- a table function other than `unnest`, `range` and `generate_series`;
- a scalar function sqlglot has no type for, bar a short list;
- a word in the SQL equal to the name of a function or macro defined in the
  warehouse, since such a function may read a table. The word may be a column
  or a text value, so this can refuse more than it needs to: on a Postgres
  warehouse with pgvector, which defines its own `sum` and `avg`, most
  aggregate models lose their preview. On DuckDB a macro that carries a
  built-in's name refuses every model, because `like` or `[a, b]` can call it
  without writing the name;
- a `sql_header`, a hook of its own other than a grant or the shipped profiling
  one, an on-run hook, and a package hook the core does not list.

Published SQL keeps the old proof, because it shows the text a macro wrote.

A seed counts as a raw table does: it carries the datasets of every model that
reads it, hidden models included, so a reader needs all of them. A seed with a
private flag or a writing hook refuses everything built on it. This applies
wherever a model's dataset scope is read: previews, profiles, published SQL and
test details.

The proof covers the query, not everything that can put a row in the table.
Three cases stay with the review of the project's own dbt code: a `run_query`
or `statement` that writes or makes a temporary macro during the build, a hook
on another project model that writes into this one, and an incremental model
that holds rows from an earlier definition or from a first run whose SQL
differed.

`publish_model_previews` opts a project in to every model at once, because a
list of reviewed fields stops at 128 models and goes stale with each new one.
Policy tags are then the review. It is off by default.

This stops being right when someone who does not review the project's dbt code
can change it, or when those three cases need to be refused too.

### Model samples are read side by side

Decided 15 December 2026. `limit 50` on a view still computes every window
function, join and group by under it, so the samples of a few hundred models
took minutes after publish, and no step recorded them.

On an invented DuckDB project of 266 relations (181 of them views or tables over
5 and 12 million rows, 85 marts) in a jobs container with 8 CPUs and 12 GiB,
reading one after another took 61 seconds and left 23 models without a sample,
because the slow views shared one batch's 30 seconds. 87% of that time was the
queries and 13% opening, attaching and closing a connection per model. Tracing
the models' columns and proving their SQL, in Python, took 2 seconds.

- **As many sessions as fit.** One for each CPU, as DuckDB counts the
  container's, while 1,792 MiB for each (DuckDB's 1,536 and 256 for Python) fits
  in the memory a build's DuckDB may use: the container's limit less
  `DUCKDB_HEADROOM_BYTES`. That is six at 12 GiB and one at the default 2,560
  MiB, which reads as before. The build lock keeps a build from running beside
  them. The same project took 14 to 17 seconds with six sessions, 21 with four,
  and every model got its sample.
- **What bounds a session has not changed.** Each is its own child, with its own
  30 seconds and memory limit. Sessions take models from one shared round of
  batches. A refused session, such as one whose 30 seconds ran out, loses only
  the sample it was reading, which is not tried again. Its child is killed at
  once and the round's other sessions read on. What a round leaves unread goes to
  the end of the list.
- **The read stops after four rounds with a refused session.** A round's sessions
  share the same 30 seconds, so refusals still cost at most about two minutes,
  however many sessions a round has. Counting sessions instead let one slow round
  of four or more end the read: on a simulated project 15 of 266 models got a
  sample where 214 had before.
- **Cleanup takes all the children.** They start under one hold of the child lock,
  and a process left behind cannot be told from another child's. Only the thread
  that cleans up reaps a child. A reader thread that reaped one made a stop during
  the read look like a process that survived it, which refuses every later child.
- **A sample does not spill to disk.** DuckDB's default is `.tmp` in the working
  directory, which side by side sessions would share, and two that spill there
  fail. In the jobs container that folder is on the read-only root, so a view that
  needed more than its 1,536 MiB never gave a sample there. Outside a container it
  could, and no longer does.
- **One thread per query.** Eight threads in one session took 20 seconds, and
  the rows of an unordered view then differed from run to run, so an unchanged
  catalog would look changed.
- **No sample of an earlier run is reused.** It could hold a value that a new
  tag masks.

The job's own time is recorded in four steps of kind `lineage`: `read catalog
graph`, `read model samples`, `prepare catalog` and `replace catalog`. dbt, the
embeddings and the quality score record steps of their own. The
samples step's `detail` says how many models were to be read, how many were, how
many gave no sample, and the slowest five by name in milliseconds, which the
worker measures itself. It is `skipped`, with the error's class, when the read
failed and the catalog went on without samples.

This stops being right when a sample no longer runs its model's view, such as
when the build stores it.

### A BigQuery sample bills no scan

Decided 27 December 2026. BigQuery bills every byte of the columns a query names,
and `limit 50` does not lower that on a table without clustering. The queries that
DuckDB runs for a preview and a profile would bill about $0.007 each for 12 columns
of 10 million rows, so 200 such models a day come to about $82 a month. A profile
looks at 10,000 rows, so almost all of that is waste.

- **A mart is read from the copy DuckDB serves.** BigQuery is not asked.
- **A stored table's first rows come from `tabledata.list`,** which is free and runs no
  job. Raw tables are read the same way.
- **A view of one stored table runs over that table's first rows.** They are loaded into
  a small table, which is free, and the view's SQL reads it in the place of its own
  table. The table is in the served run's dataset, is dropped after the one query, and
  expires after an hour if the runner stops first. The query's `maximum_bytes_billed` is
  BigQuery's least amount, 10 MiB: were the replacement wrong, BigQuery refuses the
  query. Sending the rows as a query parameter needs no table, but Google keeps a job's
  parameters in its job history, which people without a right to the data may read.
- **Over a part of the table only a short list of queries runs** (`right_on_a_part`):
  pick, rename, change and filter a row by its own values, and keep the first row of each
  key. A count, a rank, a top ten or a look for another row would be wrong there. The
  first row of a key is a row of the table, though perhaps not its newest. A filter after
  it is refused: it can drop the newest row of a key, a deleted customer say, where the
  part holds an older one that passes. The list says
  what is allowed and not what is refused, because the first draft did the other and let
  several wrong kinds through.
- **No row of a part is no sample.** The screen would call it an empty model.
- **The view has to be the one that was proven.** The catalog proves a model by its
  compiled SQL, and a build of part of the project leaves older views in place. The
  relation carries a digest of that SQL and of each view it reads, since BigQuery runs
  those too. A model that is a table now must be one in BigQuery as well. If one differs
  there is no sample. A model with some thirty views behind it has none either, since
  the catalog's row cannot hold the list. The content of a stored table that a build left
  out has no such check, on DuckDB neither: after a change of its columns or tags,
  build it.
- **A `STRUCT` is never shown.** BigQuery lists its fields as columns of their own, and
  one of them can be hidden or tagged where the column around it is not.
- **Any other view has no sample until an administrator allows it,** with the profiling
  limits that Settings already had: the most one profile reads, and the most a day. They
  are 0 until saved. A free dry run says what the query reads, and that plus 10 MiB for
  each table is the most it may bill.
- **DuckDB makes the preview and the profile from the rows,** in the child process that
  does so for a DuckDB project, with file access off. One set of queries decides what a
  profile says, whatever built the table.
- **What bounds it.** 3 MiB of text a sample, 10,000 rows for a profile, 1,000 rows of a
  view's table for a preview, 30 seconds a request, and no new sample after 120 seconds.
- **The day's allowance** is charged 10 MiB for a view over a sample, and what the query
  may bill for a view that is read whole.

A sample is not kept when a table is unchanged. It is free to read again, and an old one
could hold a value that a new tag masks (see above).

This stops being right when Google bills `tabledata.list`, or when BigQuery reads the
first rows of a view without scanning its table.

### Policy tags decide preview, profile and test details per reader

Decided 29 November 2026 (task 4A of the column policy tags spec, decision 5).
A column's policy tags, not the dbt `pii` flag, decide what the model preview,
the model profile and a dbt test's details show each reader. The API decides
the tags of the columns an answer would show, once per request through
Cerbos, and records the result in `audit_event` as `unmasked` and `masked`.
Stored rows and statistics are never masked: each read renders them.

- **Preview.** A column whose tags the reader may unmask shows real values. A
  masked column shows the server-computed mask, with `masked_fields` listing
  field, tag and mask as a query answer does. A `deny` mask, a tag in
  `policy_tags_unfit`, a tag with no `policy_tag` node, a hidden column and a
  column the catalog holds no node for stay out (wave 4 fix, 29 November).
- **Profile.** A column with any tag the reader may not unmask shows only its
  null, non-null and distinct counts and `statistics_suppressed`. A column the
  preview keeps out is left out of the profile too, even of one stored before.
  A reader who may unmask every tag sees all of it.
- **Test details.** A test that reads a tagged column shows status only unless
  the reader may unmask every tag on it. Model-level flags and argument-name
  checks are unchanged.
- **The `pii` flag.** `meta: {pii: true}` is the `pii` tag only in a project
  that declares `pii`, where the catalog sync lists it under `policy_tags`. A
  flag with no such tag keeps today's withholding.

- **Capture.** The runner stores a tagged column's real values in the preview
  and the profile, because one stored result serves every reader and the API
  masks it per reader. It leaves a column out when a tag has `mask: deny`, when
  any tag is in `policy_tags_unfit`, when a tag has no `policy_tag` node, when
  `pii: true` has no `pii` tag standing for it, and when the column is hidden.
  `catalog/model_preview.py` decides the preview and demo-profile columns, and
  `DECLARATIONS` in `jobs/model_profiles.py` rechecks them when a profile runs.

This stops being right when a stored preview or profile can be read by anything
other than the API, or when a warehouse-native policy layer decides who reads a
column.

## The policy tags tracer stays outside the shared SQL resolver

Decided 30 November 2026, at the merge of access by domain into the policy
tags phase. Access by domain added `project/sql_reads.py`, the one resolver of
what a SQL text reads, which the domains check, the api build stage and the
runner's dataset authority share. The policy tags lineage tracer
(`project/column_tags.py`) keeps its own sqlglot walk for now, because it
traces columns, not relations, and folding it in would change a security
check in the last round before the phase's pull request.

Folding the tracer into `sql_reads.py` is a follow-up: one list of table
functions that read nothing and one list of refused functions, shared by both.

This stops being right when either walk changes how it treats a table
function or a scope: change both, or fold them first.
