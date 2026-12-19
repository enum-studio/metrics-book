---
title: Notes
description: A note sits on a metric's chart at the days it explains. People see it on every trend of the metric, and agents read it with the metric's values.
---

## Explain why a number moved

A note sits beside the number and does not change it. It shows on every trend of the metric, and agents read it with the metric's values over MCP. When its type allows it, a note can cover one value only, such as a channel or a shipping country.

## Add a note from a trend

A reader who may write notes sees **Add note** under a trend. They pick the day, or a first and last day where the type takes a range, write the note and save. If the page is filtered to one value of a dimension the note's type can narrow by, such as one country, the note is limited to that value unless they untick it. **Edit** and **Hide** appear beside the notes the reader wrote. A reader who may not write notes sees no button.

The button runs the project's `annotation` action, so it needs no script on the page.

## Write a note as yourself

- `records/annotation.yml` names the roles that may write a note. In the sample project that is admin and sales_viewer.
- `actions/add_annotation.yml` names who may run it. Add note on a trend appears only for them.
- Each note is written with the person's own sign-in, checked by Cerbos and logged, whether it comes from a trend or from `mb actions run`. The connector reads notes and writes none.
- An edit adds a version, and `mb records history` lists them.

## See who wrote it

Every note says who wrote it: under a trend, in `mb records list` and `mb records history`, and to an agent that reads it. A signed-in person or service account that may read the note is told the writer's name, and "Someone" stands where there is none to tell. A visitor to a public demo and an export are told no name. A sign-in that has only an email address for a name shows it in your own browser session and in `mb`, and nowhere else.

## Learn more

- [Notes on metricsbook.io](https://metricsbook.io/plan/notes/)
- [`mb records`](/docs/reference/cli/commands/#records)
