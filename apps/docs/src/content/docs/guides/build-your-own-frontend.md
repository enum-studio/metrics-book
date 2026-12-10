---
title: Build your own frontend
description: Serve the web app whole, turn off sections, or replace it with a frontend of your own that reads the same governed contract.
---

Metrics Book runs headless. The web app is one client of the API, and a project can serve it, turn off sections of it, or turn it off and bring its own frontend. Access does not change: Cerbos, row rules, masking and audit run in the API, so every frontend sees exactly what its credential may see. A frontend the project declares as an app signs each person in and shows them their own numbers; one that calls as a service account shows every viewer what that account may see.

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

Install the typed client below, or generate your own from the first. Use the second to check what `/brand/brand.json` holds. Before 1.0 the contract can change in any release, and the release notes list every removed or changed operation.

## Use the typed client

Each release publishes the client our web app uses, `@metrics-book/client`, and the look, `@enum-studio/tokens`, to npm at the release's version, with provenance. Install the version of the stack you call, exactly: the client's types are generated from that version's OpenAPI document, which `GET /api/v1/openapi.json` also returns.

```sh
npm install --save-exact @metrics-book/client@"$STACK_VERSION" @enum-studio/tokens@"$STACK_VERSION"
```

Give `createApi` a `token` function that returns the current access token, of a declared app or a service account. It is awaited before every request, so it can refresh first. Each request carries `Authorization: Bearer <token>` and never a cookie. `baseUrl` must be `https`; only `localhost`, `127.0.0.1` and `[::1]` may use plain `http`, for development:

```ts
import { ApiError, createApi, read } from "@metrics-book/client";

const api = createApi({
  baseUrl: "https://metrics.example.com",
  token: () => tokens.current(), // yours: the sign-in below gives it
});

try {
  const metric = await read(
    api.GET("/api/v1/metrics/{name}", {
      params: { path: { name: "net_sales" } },
    }),
  );
} catch (error) {
  // kind is the API's code, message a sentence, detail what would pass
  if (error instanceof ApiError) show(error.message);
}
```

