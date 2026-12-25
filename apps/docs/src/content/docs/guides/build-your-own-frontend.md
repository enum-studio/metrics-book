---
title: Build your own frontend
description: Sign a person in to a frontend of your own in five steps, then serve the web app whole, turn off sections, or replace it with your own on the same governed contract.
---

Metrics Book runs headless. The web app is one client of the API, and a project can serve it, turn off sections of it, or turn it off and bring its own frontend. Access does not change: Cerbos, row rules, masking and audit run in the API, so every frontend sees exactly what its credential may see. A frontend the project declares as an app signs each person in and shows them their own numbers; one that calls as a service account shows every viewer what that account may see.

## Quickstart

`examples/custom-frontend` in the [core repository](https://github.com/enum-studio/metrics-book/tree/main/examples/custom-frontend) is a small Vite and TypeScript app. It signs a person in, shows who they are and one metric's value, and signs them out. These steps run it against a stack on your machine, from a checkout of the core.

1. **Install.** Node 24, pnpm, uv and Docker are needed.

   ```sh
   pnpm install
   uv sync
   ```

   You should see both finish without errors.

2. **Declare the app.** Copy `examples/custom-frontend/apps.yml` into the `access/apps.yml` of the project your local stack runs. In the core's checkout that is `examples/ecommerce/access/apps.yml`; keep the change on your machine.

   ```yaml
   apps:
     - name: custom_frontend
       redirect_uris: [http://localhost:5173/callback]
       origins: [http://localhost:5173]
       scopes: [metrics:read, profile, offline_access]
   ```

   Then run `uv run mb check` in that project. You should see it pass. Plain `http` on `localhost` is for a stack on your machine only: a stack served over `https` refuses to start with it, so never commit this entry to a project you deploy. Declare the app's `https` addresses there instead.

3. **Start a stack on your machine.**

   ```sh
   MB_DEV_PORT=8787 uv run mb dev up
   ```

   In the core's checkout this builds the images and runs `examples/ecommerce`; in a project, `MB_DEV_PORT=8787 mb dev up` runs the core version the project pins. `MB_DEV_PORT` fixes the port, because the example looks for the stack at `http://localhost:8787`. You should see the web app's URL, `http://localhost:8787`, and the sample data starts loading (`mb dev logs jobs` shows it).

4. **Run the example and sign in.**

   ```sh
   pnpm --dir examples/custom-frontend dev
   ```

   Open `http://localhost:5173`. You should see "You are signed out." and a button. Press it: the stack's sign-in page opens. Use its development sign-in, then press Allow on the consent page, which names `custom_frontend`. You should land back on the example with "Signed in as" your name and email, and the value of `total_net_sales_excl_vat`.

5. **Sign out.** Press Sign out. The example revokes its refresh token, which ends its grant, and forgets both tokens. You should see "You are signed out." again, and under Settings, My connected apps no longer lists `custom_frontend`. You are still signed in to Metrics Book itself.

The example's code is short and commented, and each file does one thing:

| File             | What it shows                                                                                                                    |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `src/auth.ts`    | Discovery, PKCE, the code exchange, tokens in memory, one refresh at a time, and sign-out by revocation, with `oauth4webapi`     |
| `src/main.ts`    | `@metrics-book/client` with a `token` function, `GET /api/v1/me` and one `POST /api/v1/query`                                    |
| `src/config.ts`  | Where the stack is (`VITE_METRICS_BOOK_URL`), the app's client id and redirect URI (`VITE_REDIRECT_URI`), and the scopes it asks for |

To start your own from it, copy the folder and replace `workspace:*` with the exact version of `@metrics-book/client` your stack runs ([Use the typed client](#use-the-typed-client)). To point it at a deployed stack, declare `https` addresses for the app and set both variables when you build.

The rest of this guide is the reference.

## Three layers

Each layer is built only from the one below it. Stop at the layer you need.

| Layer           | What it is                                                         | Who stops here                           |
| --------------- | ------------------------------------------------------------------ | ---------------------------------------- |
| Contract        | `/api/v1` and its OpenAPI document, plus the MCP connector         | Any stack: raw HTTP, Python, an agent    |
| Building blocks | The typed client and the brand tokens, both published to npm       | Your own screens, with our types or look |
| Reference app   | The web app                                                        | The finished product, whole or in part   |

The web app's own components (`packages/kit`) are not published. Build your screens on the tokens, or on any kit you choose.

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

Every command takes `--dry-run`, which shows the change as a diff, and `--json`. The sections are `home`, `catalog`, `search`, `inbox`, `goals`, `saved`, `questions`, `reports`, `pages`, `apps`, `book`, `settings` and `admin`. `apps` holds the project's [apps with their own backend](/docs/guides/apps-with-a-backend/), which stand among the pages in the sidebar, so turning `pages` off turns them off too. The [Pages guide](/docs/guides/pages/#choose-what-the-web-app-serves) shows the YAML and lists the link kinds and their placeholders.

A section that is off is not served: its screen paths answer as a path that does not exist: 404 when signed in, 401 when signed out. Sign-in, consent, device approval, `/brand`, `/docs` and every `/api` route are always served, so MCP and the CLI still sign in when no screen is served. Turning a section off changes no access. Who may call a route is still decided by `access/` and Cerbos.

`mb check` refuses a section or link kind it does not know and suggests the nearest name. It refuses a template that is not one absolute `https` URL with a plain host: no user name or password, no fragment, no spaces or control characters, none of `` ( ) [ ] < > " ' \ | ` ^ `` (square brackets only around an IPv6 host), no placeholder outside the path or query, and exactly its kind's placeholders, each written bare as `{name}`. It does not refuse sidebar groups or home metrics that name an off section: those are navigation data your frontend can read from `GET /api/v1/shell`, which returns the compiled `ui` block beside them.

The answer also carries `parts` when `shell.yml` [chooses parts of the screen](/docs/guides/pages/#choose-each-part-of-the-screen): the navigation's `template`, `hide` and `order`, and under `screens` each front screen this caller may open, as `{page}` or, in a person's own browser session, `{app, screen, path, label}`. A project without `parts` has no such key, and a section left out of `screens` has its usual front screen.

## Links follow your choice

Alerts, notifications, the inbox and answers carry links to resources. Each link resolves in this order:

1. Our screen, while the resource's section is on.
2. Your template for that kind, while the section is off.
3. No link, when no template exists or the template is `null`.

So `link` can be `null`. Every answer that has a `link` also has `link_target: {kind, key}`, where `key` holds the kind's placeholders, such as `{dataset, name}` for a metric. A notice about a project alert has the kind `alert` with its `name`. It has no template, so without our settings screen the notice links to the alert's metric. Build your own link from the target when you need one. Email and Slack messages carry only a link the project declared.

## Read the contract

A running stack serves its own contract. Both routes need any credential; a signed-out caller gets 401.

| Route                           | Returns                                                   |
| ------------------------------- | --------------------------------------------------------- |
| `GET /api/v1/openapi.json`      | The OpenAPI document of the version that is running       |
| `GET /api/v1/brand.schema.json` | The JSON schema of `/brand/brand.json`, the brand as data |

Use the second to check what `/brand/brand.json` holds. Before 1.0 the contract can change in any release, and the release notes list every removed or changed operation.

To generate types of your own instead of using the typed client, read the OpenAPI document from the client package rather than the served route, which needs a credential. `@metrics-book/client` ships the document of its version as `@metrics-book/client/openapi.json`:

```sh
npm install --save-exact @metrics-book/client@"$STACK_VERSION"
npx openapi-typescript "$(node -p 'require.resolve("@metrics-book/client/openapi.json")')" -o src/metrics-book.d.ts
```

## Use the typed client

Each release publishes the client our web app uses, `@metrics-book/client`, and the look, `@enum-studio/tokens`, to npm at the release's version, with provenance. Both publish from 0.5.0. Install the version of the stack you call, exactly: that is the `core` pin in the project's `stack.yml`. The client's types are generated from that version's OpenAPI document.

```sh
STACK_VERSION=0.5.0   # the core: line of the project's stack.yml
npm install --save-exact @metrics-book/client@"$STACK_VERSION" @enum-studio/tokens@"$STACK_VERSION"
```

Give `createApi` a `token` function that returns the current access token, of a declared app or a service account. It is awaited before every request, so it can refresh first. Each request carries `Authorization: Bearer <token>` and never a cookie. `baseUrl` must be `https`; only `localhost`, `127.0.0.1` and `[::1]` may use plain `http`, for development:

```ts
import { ApiError, createApi, read } from "@metrics-book/client";
import { accessToken } from "./auth.ts"; // the example's: refreshes when it must

const api = createApi({
  baseUrl: "https://metrics.example.com",
  token: accessToken,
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
    used_directly: true # optional: a person uses it, not an assistant
```

The app becomes the OAuth client `app:portal`: a public client with no secret, the authorization code grant with PKCE (`S256`) and its refresh. Its token is for `/api/v1` only; [What each credential can do](#what-each-credential-can-do) lists what it opens. `scopes` holds at most `metrics:read`, `offline_access` and `profile`; `offline_access` lets the app refresh, and `profile` lets it read `GET /api/v1/me`. `origins` are the browser origins allowed to call `/api/v1`, the token endpoint and the revocation endpoint across origins, and to load the brand's fonts for `/brand/app.css`. Leave it out for an app whose calls come from its own server.

`mb check` refuses, each with a code of its own, a redirect URI or origin that is not `https` (except plain `http` on `localhost`, `127.0.0.1` and `[::1]`, on any port), a wildcard, an origin with a path, query or fragment, a repeated name and a scope outside the three. Each redirect URI and origin is taken exactly as written, so one a browser would read as another address is refused: a backslash, a missing `//`, a capital letter or a default port in the host, a missing path, a `.` or `..` segment. Write an international host in its punycode form, such as `xn--bcher-kva.example`.

The API refuses the same at start, and also what only the deployment knows: an origin or redirect URI on the stack's own address (`PUBLIC_BASE_URL`), and plain `http` on a loopback host while `PUBLIC_BASE_URL` is `https`. `mb check` cannot know where the stack runs, so it allows loopback for development; a stack served over `https` needs an `https` app. Deploy, and the API makes, changes or removes the client to match the file.

A project can keep things from its people's assistants, in [`access/policies/assistant.yaml`](/docs/guides/access-policies/#limit-what-assistants-may-do). An app is held to that too, since the API cannot tell who is behind it. Say `used_directly: true` for one whose screens a person uses themselves: it then shows them what Metrics Book shows. Leave it out where the app hands what it reads to a model or an agent.

### Develop on your machine

A stack served over `https` refuses an app on `http://localhost`, so develop against a stack on your machine, which is served over `http`. `mb dev up` starts one; `MB_DEV_PORT` fixes its port so your app knows where to find it. Declare the loopback app only in a copy of the project that never deploys over `https`, and an `https` app for the deployed stack. The [quickstart](#quickstart) runs this loop.

### The flow

1. **Discover the endpoints.** The stack's issuer is its auth path, `https://metrics.example.com/api/auth`, and it serves the RFC 8414 metadata at `https://metrics.example.com/.well-known/oauth-authorization-server/api/auth`. The metadata names the `authorization_endpoint`, `token_endpoint` and `revocation_endpoint`, so a standard OAuth library needs only the issuer. With `oauth4webapi`:

   ```ts
   import * as oauth from "oauth4webapi";

   const issuer = new URL("https://metrics.example.com/api/auth");
   const as = await oauth.processDiscoveryResponse(
     issuer,
     await oauth.discoveryRequest(issuer, { algorithm: "oauth2" }),
   );
   ```

2. **Send the person to sign in.** Make a random `code_verifier` and its SHA-256 `code_challenge`, keep the verifier and a random `state` for the callback, and redirect the browser:

   ```ts
   const verifier = oauth.generateRandomCodeVerifier();
   const challenge = await oauth.calculatePKCECodeChallenge(verifier);
   ```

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

3. **Exchange the code.** The browser comes back to your redirect URI with `code`, `state` and `iss`. Check `state` and `iss` (`oauth.validateAuthResponse` does both), then post the code with the verifier:

   ```sh
   curl -X POST https://metrics.example.com/api/auth/oauth2/token \
     -d grant_type=authorization_code -d client_id=app:portal \
     -d redirect_uri=https://portal.example.com/auth/callback \
     -d code=<code> -d code_verifier=<verifier> \
     -d resource=https://metrics.example.com/api/v1
   ```

   The answer holds an `access_token` for an hour and, with `offline_access`, a `refresh_token`.

   A person who presses Deny comes back with `error=access_denied` and no code. Any other refusal comes back with `error` and often an `error_description`. Show the person a sentence, as `finishSignIn` in the example does, not the library's own message.

4. **Call `/api/v1` as the person.** Send `Authorization: Bearer <access_token>`, or return the token from the [typed client's](#use-the-typed-client) `token` function. The person's own roles, row rules and masking apply, and each call is audited as theirs. [What each credential can do](#what-each-credential-can-do) lists the routes the token opens.

5. **Refresh, one at a time.** Before the hour is up, post `grant_type=refresh_token`, `client_id=app:portal`, the `refresh_token` and the same `resource`. Each refresh returns a new refresh token, and the old one stops working. So two refreshes started at once send the same token twice, the second is refused, and the person is signed out of your app. Keep one refresh in flight and have every caller wait for it, as `accessToken()` in the example does. The grant lasts 30 days from the sign-in. It ends earlier when the app revokes it, when the person or an admin ends the connection under Settings, when no rule names the person any more, or when `access/apps.yml` no longer declares the app. It does not end when the person signs out of Metrics Book.

6. **Sign out.** Post the refresh token to the `revocation_endpoint` (RFC 7009) with `token`, `token_type_hint=refresh_token` and `client_id=app:portal`; `oauth.revocationRequest` does this. Revoking the refresh token ends the app's grant: the refresh token stops at once and the access token at its next request. Then drop both tokens. The person stays signed in to Metrics Book, and their other connections stay as they are. The endpoint answers 200 whether or not the token was live, and it ends only a token of the app that names itself as `client_id`. `oauth.processRevocationResponse` reads no body from a 200, so read it to its end (`await response.arrayBuffer()`); a body left unread is dropped later, and the browser shows the request as aborted.

From a browser, the token endpoint, the revocation endpoint and `/api/v1` answer a declared origin with `Access-Control-Allow-Origin` set to that origin, never `*`, and never allow credentials. The allowed request headers are `Authorization` and `Content-Type`. On `/api/v1` the answer is readable only when the request carries a token of an app that declares that origin: an API key, the CLI's token or another app's token gets no CORS headers, and a write with one of them from that origin is refused. A request from a declared origin that carries the Metrics Book session cookie gets no CORS headers either, and a write with the cookie is refused, so an app always calls with its own token.

Keep the refresh token out of reach of script on the page. Hold it on the app's own server, which then calls the token endpoint itself, or keep it in memory only, never in `localStorage` or `sessionStorage`; a refresh token there is readable by any script the page runs for up to 30 days. A token in memory is gone after a reload, so the app sends the person through sign-in again.

## Sign in as a service account

A frontend that runs on a server of its own and shows every viewer the same numbers authenticates as a [service account](/docs/guides/service-accounts/). Declare it in `access/service_accounts.yml`, create its key, and call `/api/v1` with the token the key earns, for example as the [typed client's](#use-the-typed-client) `token`. The [API reference](/docs/reference/api-and-mcp/#credentials-and-refusals) lists the credential kinds. Keep the key on your server: a browser never holds it.

## What each credential can do

Cerbos decides every data request for whoever asks, and the [API reference](/docs/reference/api-and-mcp/) and the OpenAPI document give each route's detail. In short:

A declared app calls as the person signed in:

- It reads the shared `/api/v1` read routes the person may read: the catalog, metrics, datasets, pages and reports, `POST /api/v1/query` and a page read, with the person's roles, row rules and masking, audited as theirs.
- It reads `GET /api/v1/me`, who signed in, when it holds `profile`.
- It ends its own grant at the revocation endpoint.
- It reads and writes nothing of the person's own: pins, saved items, recents and home choices, read or changed, and alerts and follows, take the person's own sign-in, a browser session or the CLI, and preferences take a browser session alone. Those answer 403 to an app's token, and so does every other write.
- It never reads the admin routes (the audit log, People and the usage report) or the stack's operations, even for an admin or an operator, and its token is refused at `/api/mcp`.

A service account calls as itself, for every viewer:

- It reads what the roles in its declaration may read, with the row rules and masking of its own attributes.
- It writes records and runs actions only where the project's policies grant its roles that. Budgets and follow-up explanations need a person.
- It reads the stack's operations only when its roles allow, and never queues a run or rolls one back.
- It has no person, so it has no `/api/v1/me`, no pins, saved items, alerts or follows, and no admin routes.

## Worked example: a portal for the catalog

A project already has a portal that explains its metrics. It keeps the web app for everything else and sends catalog links there.

```sh
mb shell sections off catalog
mb shell links set metric "https://portal.example.com/metrics/{dataset}/{name}"
mb check
```

Without the `metric` template, alerts about metrics would go out with no link. After the deploy, `/catalog` answers 404 and an alert about `orders` points at `https://portal.example.com/metrics/ecommerce_sales/orders`. The portal signs each reader in as the declared app `portal` and reads the metric's definition from `GET /api/v1/metrics/{name}` with that person's token.

## What a custom frontend can and cannot do

It can query any metric by any dimension the asker may see, with `POST /query`. Answers carry raw values with each column's format and semantic type, so a renderer labels currency, percentages and dates correctly. It can read definitions, terms, lineage, quality, goals, freshness, pages with their block data and records, and it can read the brand as data. What it can write depends on its credential: [a declared app writes nothing](#what-each-credential-can-do), and a service account writes records and runs actions where its roles allow.

The limits are the same for every frontend, ours included:

- Data comes only through the semantic layer. There is no raw SQL and no warehouse access. A number nobody has modelled gets modelled in dbt or anfra first.
- Access is decided for whoever asks. A declared app asks as the person signed in, so each person sees their own numbers. A service account asks for every viewer, so every viewer sees what that account may see.
- A query returns 1,000 rows by default and at most 50,000, paged. Aggregate before drawing, or use the CSV download for bulk.
- Nothing is pushed. Data changes when the project's jobs run, so poll on that schedule. Metric and page answers carry their freshness.
- Definitions change in git. No route writes a metric, term, report, policy or pipeline.
- `ui` decides only what the web app serves. The API and MCP are never turned off by it.
