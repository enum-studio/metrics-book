# Connecting an action to an outside service

`connections/<name>.yml` says which service an action may call, which operations,
and how it signs in. It names secrets and never holds one. A person sets each
value with `mb secrets set NAME`; an agent never reads or prints one.

```yaml
# connections/shop.yml
kind: http
origin: https://shop.example.com
secret_names: [CONNECTION__SHOP__CLIENT_ID, CONNECTION__SHOP__CLIENT_SECRET]
auth:
  client_credentials:
    url: https://login.example.com/oauth/token
    client_id: CONNECTION__SHOP__CLIENT_ID
    client_secret: CONNECTION__SHOP__CLIENT_SECRET
    scope: products.write
allow:
  - {operation: hide_product, method: POST, path: "/products/{entity_key}/hide"}
```

`label: Business Central` says the service's name as a person reads it, on the action panel
and in the advice of a send. It is one line of at most 60 characters, and optional: without
it the file's name is written out, so `shop` reads "Shop". Changing it stops no queued send.

Each name is `CONNECTION__<NAME>__<SOMETHING>`, at most eight for a connection, and
is declared in `secrets.yml` with `used_by: [jobs]`.

`method` is `GET`, `POST`, `PUT`, `PATCH` or `DELETE`. A `GET` and a `DELETE` are sent without
a body. A `GET` counts as a call that only reads, and every other method as one that changes
something. Two entries say otherwise: `reads: true` on a `POST` that only reads, as a GraphQL
query does, and `reads: false` on a `GET` that changes something, as some older services
have. Write either only where it is true, since the service is not asked. An action with
`does: read` may use only operations that read, and one that creates, updates or deletes
must use at least one operation that writes. `mb help actions` explains what an action may
do.

```yaml
allow:
  - {operation: list_categories, method: GET, path: /categories}
  - {operation: search, method: POST, path: /graphql, reads: true}
  - operation: create_product
    method: POST
    path: /graphql
    refused_at: [data.productCreate.userErrors]
```

**A service that refuses inside a 200,** as GraphQL APIs do, says so in the body. Name the
place in `refused_at`, and the sender reads each 2xx answer there. Each path, at most five, is
names joined by dots. The last must be empty: missing, `null`, an empty list or an empty object.
Anything else there means that the service refused the call. A single operation
then ends as `destination_refused`, and a handler's `.ok` is false. The names before the last must
each hold an object. Where one is missing, `null`, a list or a text, and where the answer is not a
JSON object or the end is an empty text, `0` or `false`, it cannot be read: such a write is
`unknown`, never done. No text of the answer is kept.

Name only a place that is filled where nothing was done, since a refused send gives back what
it held of a running total. So:

- **One mutation in a document, and no alias.** With two, one can be done and the other refused.
  A path has the name of its mutation, so give each its own operation, and an alias moves the
  answer away from the path.
- **Never a bulk mutation that reports a partial success.** Its errors stand beside the rows it
  did change.
- **GraphQL's own `errors` needs care.** An answer with `errors` alone has no `data` to follow the
  path above into, so it reads as `unknown`. Name `errors` too and it reads as refused. But
  `errors` can also stand beside a change that was made, when only a field you asked back failed.
  Name it where that cannot happen.

A handler writes the document itself, and nobody checks what it holds. There a refusal inside a
200 makes `.ok` false and no more: the run never reads as nothing done, and gives nothing back.

## Ways to sign in

| `auth` key | For | Settings |
|---|---|---|
| `headers` | an API key or a fixed token | a list of `name`, `secret` and an optional `prefix` |
| `basic` | a name and a password | `username`, optional `password` |
| `url` | a secret webhook address | the secret is the whole URL, on `origin`; `allow` has no `path` |
| `query` | a key that must stand in the address | `name`, `secret`. The service's own logs may keep it, so `mb check` warns |
| `client_credentials` | an id and a secret traded for a short token | `url`, `client_id`, `client_secret`; optional `send: body` or `basic` |
| `jwt` | a token signed with a private key | `algorithm` RS256 or ES256, `key`; the rest is below |
| `refresh_token` | an account somebody allowed once | `url`, `client_id`, `refresh_token`, `changes`; optional `client_secret`, `send` |
| `sign` | a signed body | `scheme: standard_webhooks`, or `hmac_sha256` with `header` |

