---
title: Build your own frontend
description: Serve the web app whole, turn off sections, or replace it with a frontend of your own that reads the same governed contract.
---

Metrics Book runs headless. The web app is one client of the API, and a project can serve it, turn off sections of it, or turn it off and bring its own frontend. Access does not change: Cerbos, row rules, masking and audit run in the API, so every frontend sees exactly what its credential may see. Today a custom frontend calls as a service account, so it shows every viewer what that account may see.

## Three layers

Each layer is built only from the one below it. Stop at the layer you need.

| Layer           | What it is                                                  | Who stops here                           |
| --------------- | ----------------------------------------------------------- | ---------------------------------------- |
| Contract        | `/api/v1` and its OpenAPI document, plus the MCP connector  | Any stack: raw HTTP, Python, an agent    |
| Building blocks | The typed client, the brand tokens and the kit's components | Your own screens, with our types or look |
| Reference app   | The web app                                                 | The finished product, whole or in part   |

## Choose what the web app serves

Edit the `ui` block in `shell.yml`, or let `mb shell` edit it. Both run the same checks before anything is written.

```sh
mb shell ui off                      # no web app screens at all
mb shell sections off goals admin    # serve everything except these
mb shell sections on goals
mb shell links set metric "https://portal.example.com/metrics/{dataset}/{name}"
mb shell links set question --none   # no link at all
mb shell links unset metric
```

Every command takes `--dry-run`, which shows the change as a diff, and `--json`. The sections are `home`, `catalog`, `search`, `inbox`, `goals`, `saved`, `questions`, `reports`, `pages`, `book`, `settings` and `admin`. The [Pages guide](/docs/guides/pages/#choose-what-the-web-app-serves) shows the YAML and lists the link kinds and their placeholders.

A section that is off is not served: its screen paths answer as a path that does not exist: 404 when signed in, 401 when signed out. Sign-in, consent, device approval, `/brand`, `/docs` and every `/api` route are always served, so MCP and the CLI still sign in when no screen is served. Turning a section off changes no access. Who may call a route is still decided by `access/` and Cerbos.

`mb check` refuses a section or link kind it does not know and suggests the nearest name. It refuses a template that is not one absolute `https` URL with a plain host: no user name or password, no fragment, no spaces or control characters, none of `` ( ) [ ] < > " ' \ | ` ^ `` (square brackets only around an IPv6 host), no placeholder outside the path or query, and exactly its kind's placeholders, each written bare as `{name}`. It does not refuse sidebar groups or home metrics that name an off section: those are navigation data your frontend can read from `GET /api/v1/shell`, which returns the compiled `ui` block beside them.

## Links follow your choice

Alerts, notifications, the inbox and answers carry links to resources. Each link resolves in this order:

1. Our screen, while the resource's section is on.
2. Your template for that kind, while the section is off.
3. No link, when no template exists or the template is `null`.

So `link` can be `null`. Every answer that has a `link` also has `link_target: {kind, key}`, where `key` holds the kind's placeholders, such as `{dataset, name}` for a metric. Build your own link from the target when you need one. Email and Slack messages carry only a link the project declared.

## Read the contract

A running stack serves its own contract. Both routes need any credential; a signed-out caller gets 401.

| Route                           | Returns                                                   |
| ------------------------------- | --------------------------------------------------------- |
| `GET /api/v1/openapi.json`      | The OpenAPI document of the version that is running       |
| `GET /api/v1/brand.schema.json` | The JSON schema of `/brand/brand.json`, the brand as data |

Generate a typed client from the first. Use the second to check what `/brand/brand.json` holds. Before 1.0 the contract can change in any release, and the release notes list every removed or changed operation.

## Sign in as a service account today

A frontend that runs on a server of its own authenticates as a [service account](/docs/guides/service-accounts/). Declare it in `access/service_accounts.yml`, create its key, and call `/api/v1` with the token the key earns. The [API reference](/docs/reference/api-and-mcp/#credentials-and-refusals) lists the credential kinds.

No cross-origin browser calls are served. The web app's session cookie works on the stack's own origin only, so a frontend in a browser needs a small server of its own that holds the service account. Apps that sign in each person under their own access, with a declared list of allowed origins, arrive in a later phase.

## Worked example: a portal for the catalog

A project already has a portal that explains its metrics. It keeps the web app for everything else and sends catalog links there.

```sh
mb shell sections off catalog
mb shell links set metric "https://portal.example.com/metrics/{dataset}/{name}"
mb check
```

Without the `metric` template, alerts about metrics would go out with no link. After the deploy, `/catalog` answers 404 and an alert about `orders` points at `https://portal.example.com/metrics/ecommerce_sales/orders`. The portal reads the metric's definition from `GET /api/v1/metrics/{name}` as its service account.

## What a custom frontend can and cannot do

It can query any metric by any dimension the asker may see, with `POST /query`. Answers carry raw values with each column's format and semantic type, so a renderer labels currency, percentages and dates correctly. It can read definitions, terms, lineage, quality, goals, freshness, pages with their block data and records, and it can read the brand as data. It can write what the project declares: actions and records, and a person's own alerts, saved items and follows.

The limits are the same for every frontend, ours included:

- Data comes only through the semantic layer. There is no raw SQL and no warehouse access. A number nobody has modelled gets modelled in dbt or anfra first.
- Access is decided for whoever asks. A service account asks for every viewer, so every viewer sees what that account may see.
- A query returns 1,000 rows by default and at most 50,000, paged. Aggregate before drawing, or use the CSV download for bulk.
- Nothing is pushed. Data changes when the project's jobs run, so poll on that schedule. Metric and page answers carry their freshness.
- Definitions change in git. No route writes a metric, term, report, policy or pipeline.
- `ui` decides only what the web app serves. The API and MCP are never turned off by it.
