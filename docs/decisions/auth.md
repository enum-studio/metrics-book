# Sign-in and sessions

## Bound Cerbos decisions before sending them

Each authorizer admits 8 calls, queues at most 512 more in arrival order,
and refuses a full queue immediately with `AuthorizerUnavailable` (503).
Waiting expires after 10 seconds without sending a call. The existing 2-second
decision deadline starts at admission. Every exit releases the slot. There is
no decision cache. Production creates one authorizer per api process.

Measured 2026-11-02 on Node 24.20.0, Cerbos 0.57.0, the example policies,
and compose's 0.5 CPU / 256 MiB limit: 369 calls of 50 resources each gave
101 calls/s serially, 127 at concurrency 8, and 127 at 16, for `viewer`.
At 8 the slowest call took 107 ms; Cerbos used 1.51 CPU seconds in 2.91
seconds, against Node's 0.37 CPU seconds. Cerbos's CPU quota limits throughput.
The SDK uses HTTP fetch on port 3592, not an HTTP/2 client; Cerbos's internal
HTTP-to-gRPC gateway can still report gRPC cancellation. At 369 concurrent
calls, 159 timed out. Admin measurements gave 122 calls/s at concurrency 8.

One real template describe (`ecommerce_sales`, 8 datasets) made 2 Cerbos calls:
one decision and one visibility batch. Five viewer describes took 860 ms cold
and 49-62 ms warm, including anfra and Postgres; Cerbos took 7-10 ms total.
Eight active calls keep throughput near its plateau with ample deadline margin.
The queue fits the 369-call burst; 512 calls drain in about 4 seconds at this
rate, leaving margin inside the 10-second wait. These are measurements, not a
latency guarantee. Since the ceiling on assistants (`assistant-ceiling.ts`) one
that acts for a person asks a second question beside each. Both go in one call up
to 25 resources; a larger one takes two places, so of the largest calls the queue
fits 260 from assistants. A burst above that is refused like any other, with 503. Queueing happens before database checkout in describe and
catalog reads, after rate-count statements have released their connections.

Visibility submits all batches together and refuses the whole list on any
failure. Each batch has its own bounded wait and decision deadline, not a
shared 2-second list deadline. The concurrency test still proves submission
overlaps, rather than multiplying a slow batch's delay by the batch count.
Stops being right: multiple authorizers or api replicas share one Cerbos,
its CPU limits or policies change, or measured queue drain approaches 10 seconds.
Remeasure before changing these limits; sustained floods can deny service but
cannot turn a missing decision into an allow.

## Session tokens are stored raw

**Better Auth keeps each session's token in `session.token` as it is, not as
a digest.** This departs from the spec's line on tokens and credentials
("digests or public keys only at rest"). Martin approved it on 10 November
2026, in the Phase 8 pull request.

It holds because no way in accepts the token alone. The session cookie
carries the token with an HMAC of it under `AUTH_SECRET`, and Better Auth
reads no session from a cookie whose signature fails. The bearer plugin, the
one way Better Auth takes a token from the `Authorization` header, is not
installed. `src/auth/dev-sign-in_security_test.ts` proves it: the raw token
from the table, sent as a bearer or as an unsigned cookie, gets 401 from
`/api/auth/list-sessions`, and the signed cookie gets 200. Someone who reads
the table therefore also needs `AUTH_SECRET` to use a token.

On a plain-http base URL the session cookie is named `better-auth-<port>.session_token`
(`cookiePrefixFor` in `src/auth/auth.ts`), not `better-auth.session_token`: a
browser scopes cookies by host and not port, so two stacks on `localhost`
would otherwise overwrite each other's cookie and sign each other out. Over
https the name is `__Host-better-auth.session_token`.

**Why `__Host-`, since 23 December 2026.** An app of the project may run at
`purchasing.example.com` beside `metrics.example.com`. Browsers treat the two as one
site, so `SameSite` does not keep them apart, and a sibling host can set a
`__Secure-` cookie for the whole domain. A `__Host-` cookie only this host can
set, as long as every parser agrees on what a name is. Hono trims space and tab
from it, Better Auth everything JavaScript calls space, so a sibling's cookie
named U+00A0 and then `__Host-better-auth.session_token` was a session to Better
Auth. `src/http/cookie-header.ts` therefore rewrites the header before anything
reads it, and keeps only names that are plain ASCII tokens. It goes when Better
Auth trims as RFC 6265 says and something else refuses one of our names sent
twice. Better Auth writes one prefix by itself, `__Secure-`, so `createAuth` turns
that off, puts `__Host-` in `cookiePrefix` and sets Secure itself. The
known-device cookie keeps its name, because `__Host-` demands `Path=/`. The old
session cookie is not accepted for a while beside the new one: a sibling could
plant it. It is cleared, and everyone signs in once more.

Better Auth 1.7.16 has no option to hash session tokens. Holds until it gets
one, or until the bearer plugin or any other way to present a token is added:
that change must take the signature too (`requireSignature: true` on the
bearer plugin), or store digests.

Since migration 0036 the backup role cannot read `session`, so a backup
holds no token. Impersonation adds one more raw token: the admin's own
session token, inside the signed, httpOnly `admin_session` cookie, so that
returning restores the admin's session. The browser already holds a raw token
in the session cookie, so this cookie exposes nothing new. Martin approved it
on 10 November 2026 with the stored token.

## AUTH_SECRET also keys the opaque dbt test ids

The model tests route shows a test whose details a reader may not see under
an opaque id: an HMAC of dbt's id under a key derived from `AUTH_SECRET` by
HKDF with the label "metrics-book model test ids"
(`apps/api/src/services/model-tests.ts`, `modelTestIdKey`). The key is never
stored. Whoever holds `AUTH_SECRET` can confirm guessed test arguments behind
those ids. Holds while those ids carry nothing a holder of `AUTH_SECRET`
could not already read with the token issuer's signing key it decrypts.

## What a sign-in proves, and how long it holds

