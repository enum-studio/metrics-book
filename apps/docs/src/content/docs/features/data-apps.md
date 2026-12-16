---
title: Data apps
description: A data app is an HTML file in your project that asks for governed metrics by name. Your agent writes it, mb check compiles every query, and each reader opens it with their own access.
---

## Build a tool the blocks do not cover

A Page is a YAML file of built-in blocks. A data app is free-form HTML for a tool those blocks do not cover, such as a flash report or a planner. It asks for metrics, never for tables.

## Ship it like any definition

- An app lives in `semantic/apps/`, listed and owned in its folder's `_meta.yaml`.
- `mb check` compiles every query it makes before it ships, and `mb reports preview` downloads its stored preview picture.
- `mb skills sync` installs anfra's build-data-app skill, and `mb help reports` gives the rules that are ours.
- Opening an app never grants data. Every query passes the same dataset check, so a reader sees only what their roles may query.

## Learn more

- [Data apps on metricsbook.io](https://metricsbook.io/read/data-apps/)
- [Report interactions](/docs/concepts/report-interactions/)
- [Build a custom HTML report](/docs/guides/pages/#build-a-custom-html-report)
