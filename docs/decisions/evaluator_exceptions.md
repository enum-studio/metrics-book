# Evaluator exceptions go in the package's seed

Excuse one model from one dbt_project_evaluator rule through the package's own
exceptions seed, `seeds/dbt_project_evaluator_exceptions.csv`, one row per model
and rule with a comment that gives the reason. Do not raise a threshold, filter
a rule out of the build or disable a rule.

## Why

- The seed is the evaluator's documented route (dbt_project_evaluator 1.4.1,
  `docs/customization/exceptions.md`), so a reader finds it where the package
  says it lives, and an upgrade of the package keeps it working.
- A threshold or a filter excuses every model, including the next one that
  breaks the rule for no reason. A row names the one model and why.
- A CSV has no comments, so a template's rows carry `<template>@<version>` in a
  `template` column. A row is the template's when its label names the template
  at any version: install and upgrade replace all of them, and removal takes them
  out and leaves the project's own rows (rule 9).
- `mb init` writes the seed with a header only and disables the package's empty
  copy in `dbt_project.yml`, because two seeds of one name make dbt fail on a
  duplicate relation. A template install refuses a project that kept it enabled
  and names the `seeds:` block to add.

## When it stops being right

- A pinned evaluator release changes the seed's columns or drops the exceptions
  seed: change the header and `mb upgrade` migrates existing rows.
- The evaluator lets a model carry its own exception in YAML: move rows beside
  the model they excuse, and drop the seed.
- A template needs a rule excused so often that rows outnumber models: fix the
  rule's reading of our layout, as with `fct_model_directories`, not the rows.