The access check reads facts that each sign-in writes onto the user row
(`email_verified_at_sign_in`, `domain_verified`, `groups`, `provider`), never
Better Auth's `emailVerified`: Better Auth keeps that one true once set for
an address, whatever a later sign-in says. Better Auth also rewrites `email`
at every sign-in, verified or not. So a row is made, and an address is
taken, only when the provider verified that address in that sign-in: a
`user.create.before` hook and a `user.update.before` hook both refuse
otherwise, and the person is told why. The row keeps the old address. The
email column is unique, so an unverified address on a row would lock its real
owner out of signing in for good. **The identity provider must therefore send
`email_verified: true` in the ID token**, or nobody signs in through it. A
rename to an address another person holds is refused in a sentence too
(`validateUserInfo`, which sees the person's id before any write).

- **Sessions last one day and never slide** (`expiresIn` 86400,
  `disableSessionRefresh`). The facts are written at sign-in, so a session
  that slid for a week would outlive a removed rule or a dropped group.
- **A rule that names an address names a provider too.** The example
  project's dev rule says `provider: dev`. The address alone proves nothing,
  because any provider can assert any address as verified.
- **At most 256 groups**, refused with a sentence before the write for a new
  person and an existing one alike.
- **`POST /sign-in` refuses `Sec-Fetch-Site: cross-site`** with a 403, so
  another site cannot start a sign-in for a visitor.

### Microsoft

Entra's `email` comes from the `mail` attribute, which a tenant admin can set
to any domain, and a B2B guest carries the resource tenant's `tid`. The email
and the domain are verified only when `tid` is the configured tenant,
`xms_edov` is `true` and `acct` is `0` (a member). A token without those
claims proves neither, so nothing that needs a verified email or domain
matches. A missing `acct` counts as a guest, because the claim cannot rule
one out.

**The operator must add the `xms_edov` and `acct` optional claims to the ID
token in the app registration** (Token configuration, Add optional claim,
ID). Without them no Microsoft sign-in matches an email or domain rule.

## The project declares its sign-in options

`stack.yml`'s `sign_in.providers` lists the options the sign-in page shows,
in order, from `google`, `microsoft`, `oidc` and `password`;
`sign_in.oidc_label` names the OIDC button. `password` needs no client and is
never on without the block (`password_sign_in.md`). The api reads the block from the project in its image
(`apps/api/src/auth/sign-in-declaration.ts`) and shows exactly that list. It
refuses to start when a declared option lacks its client id or secret, and
when a client is set for an option the list does not declare. Before this,
an option was on whenever both its client variables were set, so what people
saw depended on which secrets were present, and nothing reviewable said what
was meant to be on.

The core's `core.yml` gives each client name `only_when: {sign_in.providers:
[<option>]}`. An undeclared option's names are inactive: `mb build` does not
pass them to the api, and `mb secrets check` refuses them where they are
stored; under sops, so does `mb check`. A declared option's names are
required, and under sops `mb check` refuses a declared option whose client is
not stored. So the file,
the stored names and the running api agree, and each layer refuses on its own.

The development sign-in is not an option here. It keeps its three locks
(`NODE_ENV` development or test, `ALLOW_DEV_SIGN_IN=1`, a loopback
`PUBLIC_BASE_URL`), so no declaration can open it in production.

Without the block, every option whose client is set is on, as in 0.1.0
(password, which has no client, stays off), and
the api logs a warning at start. That keeps existing projects starting with
no migration; `mb init` writes `sign_in: {providers: []}` so new projects
declare from the start. Stops being right: at the next project format, where
the block should become required with an `mb upgrade` migration, or when the
api offers a sign-in option that is not one client pair.

## The OIDC issuer is not fetched through the guarded fetcher

**This departs from `docs/security/agents.md` section 4 and threat model B6,
which send every outbound request through the guarded fetcher. Martin
approves it in the pull request that brings it.**

OIDC_ISSUER is the operator's own configuration, never a client's, and an
identity provider inside the cluster legitimately sits at a private address,
which the guarded fetcher refuses. So `src/auth/oidc-discovery.ts` calls
`fetch` itself, and semgrep's rule for `fetch` excludes that one file and
says why. These bounds stand in for the guard:

- At start-up the api fetches the discovery document and the key set once,
  each with a 10 s deadline, a 1 MiB cap and no redirects. It refuses to
  start unless `issuer` equals OIDC_ISSUER and the authorization, token and
  `jwks_uri` endpoints are https. Plain http passes only for a loopback host
  when NODE_ENV is development or test.
- The authorization and token endpoints it checked are handed to Better Auth
  as given, so those are the ones used.
- **Better Auth 1.7.16 verifies ID tokens only with the issuer and keys of
  its own discovery**, which it fetches with no deadline and follows
  redirects for. That copy cannot be replaced, so it is held to the checked
  one before the api serves anything: it must be built within 10 s, name the
  checked issuer, and hold a key set, fetched at that moment, equal to the
  checked one. Otherwise the api refuses to start. After start-up, Better
  Auth refetches the keys from its copy of the URL with jose's 5 s timeout,
  and checks every ID token's issuer, audience and nonce.
- The URL is never client-chosen: no runtime provider registration.
- Sign-out ends only the api's own session (`disableProviderLogout`): the
  provider's `end_session_endpoint` is neither compared nor checked, so it is
  never followed.

What does not hold: the token exchange has no deadline. That is Better
Auth's, and it predates this issue. A key set that rotates between the check
and the confirmation stops start-up, and a restart fixes it.

The exception is this one issuer. Everything else the api fetches still goes
through the guarded fetcher.

## The OAuth provider for MCP clients

Better Auth's OAuth provider through its MCP plugin, with Client ID Metadata
Documents and the jwt plugin. Resources are `<PUBLIC_BASE_URL>/api/mcp` and
`/api/v1`; every `resource` on an authorize or token request must be exactly
one of them, and a client is linked only to `/api/mcp`.

- **Only public clients register** (`token_endpoint_auth_method: none`). A
  before-hook on `/oauth2/register` refuses a back-channel logout address,
  keys (`jwks`, `jwks_uri`), post-logout redirects, any other
  authentication method and `require_pkce: false`. Better Auth fetches a
  `jwks_uri` and POSTs logout tokens with the global `fetch`, past the
  guarded fetcher, so a confidential client would reopen the request forgery
  the guarded fetcher closes. Migration 0007 (a new file, because 0006 may
  have run) adds `CHECK (backchannel_logout_uri IS NULL)`, beside the check
  that refuses `skip_consent`.
- **Every connector grant carries `offline_access`.** MCP clients ask for
  exactly the resource's `scopes_supported` (SEP-835), and Better Auth issues
  a refresh token only with `offline_access`, so a connector that asked for
  what it was offered lost its connection with its first access token. The
  resource metadata lists `offline_access` (Claude and ChatGPT ask for it
  when it is listed), and the authorize hook adds it to any grant a person
  gives a client for `/api/mcp`. The hook reads and writes nothing: Better
  Auth 1.7.16 stores every dynamic and metadata-document client with the
  full registration scope set, and migration 0117 widened the rows stored
  before it once, so the provider's own scope check passes. Not the REST
  API's resource, the CLI or a service account. The consent screen lists it,
  and a remembered consent without it asks again. The paragraph below bounds
  a refresh token's life.
- **A connector stays connected for 30 days (Martin, 9 December 2026).** A
  person adds Claude or ChatGPT once; asking again every day made connectors
  feel broken. A connector lasts at most 30 days from the sign-in that
  connected it (the refresh token's `auth_time`, carried across rotations;
  none is refused), and no longer depends on the browser session that
  approved it: signing out of one browser, or that session passing its day,
  leaves the connector connected. Then it asks for one Reconnect. Its access token still names that session
  while the row exists (`sid`), and Better Auth signs `sid` null once the row
  is gone; a token with no `sid` claim at all is still refused. What ends a
  connector: 30 days from its sign-in, the person disconnecting it, an admin revoking
  it, Sign out everywhere or a password reset (both end every grant), a
  disabled client, and an access rule that no longer names the person, each
  at the next request (`credentialPrincipal`) or refresh (`requireLiveGrant`,
  admit). The cost: the facts a sign-in proved (verified email, domain, IdP
  groups) are read again only at a sign-in, so a person offboarded at the IdP
  keeps a connector for up to 30 days. Removing them in Access, or revoking
  the connection, ends it at once. Better Auth's `revoke-sessions` and
  `revoke-other-sessions` end browser sessions only; Sign out everywhere is
  what ends connectors. Writes the database checks (`record_apply`,
  `alert_follow_up_explain`, `team_alert_apply`, `team_alert_mute_apply`)
  take a connector's live grant as the credential, named by its client, in
  place of the session it no longer has (`connector_grant_live`, migration
  0118): the person is not suspended, the client is enabled, the consent
  stands, and an unrevoked, unexpired refresh token of that person and client
  comes from a sign-in under 30 days old and not from an impersonation. A
  revoke and Sign out everywhere delete the consent and the refresh tokens,
  so they end it in the database too. Like the session check, it proves only
  that such a grant exists now: the api checks the token's own issue time
  against a revocation (`connectionEnded`), and the database is not passed
  it, since `api_rw` chooses every argument and can read those rows anyway.
  A grant writes over MCP only: a connector is linked to `/api/mcp` alone.
  A connector with no refresh token writes nothing to these functions; every
  MCP grant carries `offline_access`, so none lacks one today. The audit row
  of a connector's write names its client and request, not the sign-in
  behind it. The browser and the CLI still write only on their live session. It stops being right if 30 days of IdP
  lag is too long for an organisation; then shorten `CONNECTOR_SECONDS` and, in a new migration, the interval in `connector_grant_live`. The CLI is unchanged: its refresh tokens end with the session
  that approved them, a day at most.
- **The metadata says only what runs.** No `openid` scope (MCP needs no ID
  token; with it Better Auth adds its userinfo URL as a second audience and
  advertises OIDC features this server lacks). The two well-known documents
  are cut to an allowlist of keys, with `none` as the only
  `token_endpoint_auth_methods_supported`.
- **A URL `client_id` is not resolved before a sign-in.** An authorize
  request for one, with no session, is answered with a redirect to
  `/sign-in?return=<the request's own /api/auth/oauth2/authorize address>`:
  no fetch, no client row, and nothing signed. The return address is
  unsigned and trusted with nothing: `POST /sign-in` hands it to Better Auth
  as `callbackURL` only if it starts with that authorize path (Better Auth
  checks `callbackURL` against its trusted origins too, and refuses an
  off-origin or protocol-relative one with a 403; both are tested). After
  sign-in the browser asks again with a session, and the provider resolves
  the client, checks the redirect URI and signs the consent query itself.
  An earlier version signed the query before any of that, so `/consent`
  trusted a request nobody had validated; there is no replicated signer now.
  `/consent` accepts only the provider's own signature.
