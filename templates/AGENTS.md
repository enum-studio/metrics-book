# templates

A template is a complete, working slice of a setup to copy from: the
pipelines, models, metrics, terms, pages and access of one kind of
business, with sample data. Agents copy its patterns, its names and its
descriptions, so everything here must be the best example of the standards
it shows. Only `ecommerce` ships in v1.

```
templates/ecommerce/
  template.yml   id, version, what it holds, the files of each part
  GUIDE.md       how this template defines things, for an agent writing similar ones
  sample_data/   the dlt source sample_ecommerce, generated in-process, no network
  transform/     the dbt project: base packages, the e-commerce marts
  semantic/      AML models, datasets, metrics, dimensions tagged term and area cards
  shell.yml      grouped page navigation and shared filters
  pages/         data app, entity and reading pages
  actions/       declared record writes
  records/       entity notes and metric follow-ups
  alerts/        governed alert rules
  terms/         term files, for concepts with no dimension
  access/        an example policy and assignment
  look/          the sample shop's brand, which install leaves out
```

The library ships inside the CLI package, so a project installs the
template that matches its pinned core version.

For AML and AQL syntax, use the [AML reference](https://amql.org/docs/reference/aml) and [AQL reference](https://amql.org/docs/reference/aql).

## Rules here

- **AML uses plain Model and Dataset blocks.** `aml_form_unsupported` refuses
  other forms and `RelationshipConfig`, because the catalog cannot read them.
  Use `relationship(...)`.
- **Sample data is called sample data**, never demo data, and is never
  mistaken for an organisation's own. Every sample-data dataset's label
  starts "Sample data:".
- **A template is labelled everywhere it is copied**:
  `@tag('template:ecommerce@1')` in AML, `template: ecommerce@1` in term
  frontmatter and `_meta.yaml`, the dbt tag `template:ecommerce`.
- **`examples/ecommerce` carries every change.** After changing a file here,
  run `mb templates install ecommerce` in `examples/ecommerce`: it copies each
  changed file the example has not edited and updates `templates.lock.yml`.
  `mb templates install ecommerce --check` exits 1 while they differ.
- **Goals needs a plan for the year it is.** `/goals` reads the plan of today's
  year and is empty without one. Ship the next year's `goals/<year>.yml` and
  `goals/<year>/marketing.yml` in a release before that year begins.
- **The look is put on, not installed.** `mb templates look ecommerce` writes
  `look/` into a project. After changing a file there, copy the same change to
  `examples/ecommerce`; a test compares the two.
- **Removing a template leaves a project that passes `mb check --all`.** A
  test proves it after `mb templates remove ecommerce` (the `mb templates`
  commands arrive in Phase 3).
- **Template SQL is portable.** It uses dbt's cross-database macros and no
  DuckDB-only function (`docs/standards/sql.md`, Portable SQL). No static
  check refuses one: `mb check --e2e` builds `examples/ecommerce`, the
  templates included, on `duckdb`, and
  `apps/cli/tests/templates/test_portable_sql.py` compiles them for every type.
- **Every name follows the standards**, because agents copy them:
  metrics and dimensions (`docs/standards/naming.md`), models and columns
  (`docs/standards/sql.md`), the source (`docs/standards/pipelines.md`).
  The standards cite the template's names as examples; a rename here
  updates the standard that cites it in the same change.
- **The raw contract is `docs/design/sample_data.md`.** The generator, the
  anfra probe and the dbt models build against it. Change it only together
  with all three.

Each part has its own `AGENTS.md` where it needs one:
`ecommerce/transform/` (dbt) and `ecommerce/sample_data/` (dlt).