`sign`, `headers` and the public `headers` beside `auth` combine with the others. A
connection has one of `client_credentials`, `jwt` and `refresh_token`.
The `headers` beside `auth` are public: put no secret in them. They may hold
`{send_id}`.

The token of those three goes in `Authorization` after `Bearer `. `header` and
`prefix` change that, such as `header: X-Shopify-Access-Token`. The two that ask for
a token also take:

- `scope`, `audience` and `extra`, a map of other public fields the service wants;
- `token`, the field of the answer that holds the token, `access_token` when left out.

The token's address may be on another host. It is https on a public host, and no
operation in `allow` may reach it: a `{field}` of a path counts as any text, slashes
included. Neither path may have a `.` or `..` between slashes, and a field's value with one is not sent. It must answer within 7 seconds. A token is
fetched for each send, kept in memory and never stored.

**`changes` has no default.** Say under `refresh_token` whether the service gives a new
refresh token at each use: `changes: false` or `changes: true`. A changed token is lost,
because nothing stores the new one yet. So `true` is refused by `mb check` and the build,
before any token is spent, and so is a file that leaves it out. Look it up in the
service's documentation and do not guess: where a file says `false` and the service
changes the token all the same, the action fails and the old token may be dead.

Certificates, AWS signatures and sign-in scripts are not built yet. Neither are the keys
`check`, `limits` (write them in the action's file), `auth_origins` and `link_origins`.
`mb check` says so.

A connection shows nothing by itself. The action on it has the button: see "Where the
button stands" in `mb help actions`.

## Another origin for a deployment

The file names the production origin. Another deployment, such as staging, names its own
in `CONNECTION_ORIGINS`, which its operator sets beside `PUBLIC_BASE_URL`, for both the
`api` and `jobs`. No project file and no screen sets it.

```bash
CONNECTION_ORIGINS=shop=https://shop.staging.example.com,crm=https://crm.staging.example.com
```

Unset, empty or blank, each connection is at its file's origin. Once set, it names every
connection of `connections/`. To send to a file's origin from this deployment on purpose,
write that origin. Put a comma between two, with only spaces or tabs around them, in at
most 8 KiB. An origin is `https` and a public host name in lowercase, with no port and no
path.

- The api refuses to start on a bad value, on a connection that is left out or not
  declared, and on an origin that lands on a token address's host where an allowed
  operation could reach it. The sender says why in the `jobs` log. On a value it cannot
  read it sends nothing for any connection, on such an origin nothing for that one: never
  to the file's origin in its place.
- A queued send is bound to the origins in use for the connections its action may call.
  Where the api and `jobs` hold different ones, or the value changed while it waited or
  before it was continued, it ends as `connection_changed` and nothing more is sent. So changing
  or removing the variable refuses what is queued: press again. What is already in Sent
  counts as sent by a changed action, as after an edit of the connection's file.
- A token address on the connection's own origin moves with it. One on another host, such
  as a login service, cannot be moved, and `claims`, `audience` and headers you wrote out
  stay as the file says.
- A signed token keeps its audience, so a deployment that shares another's secret could
  hand that other one an assertion it accepts. Give each deployment its own secrets.
- A secret `url` must be on the origin in use, so staging holds its own URL.
- A `url` a handler gives back is on the origin in use.
- `mb connections test` reads the files alone, and so does `mb actions test` for a
  connection.

## A private key, or a whole key file

The secret may hold line breaks: `mb secrets set NAME < key.pem`. With `key_field` it is
a JSON file, such as a Google service account, and `issuer`, `subject` and `key_id`
may each name a field of it, but not the key's own. A key or its file is at most
8 KiB, like any secret, and all the secrets of the project's connections share 16 KiB.

```yaml
# connections/sheets.yml
kind: http
origin: https://sheets.example.com
secret_names: [CONNECTION__SHEETS__ACCOUNT]
auth:
  jwt:
    algorithm: RS256
    key: CONNECTION__SHEETS__ACCOUNT
    key_field: private_key
    issuer: {field: client_email}
    claims: {aud: https://oauth2.example.com/token, scope: spreadsheets}
    lifetime: 3600
    exchange: {url: https://oauth2.example.com/token}
allow:
  - {operation: add_row, method: POST, path: /rows}
```

Leave out `exchange` to send the signed token as it is. `lifetime` is in seconds, 300
when left out and at most 3600. The core sets `iat` and `exp`, and `{send_id}` in a
claim is the send's id. `exchange: {url: ..., grant: bearer, token: token}` sends the
signed token as a Bearer to get another, as a GitHub App does.

## Stop it at once

`mb access pause connection shop` stops every send over a connection without a deployment,
and `mb access resume connection shop` starts it again. Both are access changes: a person's
`access:write` login, and an agent runs them only when a person tells it to.

It stops the actions that send through this connection. Syncs and pipelines keep running,
also a sync to the same service: a sync has a destination of its own in `syncs.yml`, and
stops when a reviewed pull request takes it out and that is deployed.

`--reason "Double orders"` says why, in one line of at most 200 characters. Only those who
manage access read it, and the audit keeps it. To change it, resume and pause again. A
person whose press is refused is told who made it, by display name, or `an administrator`
for one without a name. A service account is told no name. `mb access pauses` shows
each connection's host, the actions that go through it, and `waiting`: the sends still
pending that a pause ends as not sent, and those whose handler waits to look again, those of a
handler that may call it included. Access has
the same under Apps, as Outside systems.

While it is paused, a press or a dry run of an action that uses it is refused
(`actions.paused`), also where a handler names it as one of several. A send that was waiting
ends as failed with the reason `paused`: nothing was sent, and what it held of a running total
is given back. It ends when the sender or the api next reaches it, so until then it can still
show as pending. A send whose handler waits (`action.again`) ends at its next look, and reads
"Only part of it was done" where an earlier run wrote something: what it held then stays held. So does one that a person
continued. A send that can be continued keeps its Continue, which is refused until it is resumed.
Press again after it is resumed. A send already on its way is not stopped.
`mb connections test` and `mb actions can` read the project's files alone and do not say it.

## Test it without a secret

`tests/connections/<name>.yml` gives made-up secrets of at least 8 characters, a time
and a send id, and says what must leave. `mb connections test shop` builds the requests
as the sender does, sends nothing and shows each secret as its name. `mb check` runs the
test when it or its connection changed.

```yaml
# tests/connections/shop.yml
- name: a product is hidden
  operation: hide_product
  secrets:
    CONNECTION__SHOP__CLIENT_ID: made-up-id
    CONNECTION__SHOP__CLIENT_SECRET: made-up-secret
  time: 2026-01-01T09:00:00Z
  send_id: send-1
  entity_key: "1001"
  token_answer: {access_token: made-up-token}
  expect:
    token_request:
      url: https://login.example.com/oauth/token
      form:
        grant_type: client_credentials
        client_id: "{CONNECTION__SHOP__CLIENT_ID}"
        client_secret: "{CONNECTION__SHOP__CLIENT_SECRET}"
        scope: products.write
    request:
      method: POST
      url: https://shop.example.com/products/1001/hide
      headers: {Authorization: "Bearer {token}"}
```

Start with `expect: {request: {}}`: the refusal carries the requests under `tests` with
`--json`, to read and copy. `fields` fills a `{field}` of the path, and `body` is the
text a signature covers. Never write a private key in a test: the command makes one,
and a key file's other fields are given as a map.

```yaml
# tests/connections/sheets.yml
- name: a row is added
  operation: add_row
  secrets:
    CONNECTION__SHEETS__ACCOUNT: {client_email: robot@example.com}
  time: 2026-01-01T09:00:00Z
  send_id: send-1
  token_answer: {access_token: made-up-token}
  expect:
    token_request:
      url: https://oauth2.example.com/token
      form:
        grant_type: urn:ietf:params:oauth:grant-type:jwt-bearer
        assertion: "{jwt}"
      jwt:
        header: {alg: RS256, typ: JWT}
        claims:
          aud: https://oauth2.example.com/token
          scope: spreadsheets
          iss: robot@example.com
          iat: 1767257970
          exp: 1767261570
    request:
      method: POST
      url: https://sheets.example.com/rows
      headers: {Authorization: "Bearer {token}"}
```

`mb check` refuses a way to sign in that is unknown (`connections.auth_unknown`) or
misses a setting (`connections.auth_incomplete`), and a token address that is not
safe (`connections.token_url_unsafe`). It does not run these tests: run
`mb connections test` for each connection you change. Changing any setting stops
requests that were already queued.
