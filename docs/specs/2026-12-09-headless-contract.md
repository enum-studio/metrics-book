# Headless Metrics Book, 9 December 2026

Status: direction approved by Martin on 9 December 2026 ("Make our own SPA a
client of the published contract", and the controls "should follow our way of
defining things in yaml files that is easy for agents to use"). Martin decided
D10 on 10 December 2026: publish the client and the tokens to npm.

## The goal

Every part of Metrics Book can run headless. A project can serve our web app,
turn it off, or turn off named sections, and build its own frontend on the
same contract our web app uses. Our web app, the design kit and the brand
tokens are the starting point, never a requirement.

Three layers, each built only from the one below it:

| Layer | What it is | Who stops here |
|---|---|---|
| Contract | `/api/v1` and its OpenAPI document, plus MCP | Any stack: raw HTTP, Python, an agent |
| Building blocks | The typed client, `packages/tokens`, the kit's components | Own screens, borrowing our types or look |
| Reference app | `apps/web` | The finished product, whole or per section |

Governance stays in the contract. Cerbos, row rules, masking and audit run in
the API, so a custom frontend sees exactly what our web app would show the
same person, and cannot loosen any of it.

## What exists on a13a372

Most of the contract is already built and guarded. This spec covers only the
gaps.

- `apps/api/openapi.json` is generated from the routes by
  `pnpm --filter @metrics-book/api openapi`: 136 paths, 156 operations.
- `apps/api/src/rest/openapi.test.ts` proves the checked-in document matches
  the routes, that every `/api/v1` route `createApp` registers is documented,
  that every 4xx and 5xx answer uses `Refusal` or a named auth refusal, and
  that no schema exposes SQL.
- `packages/client/src/schema.d.ts` is generated from it
  (`packages/client/scripts/gen-api.ts`, run as
  `pnpm --filter @metrics-book/client gen:api`, with `--check`), and
  `@metrics-book/client` wraps it with `openapi-fetch`;
  `apps/web/src/api/client.ts` makes the web app's instance. The web app makes 105 distinct typed calls. Its only plain
  `fetch` reads `/brand/brand.json`.
- The CLI packages the same document as `remote/openapi.json`.
- `/api/v1` takes three credentials: the session cookie (our web app, same
  origin only), OAuth access tokens with the `/api/v1` audience (issued to
  the CLI's `mb-cli` client alone, through the device flow), and service
  account keys. Registered OAuth clients get the `/api/mcp` audience only
  (`apps/api/src/auth/oauth.ts`). No CORS is served
  (`apps/api/src/http/origin-check.ts`).
- `/sign-in`, `/consent` and `/device` are the API's own pages, not web app
  screens (`apps/api/src/spa/spa.ts`).
- Services build links to web app screens as relative paths, such as
  `/catalog/metrics/{dataset}/{name}` in `alert-checks.ts`, `questions.ts`,
  `pins.ts` and `team-curation.ts`. The notify lane accepts only that shape
  (`stack/runner/src/metrics_book_runner/notify_lane.py`).

So today a server-side frontend can read data as a service account, and our
web app is already a client of the contract. What is missing:

1. No project setting turns the web app or a section of it off.
2. Links in alerts, notifications and answers always point at our web app.
3. Nothing stops the web app from calling outside the contract later.
4. A running stack does not serve its own contract; a consumer has to find
   the document for its version on GitHub.
5. A third-party app cannot act as a person on `/api/v1`, so it cannot show
   each person what their own access allows.
6. The client and the tokens are not published for others to install.
7. The contract has no stability promise.

## Decisions

### D1. The contract is `/api/v1` and its OpenAPI document

The document `openapi.test.ts` already guards is the product's interface.
Screen-shaped routes such as `/shell`, `/me/home` and `/book` stay in it: the
navigation a project declares is data a custom frontend can use too. No route
exists for our web app alone. A new screen gets its routes in the contract
first, with the tests every route already needs.

Browser-only routes stay browser-only and out of headless scope: sign-in,
`/api/auth/impersonation/*` and `/api/auth/dev/sign-in`.

### D2. The web app calls nothing outside the contract

A test in `apps/web` refuses any `fetch(`, `XMLHttpRequest` or `EventSource` in
`apps/web/src`, apart from a named list of public files: the app calls only
through the typed client, since phase 3 the `@metrics-book/client` package
(D10), whose own source holds no such call either. The list starts as the brand files under `/brand/`. Adding to it needs a
reason in the test, like `docs/build/test-cuts.md`.

The brand document gets a JSON schema, published beside the OpenAPI document
(D8), so a custom frontend can read `/brand/brand.json` with the same
confidence.

Stops being right: if the web app needs a transport `openapi-fetch` cannot
describe, such as a WebSocket. That transport then gets a documented contract
of its own first.

### D3. `shell.yml` says what the web app serves

`shell.yml` already declares what the web app shows. A new optional `ui` block
declares whether it shows anything, and where links go instead:

```yaml
ui:
  enabled: true          # false: no web app screens; the API, MCP and docs stay
  sections:
    off: [goals, admin]  # every section is served unless it is listed here
  links:                 # where a link to a resource points when our screen for it is off
    metric: https://portal.example.com/metrics/{dataset}/{name}
    page: https://portal.example.com/p/{path}
```

- A project without `ui` serves everything, as today. The keys are optional,
  so no existing project changes and no `mb upgrade` step is needed (rule 16).
- Sections are the top-level screens in `SPA_PATHS`, closed by
  `shell.schema.json`: `home`, `catalog`, `search`, `inbox`, `goals`, `saved`,
  `questions`, `reports`, `pages`, `apps` (since the apps with their own
  backend; off with `pages` too), `book`, `settings`, `admin`.
- `off` copies `checks: off: []` in `stack.yml`, so everything on is the
  default and a project lists only its exceptions.
- Link kinds are closed too, each with its placeholders and owning section:

  | Kind | Placeholders | Section |
  |---|---|---|
  | `metric` | `{dataset}`, `{name}` | `catalog` |
  | `dataset` | `{name}` | `catalog` |
  | `term` | `{name}` | `catalog` |
  | `model` | `{name}` | `catalog` |
  | `report` | `{path}` | `reports` |
  | `page` | `{path}` | `pages` |
  | `question` | `{id}` | `questions` |

The build compiles the block with the rest of the shell. `GET /api/v1/shell`
returns it, so the web app and any custom frontend read the same answer.

### D4. A section that is off is not served

The API decides, not the web app's navigation:

- A screen path of a section that is off answers 404 from `spa.ts`, the same
  answer as an unknown path. With `enabled: false`, every `SPA_PATHS` entry
  does.
- The web app hides navigation, search results and links into a section that
  is off, and renders a link to the project's own frontend where `links`
  names one.
- `/sign-in`, `/consent`, `/device`, `/brand/*`, `/docs` and every `/api`
  route are not sections and are always served. Sign-in and consent stay
  because OAuth needs them even when no screen is served.
- `/report-frame` is the frame of reports and of every custom block on a page.
  It is served while `reports` or `pages` is on, and answers as an unknown path
  when both are off or `enabled` is false.
- After sign-in, a browser goes to its return path, else `/` when `home` is
  served, else the first served section in the order above. With
  `enabled: false` and no return path, sign-in ends on a short page that says
  the person is signed in and this project serves no screens.
- Turning a section off changes no access. Who may call a route is still
  decided by `access/` and Cerbos.

### D5. One resolver builds every link

`apps/api/src/services/links.ts` turns a resource into a link: our screen path
when its section is served, the project's template when it is not, and `null`
when neither exists. Every service that builds a link today calls it.
Every answer that carries a link also carries the resource's kind and key, so
a custom frontend can build its own link from those instead.

Templates are `https` URLs. Each placeholder is percent-encoded as one path
segment, `{path}` segment by segment. The notify lane accepts a relative screen
path as today, or an absolute URL that matches the compiled templates, and
nothing else, so an email or Slack message never carries a link the project
did not declare.

### D6. `mb check` refuses a `ui` block that cannot work

Each refusal carries `code`, `field`, the measured value, the rule and a
`suggestion`:

| Code | When | Suggestion |
|---|---|---|
| `shell.section_unknown` | A name in `sections.off` is not a section | The closest section name |
| `shell.sections_without_ui` | `enabled: false` with a non-empty `sections.off` | Drop `sections`; nothing is served |
| `shell.link_kind_unknown` | A `links` key is not a link kind | The closest kind |
| `shell.link_placeholder` | A template uses a placeholder its kind lacks, misses a required one, writes one that is not bare (a format, conversion or index), or has a stray brace | The kind's placeholders |
| `shell.link_not_https` | A template is not one absolute `https` URL: no literal host, a user name or password, a placeholder in the scheme, host or port, whitespace or a control character, a fragment, or one of `` ( ) [ ] < > \| " ' \ ` ^ `` (brackets only around an IPv6 host) | The template with `https://`, or what to drop |

A section that is off hides its screens and nothing else. Shell groups,
`{"app": "goals"}`, `book: true` and `home.metrics` stay valid: they are
navigation data a custom frontend reads from `/api/v1/shell`, and our web app
hides what is off. No link is made into a section that is off: the resolver
gives the kind's template or no link, so a missing template cannot make a
dead link, and `links: {<kind>: null}` means the same as leaving the kind out.
`ui: {enabled: false}` passes with any shell.

One definition of a valid template holds in Python
(`apps/cli/src/metrics_book/project/ui.py`, for `mb check`, `mb shell` and the
notify lane) and in TypeScript (`apps/api/src/services/ui-core.ts`, for the api
and the web app), and one fixture of templates holds both to it.

### D7. `mb shell` edits the block

The file is the interface; the command is a faster way to edit it, guarded by
the same check:

```bash
mb shell ui off
mb shell sections off goals admin
mb shell sections on goals
mb shell links set metric "https://portal.example.com/metrics/{dataset}/{name}"
mb shell links unset metric
```

Each takes `--dry-run` (the change as a diff) and `--json` (what changed), runs
the D6 rules before it writes, and exits 0, 1 or 2 like every command. It keeps
the template markers in `shell.yml`. `mb shell --help` and the project's
`AGENTS.md` managed block document it.

### D8. A stack serves its own contract

`GET /api/v1/openapi.json` returns the document of the running version, and
`GET /api/v1/brand.schema.json` the brand document's schema. Both need a
credential, any principal, so a signed-out caller learns nothing about the
running version. Neither is a data request, so neither is decided by Cerbos or written to
`audit_event` (rule 5 covers data). Both are in the document
themselves, with the authorization test every route needs.

Stops being right: if the document starts to differ by project, such as
routes a project turns on. Then it must be generated per project and served
only to principals who may call those routes.

### D9. Declared apps act as a person (phase 2)

A third-party frontend that shows each person their own numbers needs that
person's token on `/api/v1`. A project declares such an app in a new file,
`access/apps.yml`, beside `access/service_accounts.yml`:

```yaml
apps:
  - name: portal
    redirect_uris: [https://portal.example.com/auth/callback]
    origins: [https://portal.example.com]   # optional: browser calls from this origin
    scopes: [metrics:read, offline_access]
```

- Each app is the OAuth client `app:<name>`, made, changed and removed by the
  api at start from the declaration. Authorization code with PKCE (S256) only,
  as a public client with exact redirect URIs. The person signs in and
  consents on our `/consent` page, which names the app, as MCP connectors do
  today. A database constraint (migration 0121) keeps dynamic registration
  and metadata-document clients from taking an `app:` id.
- The token's audience is `/api/v1`, with the existing verification in
  `authenticate.ts`: signature, audience, `azp` naming an app the project
  still declares, a live consent and the person's current grant. Like an MCP
  connector's token since #224, it does not need a live Metrics Book session:
  after the person's session ends it keeps working on its live consent and
  grant, at most 30 days from the sign-in. Changed on 9 December 2026 from "a
  live session": a portal must not sign people out when their Metrics Book
  session ends. Ending the connection, sign out everywhere, a rule that no
  longer names the person, or removing the app from `access/apps.yml` still
  ends it at the next request.
- Read scopes only: at most `metrics:read`, `offline_access` and `profile`.
  No write scope, and never `access:write`, which stays with the CLI device
  flow, refused at authorize, at the token endpoint and again on every
  request, where a write route is refused too. Personal writes such as alerts
  and saved items are scopes for a later decision.
- `origins` is the CORS allowlist for that app's browser calls, on `/api/v1/*`
  and the token endpoint only, with `Authorization` and `Content-Type` only
  and no credentials mode, so the session cookie is never sent cross-origin;
  a request from a declared origin that carries it anyway gets no CORS
  headers, and a write with it is refused. On `/api/v1/*` CORS answers only
  a token of the app that declares the origin. An app without `origins` is
  server-side only. An app's token reads neither the audit log nor ops.
- `mb check` refuses a non-https redirect URI or origin (except `localhost`
  and `127.0.0.1`), a wildcard, an origin with a path, a value that parses
  to another string, a repeated name and a scope beyond the ceiling. The
  project files do not name the stack's own origin or whether it is served
  over https, so the api refuses an origin or redirect URI on it, and
  plain-http loopback on an https stack, at start.

This moves trust boundary B1 and the CORS line in `origin-check.ts`. It needs a
security review, an update to `docs/security/threat_model.md`, a new section
in `docs/decisions/auth.md`, and `*_security_test` files for the token audience,
the scope ceiling and CORS. Phase 1 shipped without it. Phase 2 adds it:
`apps/api/src/auth/declared-apps_security_test.ts`, the "Declared apps act as
the person signed in" section of `docs/decisions/auth.md` and threat model B1.

Stops being right: when Better Auth or MCP's authorization profile gives
registered clients a resource-scoped grant we can rely on. The declaration in
`access/apps.yml` then maps onto it.

### D10. Publish the client and the tokens (phase 3)

Decided by Martin on 10 December 2026. Publish `@metrics-book/client`
(`packages/client`: the generated types, the `openapi-fetch` wrapper, `ApiError`
and `Refusal`, moved from `apps/web/src/api`) and `@enum-studio/tokens`
(`packages/tokens`) to npm from `release.yml` at each release, at the release's
version, with provenance. The tokens keep their `enum-studio` scope because
another Enum Studio product shares them. `apps/web` imports the client
package's source from the workspace, so the web app and outside users run the
same client.

`createApi` serves both kinds of caller: without `token` it sends the session
cookie, as the web app does; with `token`, a function returning the current
access token of a declared app (D9) or a service account, it sends
`Authorization: Bearer` with `credentials: "omit"`. Sign-in, PKCE and refresh
stay the caller's.

npm trusted publishing from the `npm` environment publishes both, with no npm
token stored anywhere. What is proved before the first release and what is not:
`docs/decisions/release.md`.

Stops being right: if the client needs a release cadence of its own, such as a
fix to the client between stack releases. It then gets its own version and a
compatibility table with the contract.

### D11. The contract may break until 1.0, and says so

Until 1.0, a breaking change to the contract ships when it helps, as every other
change does now. Each release's notes list every removed or changed operation,
computed by `apps/cli/scripts/release.py` from the diff of `openapi.json`
between the previous tag and this one. From 1.0, removing or changing an
operation is a major version.

## What a custom frontend can and cannot do

Any way of showing data is in scope: a dashboard in another framework, a
three.js world, a wall display, a voice assistant. The contract hands out
governed data and what it means; how it looks is the frontend's own. We own
what the numbers are and who may see them.

A custom frontend can:

- Query any metric by any dimension the asker may see, with `POST /query` in
  AQL. Answers carry raw values with each column's format and semantic type,
  so a renderer labels currency, percentages and dates correctly.
- Read what surrounds the numbers: definitions, terms, lineage, quality,
  goals, freshness, pages with their block data, and records.
- Read the brand as data from `/brand/brand.json`, or ignore it.
- Write what the project declares: actions and records, and a person's own
  alerts, saved items and follows.

The limits are the same for every frontend, ours included:

1. Data comes only through the semantic layer (rule 4). There is no raw SQL
   and no warehouse access; a number nobody has modelled gets modelled in dbt
   or anfra first.
2. Access is decided for whoever asks. A declared app (D9) asks as the person
   signed in, so each person sees their own numbers, and reads only; a
   frontend that calls as a service account shows every viewer what that
   account may see.
3. A query returns 1,000 rows by default and at most 50,000 (`ROW_CAP` in
   `apps/api/src/semantic/engine.ts`), paged. Aggregate before drawing, or use
   the CSV download for bulk.
4. Nothing is pushed. Data changes when the project's jobs run, so a frontend
   polls on that schedule; metric and page answers carry their freshness.
5. Definitions change in git (rule 6), whatever the frontend.

## Out of scope

- Writing definitions through the contract. Rule 6 stands: metrics, terms,
  reports, policies and pipelines change in git.
- Render specs, such as chart specs for page blocks. Blocks return data with
  column metadata and display values, enough for another renderer.
- Embedding our screens in another site. That is a separate design with its
  own framing and cookie rules.
- Turning off sections of the API or MCP. `ui` decides only what the web app
  serves.

## Phases

### Phase 1: the switch and the guard

| Task | Files | Verify |
|---|---|---|
| `ui` block in the shell schema, loader and D6 rules | `apps/cli/src/metrics_book/schemas/shell.schema.json`, `apps/cli/src/metrics_book/project/pages.py`, a check under `apps/cli/src/metrics_book/checks/` | `pytest apps/cli: checks` with one case per refusal code |
| `mb shell` | `apps/cli/src/metrics_book/commands/shell.py`, its help, the `AGENTS.md` managed block | `pytest apps/cli: project`; `--dry-run --json` output test |
| Compile `ui` and return it from `/api/v1/shell` | `apps/cli/src/metrics_book/page_catalog.py`, `apps/api/src/services/pages.ts`, `openapi.json` | `vitest apps/api: routes`; `openapi --check` |
| 404 for screens of a section that is off | `apps/api/src/spa/spa.ts` | `spa_security_test.ts` extended: every section, `enabled: false`, sign-in, consent and device still served |
| Link resolver and its callers; notify lane accepts declared templates | `apps/api/src/services/links.ts` and callers, `notify_lane.py` | `vitest apps/api: services`; `stack/runner/tests/test_notify_lane.py` and `notify_delivery_security_test.py` with an undeclared absolute link refused |
| Web app hides sections that are off | `apps/web/src/shell`, `router.tsx` | `vitest apps/web: stack_shell`; screenshots at 1920, 1280, 768 and 375 |
| No calls outside the contract | a test in `apps/web/src/api/` | The test itself, red on a planted `fetch(` |
| Serve the contract and the brand schema | `apps/api/src/rest/`, `apps/api/src/brand/` | `openapi.test.ts`, an authorization test, `public-paths_security_test.ts` unchanged |
| Docs: build your own frontend | `apps/docs/src/content/docs/guides/`, `reference/api-and-mcp.md` | Docs build |

Security review for phase 1 covers D4, D5 and D8: the screen gate, links in
outgoing messages and a new route.

### Phase 2: declared apps

D9, as its own pull request, with the security review and threat model update
before merge.

### Phase 3: packages

D10, decided on 10 December 2026: `packages/client`, the tokens' manifest, the
versions `release.py` keeps, the `npm-packages` and `npm` jobs of
`release.yml`, and the npm step of `release_dry_run.py`.

## Acceptance

- A project with `ui: {enabled: false}` passes `mb check`, serves no screen,
  signs people in to MCP through `/sign-in` and `/consent`, and answers every
  `/api/v1` route as before.
- A project with `goals` off answers 404 on `/goals` and shows no Goals link,
  and `mb check` accepts `{"app": "goals"}` in its shell groups, which a custom
  frontend still reads.
- An alert email for a project with `catalog` off and a `metric` template links
  to the template; with `metric: null` it carries no link.
- A planted `fetch("/api/v1/x")` in `apps/web/src` fails the contract test.
- A service account fetches `/api/v1/openapi.json` from a running stack and the
  bytes equal the released document; a signed-out caller gets 401.
- The example project passes `mb check --all` with and without a `ui` block
  (rule 9).

## Question for Martin

None open. D10 was the one question: on 10 December 2026 Martin decided to
publish both packages at each release, the tokens as `@enum-studio/tokens`,
through npm trusted publishing from the `npm` environment.
