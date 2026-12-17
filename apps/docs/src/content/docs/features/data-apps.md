---
title: Data apps
description: A data app is a small app built around one team's job, on your governed metrics. It answers a question, helps a decision and leads to an action. Build it as a page or as an HTML file.
---

## Start from a job, not a chart

A dashboard shows numbers and leaves the rest to the reader. A data app starts from the job. A buyer asks which products run out first, decides how many weeks of stock to hold, and saves what to order.

A page writes those three down in its `about`: the question, the decision and the action. `mb check` warns about a page that leaves one out.

## Pick the kind that fits

| You need it to | Use |
|---|---|
| Read governed metrics, with each reader's own access | Either |
| Answer what-if questions | Either |
| Save notes and decisions | Either |
| Open another page, such as one order | Either |
| Export to PDF and PowerPoint | A page |
| Lay out the whole screen its own way | An HTML app |

A page is a YAML file in `pages/`, made of built-in blocks and custom blocks in JavaScript. A custom block can work like a small tool, such as a planner whose numbers move as you change an input. It saves through [actions you declare](/docs/guides/pages/#let-a-reader-act-on-a-row).

An HTML app is one HTML file in `semantic/apps/`. It lays out the whole screen. It [saves, reads back and opens what it declares](/docs/guides/pages/#save-and-open-from-an-html-app), with the same access check and audit as a page.

Start with a page. Choose an HTML app when the layout is the point, such as a work queue with one record beside it. An HTML app exports to no PDF or PowerPoint.

## Ship either one like any definition

- Your agent writes it, `mb check` tests it and it goes live when you merge.
- It asks for metrics by name, never for tables, so every number keeps its one definition.
- Opening it never grants data. Every query passes the same access check, so a reader sees only what their roles may query.

## Learn more

- [Data apps on metricsbook.io](https://metricsbook.io/read/data-apps/)
- [Pages](/docs/features/dashboards/), and how to [build one](/docs/guides/pages/)
- [Build an HTML app](/docs/guides/pages/#build-a-custom-html-report)
- [Interactions in an HTML app](/docs/concepts/report-interactions/)
