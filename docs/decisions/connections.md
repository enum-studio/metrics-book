# Calling outside APIs from an action

**Proposed, not built.** A declared action should be able to call an ordinary
API or webhook with credentials from `mb secrets`. Today it can send one fixed
JSON body with one Bearer or `X-API-Key` secret, which most APIs refuse.

## What stays

The secret is read only in the jobs lane. The API and the browser never hold
it, and the API still makes no connection request. The destination's origin is
in git. Each send is decided by Cerbos, audited, bound to one single-use grant
and sent once, to a public address on port 443, with no redirect and no retry,
within 5 seconds, 32 KiB out and 64 KiB back. A connection without the new keys
behaves as today.

## Gaps and proposals

### 1. The body is fixed

An operation may declare its body, as JSON or a form:

```yaml
allow:
  - operation: add_note
    method: POST
    path: /v1/contacts/{entity_key}/notes
    query: {api-version: "2024-01-01"}
    format: json            # or form: flat keys and scalar values only
    body:
      text: "{fields.note}"
      score: "{fields.score}"
      external_id: "{send_id}"
```

- Placeholders: `{entity_key}`, `{action}`, `{send_id}` and `{fields.<name>}`.
- A value that is one placeholder keeps the field's type. An empty optional
  field leaves its key out. Inside longer text a value is interpolated as text.
- No conditions, loops or functions. No placeholder reads a warehouse column, a
  person or a secret.
- No `body` keeps `{action, entity_key, fields}`.
- The path gains `{entity_key}`, which it cannot take today, and a fixed
  `query`.

The jobs lane renders the body. The grant already binds the action, key and
fields; the template joins the operation digest, so a changed template sends
nothing and records `connection_changed`.

### 2. One secret, two header shapes

A connection may say how it authenticates, with up to four secrets named
`CONNECTION__<NAME>__<SOMETHING>`:

```yaml
auth:
  headers:
    - {name: Authorization, prefix: "Token ", secret: CONNECTION__CRM__TOKEN}
    - {name: X-Application-Key, secret: CONNECTION__CRM__APP_KEY}
headers: {X-Api-Version: "2"}   # public, fixed; may use {send_id}
```

`auth.basic: {username: ..., password: ...}` sends Basic auth; `password` is
optional, for APIs that take a key as the username. `mb check` refuses header
names that change the transport, such as `Host`, `Content-Length`,
`Transfer-Encoding`, `Connection` and `Proxy-*`. The child that sends receives
only that connection's secrets.

### 3. A webhook whose URL is the secret

```yaml
kind: http
origin: https://hooks.slack.com
secret_names: [CONNECTION__SLACK__URL]
auth: {url: CONNECTION__SLACK__URL}
allow:
  - {operation: post, method: POST, body: {text: "{fields.note}"}}
```

The secret is the whole URL as the provider shows it. The sender requires
`https`, the declared host, no user and no fragment, dials the declared host
and uses only the secret's path and query. Another host sends nothing. The
origin stays public in git and the rest stays secret. An operation under
`auth.url` declares no path.

### 4. Request signatures

```yaml
auth:
  sign: {scheme: standard_webhooks, secret: CONNECTION__APP__SIGNING_KEY}
```

`standard_webhooks` signs the send id, time and body as the
[Standard Webhooks](https://www.standardwebhooks.com) specification says, so a
receiver can refuse a replay. `hmac_sha256`, with a declared header, prefix and
`hex` or `base64`, signs the body alone for receivers that expect that.

### 5. No DELETE or GET

Add DELETE, without a body unless one is declared. An action that deletes must
set `confirm: true`. Do not add GET: an action changes something and its answer
is thrown away, and reading a source belongs in a pipeline.

### 6. The result is only pending, done or failed

- Keep the destination's HTTP status, a number from 100 to 599, beside the
  reason. A 401 and a 422 need different fixes. It shows in the table's drawer,
  `get_action_send` and `mb actions run`.
- Never keep or show the response body or headers. They are another party's
  text and may repeat the credential.
- A frame gets `mb.sent(send_id)`: the host answers when the send has finished,
  or after 20 seconds with `pending`, for ids that `mb.action` gave that frame.
  It builds on `mb.action`.

### 7. Seeing a request before sending it

`mb actions preview NAME --entity-key KEY --field name=value --json` renders
the method, URL, header names and body from the project files. It sends nothing
and reads no secret; a secret shows as its name.

## Not in this design

OAuth token exchange or refresh, client certificates, AWS request signing, file
uploads, retries, and anything that reads the response. A send still shares its
lane with syncs, so one queued behind a long sync can expire after ten minutes.

## Stops being right when

A destination needs a token exchanged or refreshed, or a caller needs data from
the answer. Each is a new way for data or credentials to move and gets its own
review.
