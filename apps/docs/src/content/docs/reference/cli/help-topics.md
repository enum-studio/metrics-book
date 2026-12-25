---
title: Help topics
description: Guidance that is not a command, read with mb help.
---

A help topic is guidance that is not a command, such as how to build a report.
It works as `gh help <topic>` does: `mb help` lists the topics, `mb help <topic>`
prints one, and `mb --help` names them under the commands. `--json` gives
`{topic, title, body, links: [{label, url}]}`. An unknown topic is refused with
`usage.unknown_help_topic` and exit 2, and the suggestion lists the topics.

Each topic is a Markdown file in `metrics_book/help_topics/`, shipped with `mb`.
A test fails when this table and that folder differ.

| Topic | Title |
|---|---|
| `actions` | What an action does, and what it may call |
| `apps` | Apps with their own backend |
| `aql` | Writing AQL for a Metrics Book project |
| `assistants` | What a person's assistant may do |
| `brand` | Brand colours: one theme for light and dark |
| `components` | Design kit components: the thirteen parts every report is built from |
| `connections` | Connecting an action to an outside service |
| `kit` | Design kit: the tokens every report is written in |
| `layouts` | Shape a page: layouts |
| `mixing` | Numbers from the project beside data from an app |
| `ops` | Operate from recorded evidence |
| `parts` | The parts of the screen a project may choose |
| `preview` | Check a change people see, in a browser |
| `reports` | Building reports and Data Apps |
| `sign_in` | Choosing the sign-in options |
| `styles` | Give pages a look of your own: styles.css |
| `transactions` | Apply project file changes |
| `verify` | Verifying a deployment |
