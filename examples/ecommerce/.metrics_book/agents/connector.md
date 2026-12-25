# Reading through the connector

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you answer a question from governed data through MCP: search, query, warnings, pages and reports.

### Read through the connector

Use the authenticated MCP connector at `/api/mcp` to answer from governed
definitions and data. Start with `search` (`query`, optional `kinds`,
`include_templates`, `limit`: 10 by default, at most 50). It returns small
anchors with ids. Read `mode` and `notice`: words-only search may miss a
match by meaning. Include templates when looking for something to reuse.
The kind `page` finds reports by title and by the question they answer. The kind
`entity` finds one partner, store or client by name: `get_page` opens it by its id
without `entity:`. `unsearched` lists what could not be searched by name, so a name
missing there may still exist. The kind `block` is a chart or table a page
already shows: read the page at its `page.path` with `get_page` before you write
a query of your own.

Read details with `get_metric` and `get_term` by search name, alias or id,
and `get_dataset` by dataset name. Use dataset-qualified metric names to
resolve ambiguity. `get_dataset` gives one line for each metric and field. For
the whole text of a field marked `more`, call it again with `fields`, such as
`["orders.channel"]`.
Use `list_personal_alerts` to inspect your active rules. A person can grant the
MCP client `alerts:write` to run `create_personal_alert` or
`remove_personal_alert` for their own account. A personal or team alert may
watch part of a metric with `filters` (up to 5 `{field, values}`, each "is one
of") and check each value of one dimension with `by`. Each field must be in the
metric's `split_by` and readable by the person unmasked; on the CLI use
`--filter model.field=value` and `--by model.field`.
Use `draft_alert_rule` to prepare YAML for a shared metric alert. Pass `name`,
`metric`, `when` and `grain`, plus optional `severity`, `notify` and
`max_messages`. Save the returned draft in the project, run `mb check` and deploy
the reviewed Git change.
Before joining, read the dataset's models, fields and relationships.
`trace_lineage` takes the returned node id, `direction` (`up`, `down`,
`both`), `level` (`table`, `column`) and `depth` (3 by default, at most 10).
Its `hidden_count` means the visible walk is incomplete; it grants no access.

Run `query` with `dataset`, `aql` and an optional row `limit` (1,000 by
default, at most 50,000). Read the first page, `total_rows`, `has_more` and
`warnings` before using the result. Numbers are unchanged. Field warnings name the
`field` and `metric` and carry a `suggestion`. `filter_not_applied`: the field
does not reach the metric. `filter_applied_through_relationship`: it reaches only across a
fan-out, so it keeps whole key values, and `relationship` names where.
`breakdown_not_applied`: the field does not split the metric. `repeated_total` also
flags a constant measure under a varying dimension. Pages default
to 100 rows, at most 1,000, and MCP also cuts them at 2 MiB serialized.
When you need every row, download `csv_url` into your workspace and work from
the file. The MCP URL is absolute and is a bearer link to one result for
15 minutes. Keep it out of transcripts, logs and other tools. Stored results
expire after 24 hours and may be evicted earlier. `get_query_page` takes
`result_id`, optional `cursor`, `page_size` and `sort`; it reads the stored
result without running anfra again and returns a fresh link. Keep the same
sort with a cursor. Use `list_reports` and
`get_report` (`path`, including `.html`) to find existing answers.
Report access grants no dataset access. Hidden details look like missing
details. Definitions change in git, through review; the connector reads and
queries them. REST offers the same services under `/api/v1`.
`warnings_incomplete` means the dataset's relationships were still being read: repeat
the query to receive them. No warning does not prove every part of a composite was filtered.
On the August 2026 sample data, CM3 filtered to web reads 645.5449, while each channel subtracts
all 4,981.04 of marketing spend. This remains a known limit.
`warnings_not_checked` means repeating will not help. If it names measures, ask for each in a query of its own. Otherwise only dataset metrics
requested by name are checked, and not at all with `with_relationships`, `of_all`,
`of_all_except`, explore-level `relationships`, `select` or `where`. Missing dependency definitions,
reaggregation, queries over 64 KiB and breakdowns with two or more fields are also not checked.
Filter clauses are checked only when each names one distinct field. Comma-separated
clauses and same-field `and` are checked; multi-field `and` or `or`, spaced dots,
unknown field words, structured aggregate filters and multiple explores are not.
A metric definition the api cannot read (`keep_grains`, `dimensionalize`,
`of_all` of a whole model) settles as not checked. So does a field that could
reach the metric only through a `many_to_many` join, or one that reaches another
metric of the query where the two switch different joins beside such a join. An expression
such as `x: some_metric * 1` is not covered; select the named metric directly.
`measures_not_together` refuses measures that one query would answer wrong: they
count the same thing by different joins, or the breakdown does not split one of
them, as ad spend by order. Send the queries its `suggestion` lists and join
their rows.

`mb check` and `mb build` refuse a missing or unowned `.github/CODEOWNERS`
and placeholder owners. Add rules for `/secrets/`, `/secrets.yml` and
`/.github/CODEOWNERS` with your operator's real GitHub handle or team.
`mb init --code-owner <your-github-handle>` sets the owner for a new project.
Require code owner review on main. Review controls who may
write encrypted values; ciphertext does not reveal which value changed.
Set or generate credentials only on a reviewed commit. A file writer can know
its data key and read later updates encrypted with that key.
Changes to `sops.age` recipients or `enc` need explicit review, including a new
file, a key update or a rotation.