- **A registration nobody allows is removed after 30 days.** `db/migrate.ts`
  does it when the api starts, as the tables' owner, so the api itself holds no
  right to delete a client. A row stays while it has a consent, a token or a
  revocation, or is disabled: a revocation still refuses the tokens issued
  before it, and a client removed with its revocation could register the same
  address again. An app that comes back after its row is gone registers anew.
  At most 10,000 go at one start. A failure is logged and never keeps the api
  from starting.
  Nothing is removed between two starts. The per-origin fetch policy is
  lowered to what one real client needs (2 in flight and 6 a minute for an
  origin), and a signed-in person (one a rule names) or dynamic
  registration's rate limit (5 a minute for an address) bounds how many are
  made. It stops being right when an api runs for months while many register;
  then the same clean-up runs on a schedule.
- **Every answer to a client is on record before it counts.** Allow and Deny on
  the consent page and the device page each write one `approve_connection` row,
  and an answer whose row cannot be written is refused. The row comes first
  because a consent or an approved code cannot be taken back quietly once a
  client may have used it. So a row can stand for an answer the provider then
  refused. It stops being right when the provider can store its answer and the
  row in one transaction.
- **A session ends before its row is written.** Signing out and ending a session
  each write a row, but a log that fails never keeps a person signed in: the
  failure goes to the api's own log. It stops being right when an organisation
  must prove every sign-out; then the delete and the row need one transaction.
- **The consent page** shows a client's name capped at 64 characters, without
  control or bidi characters, inside `<bdi>`.
- **The consent page asks what an assistant may do, app by app.** A client that
  asked for `apps:use` gets a switch for each app, outside service or `Records`
  in which the person has a tool: Off, Look, or Look and ask where something asks.
  It stands as stored, Off at first. The switches are radio buttons, so the page
  still runs no script. For an assistant that reads metrics, the two lists and the
  addresses are under "All the details". Who asks, that nobody here runs it, where
  the answer goes, that it sees people's names and what it may write stay in view.
  The answer is checked against the person and the files again. One app or level
  that is not offered, or given twice, refuses it whole. A consent without
  `apps:use` ends the choices of an earlier one. A client that the person already
  allowed the same scopes is not asked again, and keeps its choices: they are in
  view under Settings, My connected apps. Under an outside service that Look sends
  typed values to, a line says so (`sends_out`).
