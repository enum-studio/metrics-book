# Let projects set naming and SQL style

Projects set style in optional `conventions.yml`, format 1.
The design is in `docs/specs/2026-11-18-project-conventions.md`, approved 18 November 2026.

## Use typed keys in one file

Named literal values drive checks, formatting and generated agent guidance.
Raw tool configuration, regular expressions and plugins are refused because
they could execute project code or hang a check.
Omitted settings keep the defaults; projects without the file need no migration.
Removing a rule id or narrowing its values requires a major version and an
`mb upgrade` migration with its test.

Stops being right when projects regularly need settings that each require a
core release. Revisit the typed surface before offering arbitrary tool config.

## Keep templates and core macros on the defaults

Exact template lock entries and the two managed core macros retain default
checks and formatting. New project files and copied template items use the house
style. This preserves template removal and byte-for-byte managed macro checks.

Stops being right when most projects with a house style want templates in it.
Then installation needs a reviewed rename step for keys, labels and links.

## Keep layer folders and the model name shape

Publish, catalog, sync, schema generation and web readers use layer folders
and package names. Style changes cannot change their meaning.
An exact model prefix exception still requires the layer's tests and contracts.

Stops being right when readers use explicit layer and package properties in
dbt metadata instead of folders and the name shape.

## Generate an overlay and add project standards

`.metrics_book/conventions.md` records explicit style overrides and exceptions.
Core standards remain managed because they also carry safety rules.
Extra standards are labelled project content; their prose is not technically
prevented from contradicting core guidance. Review and agent conduct remain controls.

Stops being right when standards split into replaceable style and protected
safety guidance. Until then, project standards add context alongside the core.

## Let projects shape the documentation the quality score counts

An optional `documentation:` key sets one template per resource type: sections
a project adds, core sections it tightens or turns off, each a typed literal
(`docs/specs/2026-11-30-quality-score.md`, Q2). A required section cannot be
turned off, because `mb check` already requires it. A metric section the
project adds is allowed in descriptions after the core optional ones. A data block
on a page is a type of its own, `block`; why it asks only for the question is in
`docs/decisions/pages.md` ("A block says what it answers, in the page file").

Stops being right when projects need a section whose presence depends on more
than one tag or on the text of another section. Then add a typed condition,
never an expression.
