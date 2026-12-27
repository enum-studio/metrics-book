---
title: Metric catalog
description: Every metric is defined once, with what it measures, the question it answers and how it is computed. People read the entry in the catalog, and agents get the same text over MCP.
---

## Read what every metric means

Each metric's description is part of its definition, in sections such as Definition, Question and Formula. The metric's page opens with the number, and its Quality tab says how many of the standard sections are written.

## Write the catalog in your project

- A metric's description lives in its dataset's AML file, beside its definition.
- The AML `owner:<team>` tag names the owning team, reviewed in git.
- A metric's business owner is one person, set on its Catalog page or with `mb owners set` and a separate `access:write` grant.

## Learn more

- [The metric catalog on metricsbook.io](https://metricsbook.io/read/catalog/)
- [Document metrics and models](/docs/guides/catalog/)
- [Metrics](/docs/concepts/metrics/)
