---
title: Connect Claude, ChatGPT or the CLI
description: Connect your AI assistant or the command line once, then ask about the numbers in your own words.
screens: ["/settings/connections", "/settings"]
order: 2
---

## Connect in a few clicks

Open [My connected apps](app:/settings/connections) in Settings. "Connect an app" shows the steps for each app, with the address to copy. Home links there too until you have connected one.

Every AI assistant connects the same way: you paste the workspace's MCP URL, sign in to Metrics Book in your browser, and press Allow.

### Claude

On claude.ai, in Claude Desktop or in Cowork:

1. Open Customize, then Connectors. Press +, then Add custom connector.
2. Paste the MCP URL and press Continue.
3. Keep the name and the detected sign-in method, OAuth, with the OAuth client Claude chose. Press Add.
4. Press Connect. Sign in to Metrics Book, check the app's name and press Allow.

On a Team or Enterprise plan, an owner adds the connector once: Organization settings, Connectors, Add, Custom, then Web, and the same steps from the URL on. Everyone else finds it under Customize, Connectors and presses Connect.

### ChatGPT

Custom MCP servers work in ChatGPT Business, Enterprise and Edu, on the web. An admin may need to let you create plugins first.

1. Open Plugins, press +, then Add custom MCP server.
2. Name it Metrics Book and paste the MCP URL as the Server URL under Connection.
3. Choose OAuth for authentication, tick "I understand and want to continue" and press Create as a plugin.
4. Install the plugin. Sign in to Metrics Book, check the app's name and press Allow.
5. In a chat, type @ and choose Metrics Book.

### Claude Code, Codex and Cursor

- **Claude Code:** run `claude mcp add --transport http metrics-book MCP_URL`, with the MCP URL in place of MCP_URL. In Claude Code, type `/mcp`, choose metrics-book and press Authenticate.
- **Codex:** run `codex mcp add metrics-book --url MCP_URL`, then `codex mcp login metrics-book`.
- **Cursor:** in Cursor Settings, open MCP and add a server with the MCP URL as its `url`. Press Connect beside it.

Each one opens your browser to sign in to Metrics Book and press Allow.

### The command line

The Metrics Book CLI signs in with a code instead:

1. Install it once: `uv tool install metrics-book`.
2. Run `mb login --url WORKSPACE_URL --web`, with your workspace's address in place of WORKSPACE_URL. Your browser opens a page with a code. Check that it matches the code in your terminal, and approve.

If a command later says your sign-in has ended, run `mb login` again.

## Staying connected

The app stays connected for up to 30 days and renews its own sign-in. Signing out of Metrics Book in your browser does not disconnect it. It asks you to reconnect after 30 days, after you press Sign out everywhere, or after an admin changes your access or ends the connection. Then press Reconnect and sign in again.

## Your agent sees only what you may see

The agent asks as you. It reads the metrics, dimensions and data your roles let you read, and nothing else. A number hidden from you is hidden from it too.

It reads each metric's definition before it answers, so it uses the same numbers as your dashboards.

## Ask in your own words

Ask what you would ask a colleague, such as "why did net sales drop last week?". A key copied from the Metrics Book's "Copy key" names a metric exactly.

## See and end its access

"My connected apps" lists every app you allowed, with its permissions, when it last asked and when its access ends. "Disconnect" ends it at once.
