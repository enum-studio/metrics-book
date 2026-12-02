---
title: Connect through MCP
description: Connect Claude, Codex, Cursor or ChatGPT to the governed metrics with OAuth.
---

Give your MCP client the connector URL of your Metrics Book deployment, such as `https://metrics.example.com/api/mcp`. The connector uses Streamable HTTP and OAuth. Each tool runs with the signed-in person's current roles.

You need a running deployment, a sign-in provider and a database assignment managed by an admin through People or `mb access`. For local work, use the connector URL returned by `mb dev up --json`. A remote hosted client needs a URL it can reach; a loopback address on your laptop is not reachable from its servers.

## Connect your client

| Client  | Connection to configure                                                                   |
| ------- | ----------------------------------------------------------------------------------------- |
| Claude  | Add a remote MCP connector with your deployment's connector URL and OAuth.                |
| Codex   | Add an HTTP MCP server with that URL, then complete the client's OAuth sign-in.           |
| Cursor  | Add a remote MCP server with that URL, then complete OAuth sign-in.                       |
| ChatGPT | Where your workspace enables custom MCP apps, add the URL as a remote MCP app with OAuth. |

Client settings and availability depend on the client and workspace. The server URL and OAuth contract are the same for all four. A client must support Streamable HTTP, OAuth discovery, PKCE S256 and the resource parameter. Metrics Book supports Client ID Metadata Documents and dynamic registration as a fallback.

1. Open the connection in your client and follow its sign-in link.
2. Sign in through your organisation's provider.
3. Check the consent screen's person, client name, redirect host and scopes. Press Allow only for the connection you intended.
4. Ask the agent to search for a business term, inspect its metric and dataset, then query it.

Registration alone grants nothing. Access tokens last one hour and are bound to this connector. A REST API token cannot be reused here. Refresh tokens rotate when used.

## Ask for a number

For example: "Find net sales, explain what it includes, and show it by month. Check the dataset before writing the query."

The agent should use `search`, then `get_metric` and `get_dataset`, then `query`. `get_term` explains business terms. `trace_lineage` follows sources. `list_reports` and `get_report` find existing reports. `list_labels` and `get_label` show how the project groups its resources. The [API and MCP reference](/docs/reference/api-and-mcp/) lists every tool and today's query answer.

The connector reads and queries. To change a metric, term, report or policy, edit project files in git and review the change in a pull request.

## When a connection fails

- If sign-in is refused, check the assignment with the administrator. The provider must prove the address, domain or group the rule matches.
- If a dataset looks missing, check its spelling and your roles with the administrator. Hidden and missing datasets give the same answer.
- If the client cannot discover OAuth, confirm that it uses the full connector URL and supports the contract above.
- If the deployment cannot decide or record a request, it refuses the request. Retry after the service recovers.

An administrator can inspect and revoke connections with `mb connections list --json` and `mb connections revoke ID --json`. These require a person's administrative permission. [Service accounts](/docs/guides/service-accounts/) are for unattended callers.
