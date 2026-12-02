---
title: Metrics Book for agents
description: For the coding agent that builds and runs a project. Read the rules first, use JSON everywhere, and let the checks say what would pass.
---

## Read the project's rules first

`AGENTS.md` names the standard to read for each kind of work, and `mb skills sync` installs the pinned skills for each area. Claude Code, Codex and Cursor each get their settings.

- [Built for agents](/docs/concepts/built-for-agents/)
- [Standards](/docs/reference/standards/)

## Use JSON on every command

Every command takes `--json` and returns one JSON document, with what changed and every measured number. Only `mb secrets set` with a terminal attached ever prompts. Exit codes are 0 (done), 1 (refused or a check failed) and 2 (used wrongly).

- [Commands](/docs/reference/cli/commands/)
- [Output](/docs/reference/cli/output/)

## Fix a refusal from its suggestion

A refusal carries a stable `code`, the `field`, the measured value, the rule and a `suggestion` that would pass. Fix the file and run `mb check --only NAME` again.

- [Refusal codes](/docs/reference/cli/refusal-codes/)
- [API refusal codes](/docs/reference/api/refusal-codes/)

## Check every change before it merges

`mb check` runs every check of each area a change touches. Once it passes, open the pull request. A person merges.

- [Project conventions](/docs/guides/conventions/)

## Answer questions over MCP

The connector runs as the signed-in person and returns the governed metrics, with each metric's definition first.

- [Connect through MCP](/docs/guides/connecting-mcp/)

## Read these docs as Markdown

[`/docs/llms.txt`](/docs/llms.txt) lists every page in sidebar order, and [`/docs/llms-full.txt`](/docs/llms-full.txt) holds them all in one file. Every page has a Markdown copy at its address with `.md` on the end, such as [`/docs/quickstart.md`](/docs/quickstart.md).
