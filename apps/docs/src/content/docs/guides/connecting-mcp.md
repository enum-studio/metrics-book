---
title: Connect through MCP
description: Connect Claude, Codex, Cursor or ChatGPT to the governed metrics with OAuth.
---

Give your MCP client the connector URL of your Metrics Book deployment, such as `https://metrics.example.com/api/mcp`. The connector uses Streamable HTTP and OAuth. Each tool runs with the signed-in person's current roles.

You need a running deployment, a sign-in provider and a database assignment managed by an admin through Access or `mb access`. For local work, use the connector URL returned by `mb dev up --json`. A remote hosted client needs a URL it can reach; a loopback address on your laptop is not reachable from its servers.

## Connect your client

People connect from the app: Settings, "My connected apps", "Connect an app" shows each client's steps with the URL to copy, and Home links there until a person has connected one. [Connect Claude, ChatGPT or the CLI](/docs/use/your-agent/) is the same guide.

| Client | Connection to configure |
| --- | --- |
| Claude | Customize, Connectors, +, Add custom connector. Paste the URL, Continue, keep the detected OAuth sign-in and press Add, then Connect. On Team and Enterprise an owner adds it in Organization settings, Connectors, Add, Custom, Web, and members press Connect. Claude's own steps: [Get started with custom connectors using remote MCP](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp). |
| ChatGPT | Business, Enterprise and Edu, on the web: Plugins, +, Add custom MCP server. Paste the URL as the Server URL, choose OAuth, tick the confirmation, Create as a plugin, then install it. An admin may need to allow plugin creation first. OpenAI's own steps: [Connecting custom MCP servers in ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt). |
| Claude Code | `claude mcp add --transport http metrics-book <URL>`, then `/mcp`, metrics-book, Authenticate. |
| Codex | `codex mcp add metrics-book --url <URL>`, then `codex mcp login metrics-book`. |
| Cursor | Add `{"mcpServers": {"metrics-book": {"url": "<URL>"}}}` under Cursor Settings, MCP, then Connect. |

A project that is open without sign-in, such as the [public demo](https://demo.metricsbook.io), needs no sign-in here either. Add the URL and stop there: the connector offers no OAuth, so there is nothing to authenticate and `codex mcp login` has nothing to do.

Client menus change; the server URL and OAuth contract are the same for all of them. A client must support Streamable HTTP, OAuth discovery, PKCE S256 and the resource parameter. Metrics Book supports Client ID Metadata Documents and dynamic registration as a fallback. The command line, `mb login`, signs in with a device code instead.

1. Open the connection in your client and follow its sign-in link.
2. Sign in through your organisation's provider.
3. Check the consent screen's person, client name, redirect host and scopes. Press Allow only for the connection you intended.
4. Under "Your apps", say what it may do in each app: Off, Look, or Look and ask. Every app is Off until you switch it on. An app is listed when your project offers assistants something in it that your roles allow, and your client asked for `apps:use`.
5. Ask the agent to search for a business term, inspect its metric and dataset, then query it.

Registration alone grants nothing. Access tokens last one hour and are bound to this connector. A REST API token cannot be reused here.

## What it may do in your apps

**Look** lets it read what you can see in an app. **Look and ask** also lets it prepare changes, which wait for you to approve. Change it at any time under Settings, "My connected apps". It counts from the assistant's next call. Only you can change it, in your own browser: no assistant can raise its own level. Disconnecting ends the choices too, so an assistant you connect again starts from Off.

A change it asks for waits for you under [Alerts](app:/alerts), and the assistant gives you a link to it. The page says what will change, shows the thing itself as it is now, and has what the assistant wrote apart from the rest. For a note or a target it names which one, with the old text under the new, and it says when something would be deleted. **Approve** does exactly what the page shows. If something changed after the assistant asked, the page says what, and nothing happens until you answer the new page. **Decline** ends it. Each waits for a day, and at most 20 wait at once. Disconnecting the assistant ends what it asked for: connected again, it has to ask again.

Some entries are services outside your company, such as a shop or a shipping company. Where Look sends such a service what the assistant types, a line under its name says so: "Look also sends what the assistant types to The shop." An assistant could put a number it read here into what it types, so switch such a service on only if you are fine with that.

If the page says that approving did not work, read what it says about the connection. "Nothing was approved" means that everything is as it was, except that an app you set lower may already be lower. "The assistant is not connected" means that you connect it again, also if it was connected before. If it may be connected, disconnect it under Settings, "My connected apps".

An assistant that was connected before your project had this keeps reading metrics as before. To give it apps, connect it again.

## Staying connected

The resource metadata lists `offline_access`, and every grant a person gives a connector carries it, so the client gets a refresh token and renews its access token on its own. Refresh tokens rotate when used. A connector added before this needs nothing new: the next time it asks the person to reconnect, its grant carries `offline_access` too.

A connector stays connected for up to 30 days from the sign-in that connected it, whether or not the person is still signed in to the browser. A refresh stops working after those 30 days, when the person disconnects it or presses Sign out everywhere, when an admin revokes the connection, or when no access rule names the person. The client then asks the person to reconnect. Its alert and question writes need no browser sign-in either: they keep working while the connector can refresh. The CLI is different: its sign-in ends with the browser session that approved it, a day at most.

## Ask for a number

For example: "Find net sales, explain what it includes, and show it by month. Check the dataset before writing the query."

A project can keep some things from its people's assistants, also what the person sees in the browser: [limit what assistants may do](/docs/guides/access-policies/#limit-what-assistants-may-do).

The agent should use `search`, then `get_metric` and `get_dataset`, then `query`. `get_term` explains business terms. `trace_lineage` follows sources. `list_reports` and `get_report` find existing reports. `list_labels` and `get_label` show how the project groups its resources. `list_policy_tags` and `get_policy_tag` say which columns are masked, what the person sees instead and who sees the real values. The [API and MCP reference](/docs/reference/api-and-mcp/) lists every tool and today's query answer.

The connector reads and queries. To change a metric, term, report or policy, edit project files in git and review the change in a pull request.

## When a connection fails

- If sign-in is refused, check the assignment with the administrator. The provider must prove the address, domain or group the rule matches.
- If a dataset looks missing, check its spelling and your roles with the administrator. Hidden and missing datasets give the same answer.
- If the client cannot discover OAuth, confirm that it uses the full connector URL and supports the contract above.
- If the deployment cannot decide or record a request, it refuses the request. Retry after the service recovers.

An administrator can inspect and revoke connections with `mb connections list --json` and `mb connections revoke ID --json`. These require a person's administrative permission. [Service accounts](/docs/guides/service-accounts/) are for unattended callers.
