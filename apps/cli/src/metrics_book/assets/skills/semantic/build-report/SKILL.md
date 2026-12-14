---
name: build-report
description: Use when building an anfra Data App over governed metrics, with report metadata, an audience and validated queries.
---

# Build a report

Read the project's AGENTS.md, [naming](.metrics_book/standards/naming.md) and
[TypeScript](.metrics_book/standards/typescript.md).
Read [report interactions](https://metricsbook.io/docs/concepts/report-interactions/).
Use the [AML reference](https://amql.org/docs/reference/aml) and [AQL reference](https://amql.org/docs/reference/aql) for syntax.

1. Answer three questions for the report, then for each chart, table and
   figure on it, naming who reads it:
   - What question does it answer?
   - What decision does it help to make?
   - What action can the reader take based on it?

   Change a block until it has all three answers, or leave it out. That an old
   report showed it, or that the data exists, is not an answer. Two blocks with
   the same answers are one block. For example, refunds by product answers
   "which products come back most?", helps decide which to fix or stop selling,
   and leads to a call to the supplier; a list of new products with only their
   launch dates leads to no action until it also shows their sales.
   Put the answers in the plan you confirm and in the pull request.
2. Inspect existing reports, metrics and dataset relationships. Choose the
   period and breakdowns those answers need. Reuse metrics as defined.
   If a number is missing, define and prove that metric before building the app.
3. Use the anfra skills pinned by `skills.lock.yml`: `build-data-app` for the
   Data App, `write-aql` for queries and `validate-aql` for query checks.
   Run `mb skills sync` if absent. The repository's standards win.
4. Build the HTML Data App in the project's semantic apps directory.
   Query governed metrics, not raw columns or new aggregations that recreate
   their definitions. Dimensions supply filters and breakdowns. Check join
   paths before using a breakdown; period comparisons filter the shared dates
   dimension as the semantic decisions require.
5. List the HTML file exactly once in its nearest _meta.yaml file, with its name,
   owner and explicit audience of existing roles. Preserve template provenance
   for an app derived from the template. Report visibility grants no dataset
   access: check the audience can query every dataset the report uses.
6. Choose each interaction from what the reader wants next: the parts of a
   number, the rows behind it, the rest of the report narrowed, or one
   customer's own page. `mb help reports` has the table, and the limits of the
   report frame. Two that cost time when missed: anfra's "View underlying
   data" menu item is not loaded here, so list the rows with a second query;
   and images load only from `data:` and `blob:` addresses.
7. Style it with the `design-with-the-kit` skill: `--mb-` tokens only, each
   colour for what it may colour. Follow the report decisions for number
   formatting, chart axes and interactions. Run `mb fmt` to generate its
   palette, font and look blocks.
   Do not put credentials in the app or call anfra directly from outside the
   authenticated report host. Data requests use the API's authorized service.

For a report file named overview.html, add an entry like this to the metadata
in its folder. Use roles already defined by the project.

```yaml
apps:
  overview.html:
    name: Sales overview
    owner: data@example.com
    audience: [viewer]
```

Run every report query on sample data, including filters and empty results.
Check expected totals against the existing metrics and test the intended
audience with allowed and refused access cases. Run `mb check`; report metadata,
palette checks and anfra validation of every query must pass.
Definitions change in git through review.

The ecommerce template ships dashboards as native Pages. For a dashboard
built from blocks, follow [Build Pages](https://metricsbook.io/docs/guides/pages/).
When building an HTML Data App, start from the pinned `build-data-app` skill
and use governed [dataset metrics](../../../datasets/templates/ecommerce/ecommerce_sales.dataset.aml)
in a project with the ecommerce template installed.
