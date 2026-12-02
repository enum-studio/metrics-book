---
title: Notes
description: A note sits on a metric's chart at the days it explains. People see it on every trend of the metric, and agents read it with the metric's values.
---

## Explain why a number moved

A note sits beside the number and does not change it. It shows on every trend of the metric, and agents read it with the metric's values over MCP. When its type allows it, a note can cover one value only, such as a channel or a shipping country.

## Write a note as yourself

- `records/annotation.yml` names the roles that may write a note. In the sample project that is admin and sales_viewer.
- Each note is written with the person's own sign-in, checked by Cerbos and logged. The connector reads notes and writes none.
- An edit adds a version, and `mb records history` lists them.

## Learn more

- [Notes on metricsbook.io](https://metricsbook.io/plan/notes/)
- [`mb records`](/docs/reference/cli/commands/#records)