Every route, parameter and answer is typed. Without `token`, the client sends the session cookie instead, which is how the stack's own pages call it. The client does not sign anyone in: the flows below give you the token. The [package's README](https://github.com/enum-studio/metrics-book/tree/main/packages/client#readme) lists everything it exports.

## Sign each person in as a declared app

A frontend that shows each person their own numbers signs them in. Declare it in `access/apps.yml`:

```yaml
apps:
  - name: portal
    redirect_uris: [https://portal.example.com/auth/callback]
    origins: [https://portal.example.com] # optional: browser calls from this origin
    scopes: [metrics:read, offline_access]
```

The app becomes the OAuth client `app:portal`: a public client with no secret, the authorization code grant with PKCE (`S256`) and its refresh. Its token is for `/api/v1` only and reads only. `scopes` holds at most `metrics:read`, `offline_access` and `profile`; `offline_access` lets the app refresh. `origins` are the browser origins allowed to call `/api/v1` and the token endpoint across origins. Leave it out for an app whose calls come from its own server.

`mb check` refuses, each with a code of its own, a redirect URI or origin that is not `https` (except `http://localhost` and `http://127.0.0.1` on any port), a wildcard, an origin with a path, query or fragment, a repeated name and a scope outside the three. Each redirect URI and origin is taken exactly as written, so one a browser would read as another address is refused: a backslash, a missing `//`, a capital letter or a default port in the host, a missing path, a `.` or `..` segment. Write an international host in its punycode form, such as `xn--bcher-kva.example`.

The API refuses the same at start, and also what only the deployment knows: an origin or redirect URI on the stack's own address (`PUBLIC_BASE_URL`), and `http://localhost` or `http://127.0.0.1` while `PUBLIC_BASE_URL` is `https`. `mb check` cannot know where the stack runs, so it allows those two for development; a stack served over `https` needs an `https` app. Deploy, and the API makes, changes or removes the client to match the file.

1. **Send the person to sign in.** Make a random `code_verifier` and its SHA-256 `code_challenge`, keep the verifier, and redirect the browser:

   ```text
   https://metrics.example.com/api/auth/oauth2/authorize
     ?response_type=code
     &client_id=app:portal
     &redirect_uri=https://portal.example.com/auth/callback
     &scope=metrics:read offline_access
     &resource=https://metrics.example.com/api/v1
     &code_challenge=<challenge>
     &code_challenge_method=S256
     &state=<random>
   ```

   The person signs in to Metrics Book and allows the app on the consent page, which names it. A redirect URI that is not exactly a declared one, a missing or `plain` challenge, another resource or a scope beyond the declaration is refused.

2. **Exchange the code.** The browser comes back to your redirect URI with `code` and `state`. Check `state`, then post the code with the verifier:

   ```sh
   curl -X POST https://metrics.example.com/api/auth/oauth2/token \
     -d grant_type=authorization_code -d client_id=app:portal \
     -d redirect_uri=https://portal.example.com/auth/callback \
     -d code=<code> -d code_verifier=<verifier> \
     -d resource=https://metrics.example.com/api/v1
   ```

   The answer holds an `access_token` for an hour and, with `offline_access`, a `refresh_token`.

3. **Call `/api/v1` as the person.** Send `Authorization: Bearer <access_token>`, or return the token from the [typed client's](#use-the-typed-client) `token` function. The person's own roles, row rules and masking apply, and each call is audited as theirs. The token reads: `GET` routes, `POST /api/v1/query` and a page read. Any other write is refused with 403, and the token is refused at `/api/mcp`. It reads what the person may read, except the admin reads (the audit log, People and the usage report) and the stack's operations: those stay in our screens and the CLI, even for an admin or an operator.

4. **Refresh.** Before the hour is up, post `grant_type=refresh_token`, `client_id=app:portal`, the `refresh_token` and the same `resource`. Each refresh returns a new refresh token; the old one stops working. The grant lasts 30 days from the sign-in. It ends earlier when the person or an admin ends the connection under Settings, when no rule names the person any more, or when `access/apps.yml` no longer declares the app. It does not end when the person signs out of Metrics Book.

From a browser, the token endpoint and `/api/v1` answer a declared origin with `Access-Control-Allow-Origin` set to that origin, never `*`, and never allow credentials. The allowed request headers are `Authorization` and `Content-Type`. On `/api/v1` the answer is readable only when the request carries a token of an app that declares that origin: an API key, the CLI's token or another app's token gets no CORS headers, and a write with one of them from that origin is refused. A request from a declared origin that carries the Metrics Book session cookie gets no CORS headers either, and a write with the cookie is refused, so an app always calls with its own token.

Keep the refresh token out of reach of script on the page. Hold it on the app's own server, which then calls the token endpoint itself, or keep it in memory only, never in `localStorage` or `sessionStorage`; a refresh token there is readable by any script the page runs for up to 30 days. When the person signs out of the app, drop both tokens. To end the grant itself, the person or an admin ends the connection under Settings.

## Sign in as a service account

A frontend that runs on a server of its own and shows every viewer the same numbers authenticates as a [service account](/docs/guides/service-accounts/). Declare it in `access/service_accounts.yml`, create its key, and call `/api/v1` with the token the key earns, for example as the [typed client's](#use-the-typed-client) `token`. The [API reference](/docs/reference/api-and-mcp/#credentials-and-refusals) lists the credential kinds. Keep the key on your server: a browser never holds it.

## Worked example: a portal for the catalog

A project already has a portal that explains its metrics. It keeps the web app for everything else and sends catalog links there.

```sh
mb shell sections off catalog
mb shell links set metric "https://portal.example.com/metrics/{dataset}/{name}"
mb check
```

Without the `metric` template, alerts about metrics would go out with no link. After the deploy, `/catalog` answers 404 and an alert about `orders` points at `https://portal.example.com/metrics/ecommerce_sales/orders`. The portal signs each reader in as the declared app `portal` and reads the metric's definition from `GET /api/v1/metrics/{name}` with that person's token.

## What a custom frontend can and cannot do

It can query any metric by any dimension the asker may see, with `POST /query`. Answers carry raw values with each column's format and semantic type, so a renderer labels currency, percentages and dates correctly. It can read definitions, terms, lineage, quality, goals, freshness, pages with their block data and records, and it can read the brand as data. It can write what the project declares: actions and records, and a person's own alerts, saved items and follows.

The limits are the same for every frontend, ours included:

- Data comes only through the semantic layer. There is no raw SQL and no warehouse access. A number nobody has modelled gets modelled in dbt or anfra first.
- Access is decided for whoever asks. A declared app asks as the person signed in, so each person sees their own numbers. A service account asks for every viewer, so every viewer sees what that account may see. A declared app reads only; writes go through our screens, the CLI or a service account.
- A query returns 1,000 rows by default and at most 50,000, paged. Aggregate before drawing, or use the CSV download for bulk.
- Nothing is pushed. Data changes when the project's jobs run, so poll on that schedule. Metric and page answers carry their freshness.
- Definitions change in git. No route writes a metric, term, report, policy or pipeline.
- `ui` decides only what the web app serves. The API and MCP are never turned off by it.
