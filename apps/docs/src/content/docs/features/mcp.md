---
title: MCP
description: Add one URL to Claude, Codex or Cursor. Your agent reads each metric's definition before it queries, and sees only what you may see.
---

## Connect your agent to the governed metrics

The connector works with any client that speaks MCP over Streamable HTTP with OAuth discovery, PKCE S256 and the resource parameter. Each tool runs with the signed-in person's current roles, and Cerbos decides every request before the engine runs.

## Know what it can and cannot do

- A query is AQL against a named dataset. Raw SQL is refused.
- No tool writes or deletes a metric, term, report, policy or pipeline. To change one, your agent edits the project's files and you review the pull request.
- An administrator lists live connections with `mb connections list` and revokes one with `mb connections revoke`.

## Learn more

- [The MCP connector on metricsbook.io](https://metricsbook.io/ask/mcp/)
- [Connect through MCP](/docs/guides/connecting-mcp/)
- [API and MCP](/docs/reference/api-and-mcp/)
