# Calling outside APIs from an action

**Proposed, not built.** An action should be able to use an ordinary API: send
once, send and check the job later, or fetch a file for a row. Today it sends
one fixed JSON body with one Bearer or `X-API-Key` secret and learns only
whether it was accepted.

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

## Credentials

A connection may name up to four secrets, `CONNECTION__<NAME>__<SOMETHING>`,
and how each is used:

- named headers with a fixed prefix, or Basic auth;
- the whole webhook URL as the secret (`auth: {url: ...}`): it must be `https`
  on the declared origin, and only its path and query are used;
- a request signature: an HMAC of the body, or
  [Standard Webhooks](https://www.standardwebhooks.com).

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

Actions get their own lane, so a person waiting for a label is not queued
behind a sync.

## Trying one without sending

`mb actions test NAME --entity-key KEY --responses answers.json` runs the
handler against answers you write and prints each request it would make. It
sends nothing and reads no secret.

## Not in this design

- A handler gets the row's key and the typed fields, not other columns. It
  cannot build a shipment from an order's address unless the destination
  already has it. Reading columns is a governed query and needs its own design.
- Saving a result on the row for others to see.
- OAuth token exchange, client certificates, AWS signing, sending files.

## Built in three pull requests

1. Credentials, handlers, the sender and the actions lane.
2. Results and files.
3. The screens and `mb.sent`.

## Stops being right when

A destination needs a token exchanged or refreshed, or work runs longer than an
hour.
