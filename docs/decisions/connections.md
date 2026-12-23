# Calling outside APIs from an action

An action should be able to use an ordinary API: send once, send and check the
job later, or fetch a file for a row.

**Built:** credentials and signing in for a token (below), `GET`, `DELETE` and
`{entity_key}` in a path, and what an action does (below). **Not built:** handlers,
several connections, results a person can see and saved records. Without a handler an
action sends one fixed JSON body and learns only whether it was accepted.

**The connection says what may be called. A handler says how.** A handler is a
short Python file, written for the action by whoever builds it. It chooses the
order of calls, the bodies, the waiting and what comes back. It holds no
secret and cannot call anything the connection does not declare.

## The three files

```yaml
# connections/carrier.yml
kind: http
origin: https://api.carrier.example
secret_names: [CONNECTION__CARRIER__TOKEN]
allow:
  - {operation: create_label, method: POST, path: /labels}
  - {operation: job, method: GET, path: "/jobs/{id}"}
  - {operation: label_file, method: GET, path: "/labels/{id}.pdf"}
```

```yaml
# actions/shipping_label.yml
label: Get shipping label
entity: orders.order_id
fields: []
target: {connection: carrier, handler: shipping_label}
result:
  - {name: tracking_number, type: text, max: 100}
  - {name: label, type: file}
roles: [warehouse_viewer]
```

```python
# handlers/shipping_label.py
def run(action, call):
    if not action.state:
        job = call("create_label", json={"order": action.entity_key})
        return action.again(seconds=10, job=job.json["id"])

    job = call("job", path={"id": action.state["job"]})
    if job.json["status"] == "running":
        return action.again(seconds=30, **action.state)
    if job.json["status"] == "failed":
        return action.fail("The carrier could not make the label.")

    label = call("label_file", path={"id": job.json["label_id"]})
    return action.done(
        tracking_number=job.json["tracking"],
        label=label.file("label.pdf"),
    )
```

The same shape covers one POST with your own body, a POST checked by a GET, a
GET that only fetches, and a DELETE. An action with `operation:` and no handler
behaves as today.

## What an action does

`does`, `uses`, `within`, `unscoped` and a `result` of type `table` are in the action's
file, checked and written to the page catalog, and the sender holds an action to them
(23 December 2026). The api does not run a create, a read, a result or a `within` yet: it
leaves such an action out of the ones it serves, so it answers as one that does not
exist. That is the safe side of a rule nothing asks yet.

- **One function decides each call.** `DeclaredAction.operation` reads the deployed file
  again and gives the operation, or refuses: one that is not in `uses`, or one that writes
  for a `read`. Today's single call goes through it, and a handler's calls must too, each
  with its connection's name. So a check that was skipped opens nothing.
- **`reads: true` is for a `POST` only,** and is outside the operation digest, since the
  sender asks the deployed file at each call. A project that writes it over a call that
  changes something is wrong in a reviewed file, which no check can see. So is one that
  lets a `read` use a `GET` that changes something.
- **`within` holds what is typed, and the service must apply it.** It counts for
  `actions.unscoped` only where the value is sent: in the path of a `GET` or a `DELETE`,
  in the path or the body of any other.
- **A result is refused whole** when a column is not declared, a value has another type or
  there are more than 1,000 rows, or the answer is over the sender's 64 KiB. A cut list would read as the full one.
- **No row is `entity_key: null`,** in the pending row, in the digest and in the body the
  service gets. The sender refuses a create that names a row and an update that names
  none.

## What a handler gets

- `action.entity_key`, `action.fields`, `action.state`, `action.id` (usable as
  an idempotency key).
- `call(operation, path=, query=, json= or form=)`: one declared operation. It
  returns the status, the JSON or the bytes. A 4xx or 5xx is an answer the
  handler reads, not a failure.
- `action.done(...)`, `action.fail(message)` and `action.again(seconds=, ...)`.

`again` holds no process while it waits and survives a restart. An action ends
within a declared `timeout`, 10 minutes by default and at most an hour, and
after at most 100 calls. Longer work belongs in a scheduled job. Nothing is
retried by the core: a run that dies midway fails the action, because a POST
may already have landed. A handler may call again when it knows that is safe.

## What comes back

`result` declares typed values: `text`, `number`, `bool`, `date`, `url` and
`file`. Only declared values leave the handler, and the database checks them as
it checks input. A `url` must be on the connection's origin or one listed in
its `link_origins`. A file is PDF, PNG, plain text or CSV, at most 5 MiB, and
is downloaded, never rendered. Results live 24 hours, stay out of backups and
are read only by the person who asked, while they may still run the action on
that row.

They show in the table's drawer, in `mb actions run --wait` and, for an HTML
app, `mb.sent(send_id)`.

## What is kept

Nothing from a destination is kept past 24 hours, with one way round that the
project declares itself: a **record**, such as a note on the row.

```yaml
# actions/shipping_label.yml
saves: [shipment_note]      # a record type in records/, on the same entity
```

`action.save("shipment_note", note=...)` writes one when the handler finishes.
The person who clicked must be allowed to write that record on that row, which
Cerbos decides at the click. The handler chooses the values, never the row or
another type, and the database checks them as for any record. From then on it
is an ordinary record: who reads it, its history and `publish` work as they
always do.

