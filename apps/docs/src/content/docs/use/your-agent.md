---
title: Connect Claude or ChatGPT
description: Connect your AI assistant once, then ask about the numbers in your own words.
screens: ["/settings/connections", "/settings"]
order: 2
section: start
jobs: [{ title: Connect Claude or ChatGPT, line: Add this setup to your agent in a few clicks., section: Connect in a few clicks }]
---

## Connect in a few clicks

Open [My connected apps](app:/settings/connections) in Settings. "Connect an app" shows the steps for each app, Claude and ChatGPT below and others too, with the address to copy. Home links there too until you have connected one.

Every AI assistant connects the same way: you paste the workspace's MCP URL, sign in to Metrics Book in your browser, and press Allow.

### Claude

On claude.ai, in Claude Desktop or in Cowork:

1. Open Customize, then Connectors. Press +, then Add custom connector.
2. Paste the MCP URL and press Continue.
3. Keep the name and the detected sign-in method, OAuth, with the OAuth client Claude chose. Press Add.
4. Press Connect. Sign in to Metrics Book, check the app's name and press Allow.

On a Team or Enterprise plan, an owner adds the connector once: Organization settings, Connectors, Add, Custom, then Web, and the same steps from the URL on. Everyone else finds it under Customize, Connectors and presses Connect.

### ChatGPT

Custom connectors work in ChatGPT Business, Enterprise and Edu, on the web. An admin may need to let you create plugins first.

1. Open Plugins, press + and choose to add a custom server.
2. Name it Metrics Book and paste the MCP URL as the Server URL under Connection.
3. Choose OAuth for authentication, tick "I understand and want to continue" and press Create as a plugin.
4. Install the plugin. Sign in to Metrics Book, check the app's name and press Allow.
5. In a chat, type @ and choose Metrics Book.

## Staying connected

The app stays connected for up to 30 days and renews its own sign-in. Signing out of Metrics Book in your browser does not disconnect it. It asks you to reconnect after 30 days, after you press Sign out everywhere, or after an admin changes your access or ends the connection. Then press Reconnect and sign in again.

## Your agent sees only what you may see

The agent asks as you. It reads the metrics, dimensions and data your roles let you read, and nothing else. A number hidden from you is hidden from it too.

It reads each metric's definition before it answers, so it uses the same numbers as your data apps.

## Ask in your own words

Ask what you would ask a colleague. [Ask your agent about the numbers](/docs/use/ask-your-agent/) shows what it can do.

## See and end its access

What an assistant wants to change waits for you under Alerts. You see what it does and approve or decline it, and the assistant cannot do either.

"My connected apps" lists every app you allowed, with its permissions, when it last asked and when its access ends. "Disconnect" ends it at once.