- **An answer is stored in two steps, and one that cannot be stored ends the
  connection.** The provider keeps its consent in a transaction of its own, so
  holding back the code is not enough: the client would get one on its next try,
  with no page. What the answer takes away is stored first. If that fails, the
  provider is not asked and nothing was approved. Once the provider took the
  consent, the whole answer is stored. If that fails, or the provider answers an
  Allow without a code, which it can after its consent is written (its lookup of the
  client may ask the client's own host), the grant is ended as the
  person's own disconnect ends it (`endGrant`, audited as `revoke_connection`), an
  earlier grant of the same client included, and the page says to connect again. If
  ending it fails too, the page says that the client may be connected and where to
  disconnect it, and this answer carries no code. What the api cannot undo is its
  own stop between the two steps: the consent then stands with no more than the
  person had chosen both before and now, which for a new client is Off everywhere.
  A 401, a 403 and a 503 come before the consent is written and end nothing. Where the
  client cannot be read when an Allow arrives, the provider is not asked.
  It stops being right when the provider can store its answer and the choices in one
  transaction.

What does not hold, yet:

- **One EdDSA signing key**, encrypted in `jwks` under `AUTH_SECRET`. Changing
  `AUTH_SECRET` makes the key unreadable and signing fails. A rotation plan
  (a second key, a grace period) is owed. Storing a private key departs from
  rule 7 (digests or public keys only); Martin approved the exception on
  11 November 2026, and rule 7 names it.
- **A consent never expires and is not bound to a redirect URI.** A CIMD
  client that changes its `redirect_uris` keeps the consent it was given
  until an admin revokes it.

## Verifying access tokens, and the MCP connector

`src/auth/authenticate.ts` turns a request into a `Principal`; `/api/mcp`
(`src/mcp/endpoint.ts`) is behind it. The connector takes a Bearer access
token only, never the session cookie: a cookie is ambient, and the connector
has no CSRF defence of its own beyond the Origin check below.

- **Each check is a named call.** `jose.jwtVerify` does the signature with
  `algorithms: ["EdDSA"]`, `issuer`, `audience` (the route's resource URL,
  never the base URL), `typ: "at+jwt"`, `exp` with a 5 s leeway, and
  `maxTokenAge` of the access token's hour, with `exp` and `iat` required.
  Our own code adds: `aud` is one string, `exp - iat` is at most an hour, and
  `azp`, `sid`, `scope` and `sub` are strings.
- **Every request is checked against the database too**, not only the
  signature: the client named by `azp` must exist and not be disabled, the
  session named by `sid` must be live and belong to `sub`, and the person's
  row must still be named by a rule. A sign-out, a deleted client or a
  removed rule therefore stops the token at its next request, not at the end
  of its hour. Any failure is the same 401 `invalid_token`, so a refusal does
  not say whether a person exists. `insufficient_scope` (403) is decided last.
- **Keys come from Postgres, not over HTTP.** The `jwks` table is read in
  process and kept for 60 s. A `kid` the cache has not seen reloads it, at
  most once every 5 s, so a new key verifies within seconds of its first use.
  Reads are single-flight: requests that arrive while one is under way wait
  for it, so any burst of junk key ids costs one query, and a stream of them
  at most one per 5 s (tested with 50 at once). A key removed from the
  table stops verifying within 60 s. Keys retired more than an access token's
  life ago are left out: Better Auth publishes a retired key for 30 days, and
  that must not stretch a token's life. A token with no readable header or
  `kid` is refused before any database work.
- **Origin and Host.** A present `Origin` other than the public origin is a
  403 before the token is looked at (MCP transport spec), and the SDK's
  `enableDnsRebindingProtection` allows only the public `Host`, compared
  exactly. The reverse proxy must pass `Host` through unchanged: Caddy does by
  default, nginx needs `proxy_set_header Host $host;` beside `proxy_pass`. No CORS is served on `/api/mcp`, so no browser page of
  another site can read an answer; a browser-based MCP client cannot work.
- **No bearer sent is not an invalid token.** Another scheme or an empty
  `Bearer ` gets a plain challenge without `error="invalid_token"` (RFC 6750).
- **Metadata.** Only `/.well-known/oauth-protected-resource/api/mcp` is
  served (RFC 9728); the bare name would have to name the origin as its
  resource. The 401 challenge points at the served one. A project open without
  sign-in serves neither (Open the sample demo without signing in). `/api/mcp/` with a
  trailing slash is a 404.
- **Stateless.** Each POST is its own SDK server and transport; GET and DELETE
  are 405. MCP protocol 2025-11-25 is what SDK 1.32.2 negotiates: an
  `initialize` naming 2026-07-28 is answered with 2025-11-25, and a later
  `Mcp-Protocol-Version: 2026-07-28` header would get a 400 from the SDK.
- **Phase 5 tools must never log `extra.requestInfo`.** It holds the raw
  Authorization header, so it would put the access token in a log.
- **People's access is database state.** Admission and every credential read
  resolve current grants through SQL. Revocation takes effect on the next
  request. Service-account declarations remain in the image and load at start.
- **Not done yet:** a rate limit on `/api/mcp`.

## Ending a connection

`DELETE /api/v1/admin/connections/:id` ends an OAuth grant or a CLI sign-in
in one transaction: the consent, the token rows, the pending codes, and an
`oauth_revocation` row written last. The threat model (B1) has the full
rules; these are the choices behind them.

- **The consent is the boundary, the revocation row the backstop.** Better
  Auth keeps pending codes in `verification`, tied to nothing
  (better-auth#11318), so a code read just before the revoke can still be
  redeemed after it. An access token therefore works only while a consent
  made no later than the token exists. A token from a raced code fails
  however late it is redeemed, and approving the client again does not
  revive it. Stops being right: when Better Auth ties codes to the consent
  and deletes them with it, the consent check at each request could go.
- **One 5 s margin.** A token issued up to `revoked_at` plus 5 s
  (`CLOCK_TOLERANCE_SECONDS`) is refused. It is the one stated clock skew
  limit between api instances and Postgres, the same 5 s as the token
  verifier's `exp` leeway. Stops being right: if instances run on hosts
  whose clocks may drift further apart, which one VM does not.
- **The CLI has no consent, and needs none.** Its tokens are bound to the
  approving session (`sid`), and a device exchange takes its issue time in
  the same step as it claims the code. In Better Auth 1.7.16 that is
  `redeemDeviceCode` (device-authorization `routes.mjs`) and the first line
  of `createUserTokens`. A held exchange therefore carries an issue time from
  before the revoke, and the revocation row refuses it. **On any Better Auth
  upgrade, read those two places again**: a database wait between the claim
  and the issue time would reopen the race, and the test holds the exchange
  only after the issue time is set.
- **Every check runs on the deadlined pool** and answers 503 when it cannot
  read, so a stalled database refuses rather than waves a token through.
  The refresh grant's check still surfaces as Better Auth's 500; it refuses
  either way.
- **`api_rw` may delete a consent.** That grant exists for the revoke alone;
  the earlier test that refused it was replaced by one that proves the
  revoke. Stops being right: a `SECURITY DEFINER` function for the revoke
  would let the grant go, if a second deleter of consents ever appears.

## A held credential

A signed-in person's request used to read four to six rows before any route
ran: the session by its token, the session again, the person's row, their
role assignments, and for a connector the client, its revocations and its
consent. `apps/api/src/auth/credential-hold.ts` now holds the principal a
person's credential resolved to, in process, under a digest of the exact
cookie or bearer token, and a request makes one read instead.

- **Validity is a change record, never a timer.** Every statement that
  writes `session`, `access_assignment`, `oauth_client`, `oauth_revocation`,
  `oauth_consent`, or the columns of `user` a credential reads, records itself
  in the `auth` domain of the shared change record in its own transaction (the
  same mechanism as the catalog version). The read returns a mark of what is
  committed now, taken before the credential is resolved, and whether anything
  changed since the mark the held principal was resolved under. Sign-out, an
  admin ending a session, a role or rule change, a ban, a disabled client, a
  revoked connection and a removed consent are each such a write, so each
  takes effect on the very next request.
- **The order is what makes it exact.** A change that commits between the
  mark and the resolve is seen by the resolve. One that commits after it is a
  change since the mark, so the next request resolves again. A missing or
  compacted record answers changed, never unchanged.
- **Two more bounds.** A held principal is used only before the credential's
  own end and for at most 60 s after it was resolved. A session ends at its
  `expires_at`; a token at its `exp` plus the 5 s tolerance, or at its
  session's `expires_at` when it lasts only as long as that session (the CLI
  and declared apps), since a session reaching its end writes nothing.
- **One cookie, one key.** A session is held only when the request names the
  session cookie once and Better Auth's cookie parser reads the same value
  as Hono's, so the key is always the cookie Better Auth resolved, and only
  when the cookie's signature verifies under the secret Better Auth signs
  cookies with (`AUTH_SECRET`, or the first of a rotation list), computed as
  Better Auth computes it (`signedCookie` in `auth/authenticate.ts`). A
  forged or garbage cookie is refused before any database statement, as it
  was before the hold (`http/anonymous-limits_security_test.ts`).
- **What is held.** A person's session or token that resolved to a principal.
  Never a refusal, an API key (its rate limit and last-use stamp run per
  request), a key pair, an export render token, an impersonation or an
  anonymous caller. Every request gets its own copy, so a request that
  narrows its principal changes no other request's.
- **Every change empties every holder.** The record is per domain, not per
  person, so one person's sign-in makes every held credential resolve again.
  Sign-ins are rare next to reads, so that costs little. Stops being right:
  if sign-ins become frequent enough that most reads miss, record the person
  with the change and compare per person.
- **Nothing new is stored.** The key is a SHA-256 digest of the credential,
  the principal holds no secret, and the hold lives in one process's memory
  (rule 7 is unchanged).

## Service account credentials

Key pairs and API keys (threat model B1) share these choices.

- **The database clock dates a key.** `api_rw` may not write `created_at`,
  so a caller that bypasses the handler cannot back-date a key past its age
  limit.
- **Removing a declaration revokes its keys, disabling first.** One
  transaction disables the account, which waits for any key insert in
  flight, then revokes the keys in a statement of its own that sees that
  insert. A key also counts only when made after the account last became
  allowed (`enabled_at`, set by a trigger), a backstop for a key that
  slipped past.
- **Only a person manages credentials.** A service account holding `admin`
  gets the same audited 403, so no agent with a service account can mint
  itself a key (rule 14).
- **Failed keys are counted per address, with no global ceiling.** A
  ceiling would let anyone with many addresses lock every key out. IPv6
  counts by /64. Stops being right: if a flood from many networks ever
  loads the limiter's pool enough to matter, which its deadlines contain.

## Declared apps act as the person signed in

A project's own frontend shows each person their own numbers by signing them
in. It is declared in `access/apps.yml` and becomes the OAuth client
`app:<name>` (headless contract spec, D9).

- **The project declares the app, in git.** No registration endpoint makes
  one: the api makes, changes and removes the clients at start, and a check
  constraint (migration 0121) refuses the `app:` prefix to any client of
  another shape, so dynamic registration and metadata documents cannot take
  it. A reviewed pull request is the only way to add an app, a redirect URI
  or an origin (rule 14).
- **A public client with PKCE, like a connector.** No secret to leak from a
  browser. `S256` only, exact redirect URIs, consent on our own page, which
  names the app.
- **`/api/v1` only, read only.** The token's audience is the REST API, never
  `/api/mcp`; its scopes are at most `metrics:read`, `offline_access` and
  `profile`, refused beyond that at authorize, at the token endpoint and on
  every request, where a write route is refused too. A person's own lists
  (pins, saved items, recents, home choices), read or written, and every
  personal write (alerts, follows, preferences) stay with the person's own
  sign-in: a browser session or the CLI.
- **It is held to the ceiling on assistants, unless it says otherwise.** The api
  cannot tell a portal a person looks at from one that hands what it reads to a
  model, so the declaration says it: `used_directly: true`, reviewed in git
  (`docs/decisions/access.md`, "A person's assistant is asked about twice").
- **`profile` reads the person's own profile.** A token that holds it reads
  `GET /api/v1/me`, the same answer the person's session gets and nothing
  about anyone else, so an app can show who signed in. A token without it,
  an API key, a service account's, the CLI's and a connector's are refused
  there.
- **No audit log and no operations.** An app reads what the person may read,
  minus the admin reads (the audit log, Access and the usage report) and the
  stack's operations, which an app token is refused like a connector's, whatever the person's roles. Those reads stay
  with a browser session and `mb`: a script on an app's origin, or a
  compromised app server holding refresh tokens, must not get an admin's
  view of every principal or an operator's view of the stack.
- **It outlives the Metrics Book session, as a connector does (#224).** A
  portal must not sign people out when their Metrics Book session ends. The
  grant still ends at 30 days from the sign-in, when the person or an admin
  ends it, when the app ends it, when no rule names the person, and when the
  app is no longer declared, at the next request after the deploy.
- **The app can end its own grant (RFC 7009).** The authorization server
  metadata names `revocation_endpoint`, with `none` as its one
  authentication method, and it is served to declared apps alone, so a
  browser app's sign-out ends the grant instead of only dropping the tokens.
  The app sends its `client_id` and either of its tokens in a form; either
  token ends the whole grant as ending it under Settings does (`endGrant`,
  in one transaction behind the person's issuance barrier, audited as
  `revoke_connection` before and after), so the access token fails at its
  next request and the refresh token is refused. Ending only the access
  token would need a deny list per token, and RFC 7009 lets a server end the
  grant behind it. An app's own token, another app's, an expired one, one
  from a grant already ended, a rotated refresh token and one never issued
  get the same empty 200, so the answer never says whether a token exists,
  and only the app's own token of its live grant has an effect: an access
  token kept from an ended grant cannot end the grant the person makes
  next. Any other client, the CLI, a connector, a service account or an app
  no longer declared, is refused with `invalid_client` and 400 before its
  token is read: their connections end under Settings or through `mb`. RFC
  7009 section 2.2.1 answers errors as RFC 6749 section 5.2 does, where a
  client the server cannot authenticate is `invalid_client` (400 when it
  sent no Authorization header, as the token endpoint answers an undeclared
  app); `unauthorized_client` is for an authenticated client asking for a
  grant type it may not use. Better Auth's own revocation handler never
  runs, since it keeps the consent and cannot end a JWT.
- **Only a revocation that ends a grant is audited.** A refused revocation,
  or one that ends nothing, names no verified actor: the `client_id` is
  public and the token is not the sender's own live one, so an audit row
  would name a person who did not act, and anyone could add rows to the
  audit log. The request log keeps each request with its status. Stops being
  right: if revocation ever takes a client credential, which would name who
  asked.
- **CORS for an app's own token from its declared origins, without
  credentials.** On `/api/v1/*`, the token endpoint, the revocation endpoint
  and the authorization server metadata only. The brand's font files answer
  those origins too (`docs/decisions/brand.md`). On `/api/v1` the answer is
  readable cross-origin only when the bearer is a token of an app that
  declares the request's origin. At the token and revocation endpoints,
  which a public client calls with no credential header, the origin check
  lets a declared origin through only when the form's one `client_id` names
  an app that declares that origin, and the answer is readable only then:
  app A's page cannot refresh, exchange or revoke with app B's `client_id`,
  so it can neither read nor rotate nor end what B's client was given. A
  form with no `client_id`, a repeated one, another kind of client's or one
  longer than 16 KiB is refused there with `origin_refused`. The origin
  check reads that from a copy of the body, at most 16 KiB and only from a
  declared app's origin without the session cookie, so the route reads it
  as sent and nothing else from another site is read before the check
  passes; CORS decides once the route has answered and reads no body. The
  metadata (`/.well-known/oauth-authorization-server/api/auth` and the same
  document under `/api/auth`) is public and the same for everyone; it gets
  CORS for a declared origin, so an app's page can discover the endpoints
  with a standard OAuth library. We chose the declared origins over `*`:
  `*` would expose nothing more, but one rule (CORS for declared origins
  and for nothing else) is easier to review than an exception, and no
  undeclared page can sign anyone in anyway. The api reads the token's `azp`
  without trusting it, which is enough: CORS decides only readability, and the
  route still verifies the token, so a forged `azp` buys a readable refusal.
  An API key, the CLI's token or another app's token from a declared origin
  gets no CORS, and the origin check refuses its writes, so a browser-held
  service-account key does not work there. A preflight carries no
  credential, so it is answered for every declared origin. A browser never
  sends or reads with our session cookie cross-origin: a request from a
  declared origin that carries the cookie gets no CORS headers, and a write
  with it is refused by the origin check, so an app calls only with its own
  token.
- **The cross-site rule guards the cookie, not a bearer token.** Routes
  that refuse a request whose `Sec-Fetch-Site` is not `same-origin`
  (`http/same-origin.ts`, `cookieCrossSiteRefusal` in `app.ts`) do so only
  when the request names no bearer credential. A browser sends that header
  with every fetch, so an app's page on `localhost:5173` against a stack on
  `localhost:8787` (same-site) or on its own domain (cross-site) would
  otherwise be refused on `/me` and `/query`. A request with a bearer token
  is decided by that token alone and never by the cookie, and another
  site's page cannot make a browser send a token it does not hold, so the
  rule has nothing to guard there. The sign-in, consent, password and device
  forms keep the rule for every request.
- **Taken exactly as written.** A redirect URI or origin that a browser
  parses to another string (a backslash, a missing `//`, a Unicode host) is
  refused by `mb check` and at start, so it goes where a reviewer reads it
  going.
- **What only the deployment knows is refused at start.** The project files
  do not name `PUBLIC_BASE_URL`, so `mb check` cannot refuse an app on the
  stack's own origin, which would run as our own pages do, nor plain-http
  loopback (`http://localhost`, `http://127.0.0.1`, `http://[::1]`) on a stack served over
  https, where any local program could take the code. The api refuses both.

Stops being right: when Better Auth or MCP's authorization profile gives
registered clients a resource-scoped grant we can rely on, or when an app
needs to write as the person; either is a new decision, with its own review.

## An app with its own backend gets a statement, not an access token

An app of `apps/<name>.yml` needs to know who sits in front of it. It gets a token of
its own kind from `POST /api/v1/apps/{name}/token`, signed with the token issuer's
EdDSA key (`src/auth/app-token.ts`). An access token was rejected: it would let the app
read `/api/v1` as the person, and a second key would need a second published set and a
second rotation.

The two kinds cannot be exchanged. The header type is `mb-app+jwt` and not `at+jwt`, the
issuer is the base URL and not `<base URL>/api/auth`, the audience is the app's origin,
and `use` is `app`. It lives 60 seconds and has no refresh: the shell asks again, and
Cerbos decides again.

Only a person's own browser session gets one. The signing call has no path, so nothing
but the service that decides can reach it.

Holds until the issuer has a second key. Then both must be published while either signs.

## Open the sample demo without signing in

Martin decided on 2 November 2026 that the public demo opens directly, with
no sign-up, sign-in or button. Copy Grafana's `auth.anonymous`: the project
file `access/anonymous.yml` and `ALLOW_ANONYMOUS_ACCESS=1` must both be set.
The flag without the file stops startup. Other deployments stay closed.
The fixed anonymous principal has viewer roles from the file, no client id,
and the door as via. Cerbos and the data audit apply as for any principal.

An explicit method and path list opens read routes, query POST and MCP.
Everything else remains closed, including preferences, admin and ops.
A bad bearer, API key or session is refused. A dead session cookie on a
screen redirects to sign-in, so an expired credential never becomes an
anonymous grant. Removing that cookie opens the demo again. Sign-in stays
for operators at `/sign-in`, with no sign-in link on the demo. Dynamic registration and CIMD are disabled on an open demo.
So an open demo publishes no resource metadata for `/api/mcp` and its 401 names
none (29 December 2026). `codex mcp add` found the document, tried to register
and ended with an error, though every tool answers without a token. The
authorization server's own document stays, for operators and service accounts:
no MCP client looks for it without the first. Revisit if operators of an open
project need to connect an assistant as themselves.
Anonymous CSV URLs use the normal authenticated result route, without a
credential-bearing link. All visitors share the sample result principal.

The required `anonymous_access` check runs on every change whenever the file
exists and cannot be disabled through `checks.off`. It permits viewer only,
data, policy and page files byte for byte from the installed sample template or mb init,
the default DuckDB warehouse, no search provider and no project secret
declarations. The one app it may add is in the next section. `mb build` runs it before baking the checked file into the image.
Startup requires a nonempty dataset catalog with a template label on every
dataset. Its warning states those checks, rather than claiming to inspect rows.
The check prevents mistakes, not an owner deliberately opening their own data.
The lock only names installed templates; their sample marker, version, bytes and
hub packages come from the installed mb. No secret files are allowed, apart from
the empty directory marker written by mb init. Generated outputs excluded from
images are ignored; the shipped dbt package lock is compared. Startup refuses
MB_SEARCH_PROVIDER and requires every catalog label to name a shipped sample
template. It cannot inspect warehouse rows.

An owner can deliberately bypass the build check with a stock Dockerfile's
ANONYMOUS_ACCESS build argument, a volume mounted over
/project/access/anonymous.yml on a closed image, a compose override mounting
another volume, a changed mb or a custom Dockerfile. Every bypass also needs
ALLOW_ANONYMOUS_ACCESS=1. Always start the demo from a fresh volume.

The demo must start from a fresh volume. Converting a real project in place
can retain old rows. these checks do not prove the contents of an existing volume. A secret's name cannot prove its use is free,
so this deliberately refuses all project keys. Core database credentials
are unaffected. API search uses words alone while anonymous access is on,
even if a core embedding key was supplied. The shell stores the demo theme in browser storage.

The trusted initializer package lock is generated with dbt's `_create_sha1_hash`
and `dbtPackageDumper`. Its exact bytes are pinned by
`test_generated_sample_lock_bytes_require_an_upgrade_to_change`. A dbt pin bump
that changes either output needs an `mb upgrade` step to regenerate the lock,
with the project format migration and test required by rule 16. Existing projects
must not become invalid merely because the installed dbt pin changed.

Stops being right: real data, another sample source, paid services, private
results between visitors, or a connector requiring OAuth on the demo need
a new decision and tests. Flood limits belong to the separate demo abuse
issue; this change does not claim to make the instance flood resistant.

## Give a visitor of the demo an id of their own in an app

A visitor of the open demo may try one app, Orders, send an order to a pretend supplier, and see
only the orders they made.
So an app needs to tell two visitors apart, which the one shared `anonymous` principal
does not. Nothing else needs it, so only the app's token says it.

- **A permission says it is open:** `guests: true` in `apps/<name>.yml`. `mb check` and
  `mb build` refuse it without `access/anonymous.yml`, and that file holds a project to the
  shipped sample. The sample may add the Orders app, its one action, its sidebar entry and its two
  policies, byte for byte (`metrics_book/demo_app.py`), and no other app, action or guest policy.
  `secrets.yml` may then name the key the app's calls are signed with, and nothing else.
- **Both switches still have to be on.** Without `ALLOW_ANONYMOUS_ACCESS=1` and
  `access/anonymous.yml` the api knows no guest app, and each route answers as it did.
- **Cerbos decides, by policies of the version `guest`.** The api asks `open` and `hold`
  for the shared visitor with that version. A Cerbos without such a policy denies, so an
  upgrade opens nothing. The shipped policies refuse a visitor as before.
- **The id is a random uuid in a cookie,** `__Host-mb_guest`: HttpOnly, Secure,
  SameSite=Strict, for the whole host, 24 hours from when it was made and never renewed. It
  carries a MAC under a key derived from `AUTH_SECRET` for this alone. Making one stores
  nothing, so a visitor who drops theirs costs no row. A cookie that is forged, altered, over,
  sent twice or written in another way is no guest, and a new one is made.
- **One route reads and sets it,** `POST /api/v1/apps/{name}/token`, and sets it only with a
  token. Every other route keeps the shared visitor, so a page stays the same for all of
  them and a cache may keep it. A request with a session, a key or a bearer is never a guest.
- **The token is of another kind.** `use` is `guest`, `sub` is `guest:<uuid>`, the email is empty
  and the name is "Guest". It holds the permissions open to guests alone. An app that checks
  `use` as the contract says refuses it, one built before this too. This api refuses it as well,
  so a guest reads nothing through an app.
- **One audit row for each visit, and no user.** `app_visit_record_guest` writes it before the
  token is signed, and a unique index keeps it to one. It goes with the anonymous history
  after a day.
- **A guest may send, where an action takes guests.** That is an action on an operation of the app
  whose permission says `guests: true`, and only a plain one: no policy, running total, row of the
  warehouse, fields read from one, or value the person was assigned. Each of those asks about a
  person or about data a guest may not read. The press and its status take the guest from the same
  cookie and make none. Every other action, the Sent list and Continue answer 401 as before, and
  another guest's send is not there.
- **The caps on sends are counted where a send is queued,** in `action_send_enqueue_guest`, one
  press at a time over all guests: 1 waiting and 5 in 24 hours for a guest, 20 in an hour for an
  address, 20 waiting and 500 in 24 hours for all. A repeat of a press answers the first send and
  counts for nothing. The screen says which only for the guest's own two; the audit names each.
- **An address is kept as a digest,** an HMAC under a key derived from `AUTH_SECRET` for this alone,
  on the send. An IPv6 address counts by its /64. The api writes it and has no right to read it. It
  goes with the send, a day after the send ended.
- **What takes guests is the deploy's.** The api writes the actions' bindings to
  `delivery_configuration` as it starts, and none with anonymous access off. The sender's take asks
  there, so a send that waits ends as `access_changed` once either switch is off. An entry counts
  only while it is also the action's binding. No constraint ties the two columns: an api from before
  guests changes the bindings alone, and must still start. A guest's send is
  one step: a constraint refuses it a wake, a release or a Continue.
- **All guests share one count of tokens,** 600 a minute, in the database
  (`MB_APP_GUEST_TOKENS_PER_MINUTE`). It stands behind the demo's limits by address, and no
  cookie, address or restart starts it again. Presses and their dialogs share another of the same size. It counts a token that is about to be signed, so
  wrong requests use up none. There is no count for each guest: whoever drops the cookie is a
  new one.
- **The word in the app's file opens the door, and the policies open the app.** With
  `guests: true` and no policy of the version `guest`, a visitor gets no app and no token, but
  two answers differ from a project without the word: the app's screen is the web app's page
  (200) and not the way to sign-in (302), and the token route says 404 and not 401 and records the
  refusal. The gate reads files alone, and asks Cerbos nothing. `mb check` refuses that state: the
  demo's app file and its two policies are there together or not at all.

A user row for each visitor was the other way. It would fill the tables of people, access and
sessions with strangers, and every list of people would have to leave them out.

Stops being right when a guest should do something outside an app, when an id should last
longer than a day, or when a project other than the sample should take guests.

## Keep the public sample demo alive

Anonymous data reads enter one process-local gate before Cerbos or a data
pool: four active, 20 waiting, two seconds of waiting, then 429 `demo_busy`.
Four of those waiting slots are reserved for addresses with at most 20
requests in the existing one-minute address counter; this adds no capacity.
Priority waiters with fewer recent requests go first, with arrival order
breaking ties. When the queue is full, a newly eligible quiet caller may
replace a strictly busier priority waiter. Among equally busy candidates,
the newest gives way. The displaced request answers the existing 429
`demo_busy`; its timer and abort listener are removed. The capacity check
before reading a body only checks eligibility, and admission checks again
afterwards. No active request or general waiter is displaced, no deadline
is extended, and an address still holds at most one priority waiter.
Many indistinguishable fresh addresses can still fill the reservation.
This scheduling change is a mitigation candidate for the 24 November warmup
starvation; a passing flood with every existing bar remains required.
Catalog and search reads share that gate so they cannot fill Cerbos's queue.
Screens use only the address allowance. Requests, queries and CSVs allow
120, 60 and five per minute per address. IPv6 shares a /64. Refusals carry
the normal fields and `Retry-After`. MCP batch queries cannot multiply one
request's admission. Anonymous MCP batches have at most four items.
A verified principal bypasses anonymous request, body and data-admission
limits, but a credential from an address over its failure allowance can
still be refused for that window. Health shares only the address
allowance and bypasses data admission and low-disk refusal. Every
request without credentials counts, including sign-in and unknown paths;
an authentication result that is anonymous counts too, including MCP with
an ignored junk cookie. Body reads have a separate 16-reader cap and two
per address before acquiring a data slot. Eight addresses can still fill
that cap until Node closes stalled bodies after its ten-second deadline.
Unknown download lookups and credential-less /api/auth/* calls acquire a
data slot before using the credential pool. Verified sessions skip that
gate on auth routes. New sign-ins may retry demo_busy when it is full. Device issuance is refused on the demo; browser operator
sign-in remains available. On an open instance Better Auth keeps OAuth
state in its encrypted cookie, without a verification row; closed instances
keep the database strategy. The provider round-trip regression proves both
the callback and the resulting session. Preview refusal audits retain their 60-address
and 300-global bounds and are pruned as anonymous history.

`config.ts` holds the API's demo numbers. Anonymous queries have five seconds
through definition lookup and anfra, the existing page bounds, and 1 MiB
result and CSV ceilings. Oversized answers return `demo_result_too_large`
with measured bytes and a suggestion to narrow the query. Definition reads retain only successful cached answers; concurrent misses
use their own abort signals. Anonymous results expire after one
hour and share 64 MiB,
with the oldest removed first. The daily `anonymous_prune` job removes only
anonymous audit rows and their query evidence older than 24 hours. Both
closed and open instances run this cleanup, so closing a demo does not retain
expired anonymous history. The database owns that restricted deletion
function and the result retention constraint. The audit ownership link stays
until its query evidence is also old enough to prune.

The shared database query bucket excludes the anonymous principal. Its
address allowance supports three views of the heaviest template report,
which has 12 queries. Twenty addresses each loading that report pass the
real-app test in one minute. Four anonymous CSV streams can run together.
Each releases its database snapshot before yielding its bounded body, and
a slow reader loses its stream after 30 seconds. Anonymous engine overload
and deadline failures answer 503 `demo_busy` with `Retry-After`.

Migration `0026_public_demo_flood.sql` sets result heap and TOAST autovacuum
thresholds and scale factors to zero, with no cost delay. It changes
maintenance only. Closed-instance answers remain unchanged. The archived
`0e297bf3` base and the current implementation each pass the same 120
closed-instance SPA, result-store and result-route cases.

Anonymous page shells permit public caching for 60 seconds. Hashed assets
permit public caching for one year with `immutable`. Neither sets a cookie.
Signed-in themed shells retain their private behavior. On an open instance,
a session-cookie-only 401 also expires the session token with Better Auth's
cookie attributes; a screen's existing 302 does the same. The failure still
spends the address's authentication allowance. Following /catalog's 302
therefore reaches the HTML sign-in page anonymously, without an intervening
JSON page. A direct stale-cookie GET or POST /sign-in keeps its 401; after
applying the expiry, GET /sign-in answers HTML 200 and sign-in can succeed.
An explicit rejected bearer never expires an otherwise valid session.

The address counters, including Better Auth's demo counters, share a
10,000-entry FIFO map. Closed instances retain their database counters.
The credential pool keeps its ten connections and, on the demo, allows 20
waiting acquisitions. It reports 503 when full or timed out. Flood-only pool timing and per-second capacity logs are removed after
measurement; monitoring counters and recovery handling remain. No pool was
added. Shape failures use memory, and public signing keys refresh on a timer.
Malformed API keys, malformed bearers, failed signatures and failed cookie
signatures therefore start no credential read. A plausible unknown key costs
one read. Verification 503s spend the address failure counter too. After
600 credential failures in a minute, the address gets 429
before any credential read. This can temporarily refuse a valid credential
from the same address; a clean address is untouched. Junk CSV links share
that failure counter without creating limiter rows.

On an open instance, /health uses database and anfra snapshots from one
non-overlapping five-second timer. An unready or older-than-15-second
database sample reports database.ok false; main awaits the initial sample
before listening. Closed health checks keep their per-request database read.

REST query-path recognition and the query credit remain to enforce the
allowance without charging a valid REST query twice. Malformed query
traffic is not exercised by the completed query workload and remains a
measurement limit. Separate slow clients intentionally stall incomplete bodies.

The API samples its filesystem every 30 seconds. It refuses anonymous data
work below its free space floor, 15% unless `MB_DEMO_MIN_FREE_DISK_PERCENT`
sets another from 5 to 50, or when a fresh disk sample fails. A floor set as a
share of the disk suits a disk of the demo's own; on a large disk shared with
other work, other work's swings cross 15% long before the demo is at risk. `ops_disk`
measures warehouse bytes, so cannot supply that reading. HTTP headers, request
bodies and idle keep-alive connections have five, ten and one second timeouts
on a demo instance. Node's one-second checking interval and keep-alive buffer
can delay the socket close. Search uses no embedder, even if a key was supplied.

Measured evidence and the residual edge protection requirement are in
[evidence/public_demo_flood.md](evidence/public_demo_flood.md). Revisit these
limits when the API has multiple processes, serves real data, changes
warehouses, or changes its compose memory and CPU limits.

The measured quiet-address query and preview share was 0.211 without the
reservation at `69fdf45c` over 300 seconds: query 13 of 71 and preview 17 of
71. At `2b544c23` with the reservation, 300 seconds reached 0.583: query 33
of 60 and preview 37 of 60, with only `storage_plateau_30m` false.

The completed 1800-second run at `2b544c23` reached 0.430: query 131 of 343
and preview 164 of 343. It answered 903,613 requests, had no 5xx, recovered
in 0.58 seconds and passed storage at about 0.5 MB per minute. One worker
ConnectTimeout, a failed proxy-ping cycle and anonymous success gaps above
60 seconds remain failures. The share by five-minute interval was 0.54,
0.46, 0.43, 0.37, 0.41 and 0.37. Other stacks on the machine started during
the run and load was about 12; the cause of the decline is not established.
It does not show the reservation holds 50% over 30 minutes. One quiet
1800-second run is owed before go-live, using the command in
[the flood runbook](../build/demo_flood.md). Cloudflare and the origin
firewall must absorb floods from many fresh addresses before go-live.

The daily anonymous prune retains 24 hours instead of the issue's seven days
to bound the measured audit and evidence growth, with the anonymous-only and
anonymous-instance-only guards unchanged. At the measured 14.5 MB per ten
minutes, audit and evidence use about 2 to 4 GB over the 24 to 48 hours
between daily runs, rather than about 15 GB with seven-day retention.
PostgreSQL wakes autovacuum every 15 seconds. This changes maintenance only.
A flood passes storage only if a least-squares fit to the final ten
minutes of app database bytes minus audit and evidence grows by less than
1 MiB per minute, with result tables below 512 MiB throughout.

The disk guard does not reclaim physical PostgreSQL space. An operator must
expand the VM disk and filesystem, or free space, until it is above the floor; the next
30-second sample resumes anonymous queries. Anonymous results remain in
PostgreSQL. The memory-only fallback is not selected.

## People and own connections

Sign-in admission records matched assignment UUIDs, revisions, matcher and
grant snapshots, and roles in `audit_event`, for success and access refusal,
with `verified` evidence. Legacy events retain their zero-based indexes;
the people service resolves them only against an identical current grant.
The people list shows null for legacy events with no such evidence. People are read from the user
rows and the latest sign-in event per address. Refused addresses are personal
data, readable only by admin people through the people and audit services.
The daily retention job anonymizes denied person sign-in addresses after 90 days when
no user row owns the address. It calls `anonymize_refused_sign_ins`, a
SECURITY DEFINER function with a fixed search path and EXECUTE for `jobs_rw`
only. Audit writers remain insert-only, and direct audit updates stay
forbidden to jobs. Independent random values retain the legacy `sha256:` format;
they contain no address-derived information and cannot recover the old address
or link it to a later sign-up. Re-running preserves them. Counts and all other
event fields survive. Anonymized events
are hidden from the people list. Existing users keep their sign-in history.
This step commits separately from query and plan retention. A failure cannot
undo their completed cleanup. Backup expiry is not a guaranteed 30-day maximum
when backups stop or cleanup fails (threat model B10). Older backups may still
contain the address.

The address tester uses the sign-in evaluator's rule evidence. Email and
domain rules require their respective verification. Provider and group
requirements remain conditional; an address cannot prove group membership.
`definite` means every possible provider, verification and group set produces
the same roles. Its summary lists possible verified-case roles, with the
remaining requirements explicit. `first_sign_in_requires: ["email_verified"]`
reports the additional user-creation requirement without refusing returning
group members. The address tester retains the legacy schema's address pattern,
capped at 320 characters. Providers mark non-string addresses and Unicode case-folding
aliases unverified before Better Auth can normalize them. This also refuses
capitalized non-ASCII addresses such as `Élise@`, `Åse@` and `Ørn@` at first
sign-in (`access_denied` or `email_not_verified`), even with a lowercase rule.
Ask the identity-provider administrator to return the canonical verified
lowercase address and test it again. The check stays because the Angstrom sign
also folds to `å`; adding a folded assignment is not a safe workaround.
The tester explains why these claims cannot be verified.
Refused free-address renames and excess groups are audited. Better Auth's
`account_not_linked` happens before our admission hooks and is not one of our
audited admission decisions. It is a read, takes the address in a POST
body, and records only that it ran. Its rolling limit is 20 per admin person
per minute in Postgres, shared across API instances.

Own connections use the same revoke transaction and token checks as admin
revocation. The ownership predicate runs before the list cap and in the
revoke SQL. Sign-out-everywhere locks the user, revokes every client's grants
and pending exchanges, then deletes all sessions in one transaction.
Own routes use `requireSession` and audit without a project policy action,
so existing projects can revoke their own grants. Admin operations keep
Cerbos. A person cannot sign out their owned service accounts: those keys
belong to the account and stay live. A transaction retries once on a
Postgres deadlock (`40P01`), releasing its connection before the retry.

Service-account key-pair fingerprints are RFC 7638 thumbprints. API-key
fingerprints are their opaque ids, never their digests. Key-pair last use
records requests authenticated by a key-pair token on the deadlined auth pool,
after scope and role checks, at most once per minute, skipping locked rows.
A stamp failure is logged and does not fail authentication. Credential and
revocation reads still fail closed.
`api_rw` can update only that timestamp and revocation, and cannot set the
timestamp at insertion. Rotation uses the earlier of the
configured maximum key age and the credential's expiry.

The complete rerun on `901a7238` failed valid-user availability. Its final
window has only three storage points, and required postflight diagnostics
were lost on a recovery timeout. Those measurements cannot establish a
pass or attribute all failures to unrelated machine load. The driver now
retains probe timestamps, proxy/API log fields and final container state
through postflight exceptions. A new full run is needed to validate it.

## Database access administration

People's assignments are resolved from Postgres on sign-in and each request.
The project loader refuses a leftover `access/assignments.yml`; it never
imports that file into live access. Policies and service accounts stay in git.
The [People access decision](people_access.md) defines the person-admin
exception: browser changes and fixed mb-cli device grants use one service,
current Cerbos authorization and transactional audit. CLI writes need a separate
one-hour `access:write` grant with no refresh. Read, ops, MCP, service and
impersonated credentials cannot change access.

The transaction-bound adapter shares its client with admission hooks.
Admission reserves the singleton state lock before identity writes. Statement
triggers enforce that order for access tables and protected user changes.
Unproved identity creation, profile-only changes and ordinary token/code
writes do not take the singleton lock. Issuance and connection revocation
serialize on the person's row. Sign-in audit runs after commit or rollback,
without holding those locks across a separate audit-pool write.
The broader locking requirement in the dated design, and the narrower lock
order that was built, are in the [threat model](../security/threat_model.md#approved-access-boundary-7-november-2026).

Browser impersonation uses Better Auth's internal adapter and signed cookies,
ends within 15 minutes, and records both people. All raw admin plugin routes
stay closed. Policy plans exclude targets with any admin permission. Request
admission checks both live sessions, grants and suspension; no token or bearer
link can escape the context. Exit revokes the target session; sign-out revokes
both. Restore clears sessions, OAuth tokens, device codes and impersonation
contexts before traffic resumes. Service-account public keys and key digests
remain part of the restored access state.

## Restricted scopes

`RESTRICTED_SCOPES` in `apps/api/src/auth/oauth.ts` holds `ops:write`,
`access:write` and `secrets:read`. The last one writes nothing. It is there
because the names of a stack's secrets say which vendors a project uses, and no
connector, app or service account may read them. The one list gives all three
the same rules: the fixed `mb-cli` client alone, the device flow alone, at most
one hour, no `offline_access` and no refresh. The authorize, device and token
endpoints refuse a request that breaks one, and `authenticate.ts` refuses a
signed token that names one for another client. None is in `OAUTH_SCOPES` or
`APP_SCOPE_CEILING`, so no client can register one and no metadata names one.

A grant holds what the person approved and nothing it might imply. `access:write`
does not bring `secrets:read`, nor the reverse. The device flow adds only
`metrics:read` to either, because the api refuses a token without it. `mb` keeps
each grant in a file of its own, `secrets-read.json` for this one, and asks for
them one at a time. The service checks the hour again: `secretsRefusal` refuses
an expired grant and one issued for longer.

Each grant writes one row in `oauth_access_token`, in the transaction that
issues it, so the connection lists can show it. The provider writes none for a
signed token. That table was chosen over one of our own because a revoke, a
suspension, a backup and a restore clear it already. Nothing looks the row up to
let a request in.

Stops being right when a connector needs a restricted scope. Then that scope
gets rules of its own and leaves the list.

## The database stops api bugs, not a compromised api

**The admin checks in the impersonation and access functions (migration
0035) refuse a non-admin session, but `api_rw` can insert a session for any
person, admin included.** So the checks catch an api bug that records
impersonation or applies access for a non-admin. They do not stop someone
holding `api_rw`. Martin accepted this on 10 November 2026, in the Phase 8
pull request.

It holds because whoever holds `api_rw` is already inside the api. The api
also holds `AUTH_SECRET` and `AUDIT_DATABASE_URL`, so that person can sign
any cookie, call Cerbos as anyone and write audit rows. A database check
adds little against them. Closing the gap would move session creation behind
`access_owner`, with proof from the identity provider that the database can
verify.

Stops being right: when a second service writes to the app database, or when
`api_rw`'s login is held anywhere outside the api container.