## Credentials

A connection may name up to eight secrets, `CONNECTION__<NAME>__<SOMETHING>`,
and how each is used:

- named headers with a fixed prefix, or Basic auth;
- the whole webhook URL as the secret (`auth: {url: ...}`): it must be `https`
  on the declared origin, and only its path and query are used;
- public headers with a fixed value, where `{send_id}` is the send's id;
- a request signature: an HMAC of the body, or
  [Standard Webhooks](https://www.standardwebhooks.com);
- a key in the address (`query`), for a service that takes it nowhere else;
- a token fetched before the send, for an id and secret (`client_credentials`), a
  token signed with a private key (`jwt`, also sent as it is) or a refresh token
  that stays the same (`refresh_token`).

**The sender fetches the token itself,** through the guard every send goes
through, and holds it for that one send. The address is declared, may be on
another host, and may not be one an allowed operation can reach. The digest a
queued send is bound to covers it with every other setting. A refused token is
not asked for again.

**A refresh token that changes at each use is refused.** Keeping the new one needs
a place that stores a credential, which is a later step of
[the spec](../specs/2026-12-23-what-an-action-can-do.md) (S4).

**The JWT is put together here and signed by `cryptography`,** already a direct
dependency. A JWT library would be a second one for two algorithms.

**`mb connections test` shows the request without a secret.** It calls the builder
the sender calls. A signing key is made for the run, so none is ever written in a
test.

The action child is killed 15 seconds after it is started, Python's start and the
database included. It counts from its own start and keeps 3 seconds back. A token has
at most 7 seconds and the call 5, and neither begins when the call could not have its
5 before the kill. So a slow token fails before the call, with nothing sent. Only a
host that needs more than those 3 seconds to start Python can still cut a call off,
and that send says to check the destination. The specs' 15 seconds
for each need that limit raised first.

**A lost answer is not "could not be reached".** Once the request is being written, a
timeout, a broken connection or an answer that does not read says "check the
destination before trying again".
Before that, nothing was sent, and the person may simply try again. The one exception is
an action with `does: read`: it changes nothing, so a lost answer is "could not be
reached". The action decides that, never the method or `reads: true`, because an update
or a delete may call a `GET` that changes something. Syncs and
notifications keep their own reasons and retries.

Each secret is at most 8 KiB, a key file included, and the lane's credentials
together stay under 16 KiB.

## What keeps it safe

Two processes, under two users. The **sender** is core code: it holds the
secrets, checks every call against the connection, and dials through today's
guarded sender (public address, TLS, no redirect). The **handler** is project
code: it asks the sender over a pipe. It chooses path values, query and body,
never the host, method or headers. The sender removes its secret values from
answers before passing them on.

- The API and the browser still never hold a secret, and the API makes no
  connection request.
- Each call is recorded: operation, status and time, not bodies.
- Per call: 15 seconds, 32 KiB out, 1 MiB of JSON or a 5 MiB file back.
- A handler is reviewed code, like a pipeline. It has no credential, but the
  jobs container has a network, so it could send what it reads elsewhere. The
  review of `handlers/` is what stops that.
- **This moves a boundary:** data from a destination now reaches the app
  database and the person, through the declared result only.

## Testing an action

Whoever writes an action writes its tests, in git beside it, and `mb check`
runs them. A test gives the input and the destination's answers, and says what
must be sent and what must come back:

```yaml
# tests/actions/shipping_label.yml
- name: the label is ready on the second look
  entity_key: "1001"
  responses:
    - {operation: create_label, json: {id: j1}}
    - {operation: job, json: {status: running}}
    - {operation: job, json: {status: done, label_id: l1, tracking: AB1}}
    - {operation: label_file, file: label.pdf}
  expect:
    requests:
      - {operation: create_label, json: {order: "1001"}}
    result: {tracking_number: AB1}
```

`call` is answered from the file: a test sends nothing, reads no secret and
does not wait on `again`. A request the connection would not allow, or a
result outside `result`, fails the test as it would fail for real. An action
with a handler and no test fails `mb check`. An action with `operation:` may
have tests too: they pin the path and body it would send.

`mb actions test NAME` runs one action's tests and prints every request. A
test proves the handler against the answers its author wrote, not that the
destination really answers that way.

## Later: the row's own columns

Wanted, not part of this. A handler gets the row's key and the typed fields, so
it cannot build a shipment from an order's address unless the destination
already has it. An action would declare `reads: [orders.shipping_address]`; the
API would read those columns at the click through the person's own governed
query, with their row rules and masking, and hand them to the handler with the
rest of the input. It needs its own review: it sends warehouse data out of the
stack.

## Not in this design

Client certificates, AWS signing, a sign-in script, a refresh token that changes,
sending files. [What an action
can do](../specs/2026-12-23-what-an-action-can-do.md) proposes them, and the [apps spec](../specs/2026-12-23-apps-and-their-contracts.md) (D6) proposes named
steps, continuing after a failure and the row's own columns.

## Built in steps

1. Credentials, handlers, the sender and action tests.
2. Results, files and saved records.
3. The screens and `mb.sent`.
4. An actions lane of their own, so a person waiting for a label is not queued
   behind a sync.

## Stops being right when

A destination changes its refresh token at each use or needs a certificate, or
work runs longer than an hour.
