# Models and their descriptions

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you add or change a dbt model, a model's description or a package pin, or turn a list, JSON value or struct into rows.

The semantic layer has five dimension types: `text`, `number`, `date`,
`datetime` and `truefalse`. A list, a JSON value or a struct that a number
needs becomes rows and typed columns in dbt before the mart:
- dlt loads nested data as JSON: every source sets `max_table_nesting=0`;
- a list of records: a staging model per list unnests it with
  `unnest_json_array` (it fails on JSON that is not an array), and
  `json_value_text` gives each scalar key as text to cast
  (`transform/macros/json_values.sql`, the core's: `mb upgrade` rewrites it,
  so put your own macros in another file under another name);
- a child row's key: the parent key plus `element_position`, or the
  element's own id when it has one;
- an object: each needed key becomes a typed column through `json_value_text`;
- a list of plain values: a model with one row per parent and value.

No AML field points at a list or JSON column. `.metrics_book/standards/modeling.md`
(Lists, JSON and structs) has the cases and examples.

For models:

- A mart keeps the top and the bottom as columns, never only the result of a ratio over many rows:
  the metric divides their totals, and `mb check` cannot see a rate a model worked out. A rate one
  row is valued at (VAT, an exchange rate, an expected return rate) is a column like any other.
- A model goes in `transform/models/<package>/<layer>/` (`staging`,
  `intermediate`, `marts`). Its schema is the layer's name, from
  `transform/macros/generate_schema_name.sql`. Its materialization is set in
  the layer's yml, as `.metrics_book/standards/sql.md` (Layers) shows: an
  `anchors:` block at the top and `config: *layer` on each model.
- On `duckdb` a mart is a table of a DuckLake beside the build file:
  `generate_database_name` puts each `marts/` model in the database `lake`.
  A mart is `table`, or `incremental` like any model. A large fact sets
  `sorted_by` its date, and `partitioned_by` its day or month only when it is
  large. `mb marts layout` reports each mart's files and median file size;
  `mb check` refuses a mart past `marts.max_files` or with many small files,
  limits set in `conventions.yml`. Rules:
  `.metrics_book/standards/performance.md`.
- Each folder that holds a model, at any depth, describes itself in a
  `README.md` in the folder: a `# <folder>` heading, then one paragraph,
  under 300 characters, on what the folder holds and what reads it. dbt has
  no folder description, and folder `+meta` is copied onto each model. The
  models screen shows that paragraph on the folder's card and the whole
  README, as Markdown without HTML or images, at the top of the folder's
  page. `mb check` warns about a model folder without one
  (`model_folder.no_readme`) and one it cannot use: a link, not UTF-8 or
  over 32 KiB, or in a folder whose name holds a character other than
  letters, digits, `_`, `-` and `.` (`model_folder.readme_unusable`).
  A folder's README is readable by anyone who sees a model at or below it,
  including an anonymous demo visitor where model paths are shown: it holds
  no secret, not even in an HTML comment, which the screen hides but the API
  serves, and does not describe folders some readers may not see.
- A project with syncs must keep the shipped schema macro unchanged and use
  its shipped macro path, without schema naming overrides.
- A template's dbt files are copied into the same folders, below
  `templates/<id>/`, and carry the dbt tag `template:<id>`. They are your
  models: edit them there. `mb templates remove` refuses files you changed.
  The id helper is `transform/macros/adapter_id.sql`, beside the fills file
  `staging_adapters.sql`. Both stay through sample removal and through full
  removal when the fills file holds your own fills or text.

After changing dbt package declarations, run `mb packages lock --dry-run --json`
to preview core Git pins, then `mb packages lock --json` and commit the lock for
fresh review. Packages outside the core pin table need manually reviewed Git
commits first. The command refuses rather than resolving mutable release tags.

`mb check` runs `dbt_dialect` for warehouses that require dialect compilation.

### Describing a model

The first words of a model's description say what one row is. A mart then
answers `**Purpose:**`, `**How it is worked out:**` (numbered steps),
`**Leaves out:**` and `**Known limits:**`, each a label on its own line; an
intermediate model needs the first two, a staging model none. Write for someone
who knows the business and not dbt, take the rules from the SQL and its tests,
and never guess: ask, or leave the section out. The catalog page and the MCP
tools show this text. `mb check` warns with `model_description.only_grain` about
a mart or intermediate model that stops at its grain. The template and examples:
`.metrics_book/standards/sql.md`.
