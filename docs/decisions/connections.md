# Calling outside APIs from an action

An action should be able to use an ordinary API: send once, send and check the
job later, or fetch a file for a row.

**Built:** credentials and signing in for a token (below), `GET`, `DELETE` and `{entity_key}` in
a path, what an action does, handlers with several connections, and results, through the API,
the sender and `mb` (below). The screens start an action from nothing and show its result. A handler can
wait (`again`, "Waiting" below), and a person can continue one that stopped (`resume`, "Continuing"
below). Running totals, an action's own policy and a question before the send leaves are built
too, and an assistant may look, or ask for a change that its person presses
([access](access.md)).
**Not built:** a file as a result and passing one on to the next call, saved records, several rows
at once (`rows: 50`), a sign-in script (`auth.script`), a client certificate, and a refresh token that
changes at each use. An assistant cannot make a change by itself (`run`). A field has no `current`:
that was dropped. `mb check` and a handler's error say "not built yet" of a key or a call of the specs
that is not built, with what to use today, so nobody takes it for a typing mistake
(`metrics_book.project.not_built`, `handlers/child.py`). Without a handler an action sends one fixed JSON
body, and gets back whether it was accepted and the one table its `result` declares.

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
waits: {pause_seconds: 10, wakes: 20}
does: update
uses: [create_label, job, label_file]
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
        return action.again(after=10, state={"job": job.json["id"]})

    job = call("job", path={"id": action.state["job"]})
    if job.json["status"] == "running":
        return action.again(after=30, state=action.state)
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
(23 December 2026). The api serves every one of them ("One press sends once" below).

- **One function decides each call.** `DeclaredAction.operation` reads the deployed file
  again and gives the operation, or refuses: one that is not in `uses`, or one that writes
  for a `read`. Today's single call goes through it, and a handler's calls must too, each
  with its connection's name. So a check that was skipped opens nothing.
- **`reads` answers one question, whether a call changes something.** A `GET` reads and
  every other method writes unless the entry says otherwise: `reads: true` on a `POST`,
  `reads: false` on a `GET`, and on nothing else. An action that creates, updates or deletes
  must use at least one operation that writes (`actions.write_reads`). Refusing every
  changing `GET` would lock out services that only have that. It is outside the operation digest,
  since the sender asks the deployed file at each call. A project that says it wrongly is
  wrong in a reviewed file, which no check can see.
- **`within` holds what is typed, and the service must apply it.** The field is required, or
  leaving it out would get past the limit: `mb check` asks for `required: true`, and the api
  refuses a press without it (`actions.field_required`). It counts for
  `actions.unscoped` only where the value is sent: in the path of a `GET` or a `DELETE`,
  in the path or the body of any other. A `read` of a row needs the row's key sent in the
  same way, or a `within`. Both are asked of every operation under `uses`.
- **A handler builds its own requests,** so no file can tell what they carry. The sender
  asks at each call of a create or a read without `unscoped`: every value typed in a field
  with `within`, or the row's key, is in the call, whole and under any name, and what stands
  under the field's own name is that value. Another call is refused and ends the run. It
  cannot tell whether the service applies the value, nor stop a handler that adds another
  market under a name of its own. Review does. An update or a delete is not asked: it has
  its row, and often looks things up by other keys.
- **A result is refused whole** when a column is not declared, a value has another type or
  there are more than 1,000 rows, or the answer is over the sender's 64 KiB. A cut list would read as the full one.
- **An action has a button, or `mb check` says so** (`actions.no_button`, a warning). The
  places are read from the files as written: an `actions:` list in a page or a report, a
  records block, an app's file, and the screens' own buttons.
  An action for the API and `mb` alone keeps the warning. No key turns it off, since a key
  would be one more thing to keep true. This stops being right when projects hold so many
  such actions that nobody reads the warnings.
- **No row is `entity_key: null`,** in the pending row, in the digest and in the body the
  service gets. The sender refuses a create that names a row and an update that names
  none.

## A picked row and a choice from a read

The api decides both at the press, so a form, a drawn block, an app's page and a direct call
behave the same, and nothing of a browser's list is trusted.

- **A row** is read as the person through the query service. Missing, hidden by a row rule and
  masked answer in the same words. The send keeps the key.
- **The key leaves as any key does.** A policy tag on its column refuses the press unless the
  action's `unmask`, or that of the app's operation, names the tag and the person sees it in the
  clear. A table's `fill` never takes a tagged column for a handler, because a typed value is
  kept for good. A picked key is kept as well, but it is what the action is about, as the key of
  the row it starts from is, so the reviewed file may let it out.
- **A choice from a read** is one of the person's own newest finished answer of that read for
  the same row, which is already kept for 24 hours. An older one, another person's or none is
  refused. An answer counts only when the read ran with nothing typed, as the form runs it: a
  service may repeat what it was asked with, and that would make any typed value a choice. The read is a send of its own, decided, limited and audited as ever, so the check
  adds no way to call the service.
- Both are asked again at the release before a send first leaves, as `within` is. A send that
  has left and waited is not held to the choices again: the answer is kept a day and a wait may
  outlast it. It is still asked whether the person may run the read, see the row and send its key.
- **Not known is not a no.** An answer or a mask that could not be read, and row rules that are not
  published yet, leave a send undecided, and it is asked about again.
- Postgres holds only the shape: the api declares a row and such a choice to it as text. No
  migration was needed.
- **A list** is an array Postgres holds to its shape, count and options (migration 0177). The
  api holds it to the same before `within`, a policy or a kept answer read it, and puts it in
  the order of `options`, so one set of choices is one value. A list from a read keeps the
  order it was sent in: the kept answer's order is nobody's to rely on.

Stops being right: when results are kept for less than a day.

## A handler as it is built

23 December 2026. `mb help actions` is the reference. What follows is why.

- **A process of its own, as uid 1004.** The action worker starts it beside the sender with an
  empty environment and one pipe to the sender. It loads the modules a handler may use,
  gives up every right and only then gets the source, as text. So it needs no file, and
  has none.
- **The kernel takes the rights away.** A seccomp filter lets through 29 calls: to compute,
  to read and write what is open, to wait and to end. It is a list of what is allowed, so
  a call that is new or forgotten is refused. A process without privileges may install one,
  so the container keeps the settings it had. User namespaces would need a wider container,
  and Landlock would add nothing where no file can be opened.
- **On a developer's Mac only the interpreter refuses.** `mb actions test` runs the same
  process there, and an audit hook refuses the same things. That shows an author what will
  happen. It does not hold against code that means harm, so the command says so and a
  project's Claude settings ask first. `mb check` runs unasked, and on a branch that may
  not be the author's own: off Linux it runs a handler's test in the pinned jobs image with
  no network, or lists it as not run.
- **The pipe carries small typed messages** (`metrics_book.handlers.protocol`). The host
  refuses a type it does not know and ends the run. `again` is one. A saved record or a file will
  each be a new one, and an answer may gain keys. No handler of today changes for them.
- **A handler says `does` and `uses`.** One operation's method cannot tell what several
  calls do.
- **Done, failed or unknown.** A run that does not reach its own `done` is failed only where
  its record proves that nothing was written: no call that writes was made, or the service
  refused every one with a 4xx other than 408. Then what it held
  of a total is given back. Any other is unknown and holds it: the handler reads the answer and
  may still end with `done`, but nobody can say that the service did nothing. An update's `GET`
  counts as a call that writes only where its answer was neither a 2xx nor such a refusal. A run
  whose own code broke with nothing written has the reason `handler_failed`. In today's columns unknown is
  `failed` with `sender_failed`, whose words say to check the destination.
- **A secret is looked for in what an answer spells, too.** The sender reads off backslash,
  HTML and percent escapes a layer at a time before it asks, and keeps nothing of a text
  where a secret shows only then.
- **A call without an answer ends the run.** The handler cannot catch it and go on, or a
  careless `except` would send the same thing twice.
- **A token is fetched once for a run.** After a 401 to one that was kept from an earlier
  call, a call that reads is made once more with a new token. One that writes is not.
- **Each call has an id of its own,** the send's id and the call's number, where a header
  says `{send_id}`. A service that knows requests by that id would otherwise take the second
  call for the first one, sent again.
- **`limits` in the action's file** replace fixed numbers. The action's owner sets them,
  within bounds. They are part of what a queued send is bound to.
- **No time zones but UTC and the container's.** `zoneinfo` reads a file for each zone.

This stops being right when a handler needs a library: that library would have to be loaded
before the filter, and reviewed as part of the wall. It also stops when runs get long: one
lane serves sends and handlers in turn, so a long run holds the other sends up.

## A lane of their own for actions

24 December 2026. A send no longer waits for a sync.

- **A process, not a thread or a container.** `mbr action-worker` runs beside
  `mbr sync-worker` in `jobs`, with an advisory lock of its own. A lane is cleaned up by
  ending every process of its users, which a thread could not have apart. A second
  container would need its own secrets, limits and place in every deployment.
- **Its own users.** The sender is uid 1005 and the handler uid 1004. The sync child stays
  uid 1003. No user is in two lanes, so ending one lane's processes cannot reach another's.
- **It holds what a send needs:** the login that takes a send, the connections' secrets,
  where this stack and its apps are, and the login of the metrics store. It has no login to
  the jobs' tables: it waits for sends on the login that takes them. The sync lane holds no
  connection's secret any more. A sync's destination and a notification have names of their
  own, so neither ever used one.
- **One sends at a time.** A worker ends the send of a child it lost. Two workers could end
  the send the other is making.
- **Notifications stay with the syncs.** Nobody waits for one in front of a screen.
- **A sync and a send may now run at once, also to the same service.** Before, one lane kept
  them apart. Neither waits for the other, so a service may see a row written by both in
  either order, and its rate limit is shared. Each send is still bound to its own grant.
- **The sender has no directory.** It keeps nothing, so it needs none, and it looks for the
  settings of its libraries in places that no user of the container can write.
- **A stopped lane has its own alert,** `metrics_book_action_lane_stopped`, which the sync
  lane's reports cannot clear.

**Reconsider when** sends wait for each other: more than one worker needs a send to name the
worker that has it, so that no other ends it.

## What a handler gets

- `action.entity_key`, `action.fields`, `action.person` (id, email and roles) and
  `action.id` (usable as an idempotency key), `action.chain_id` and `action.state` ("Waiting"
  and "Continuing" below).
- `call(operation, path=, query=, json= or form=, expect=)`: one declared operation. It
  returns the status, the JSON or the bytes. A 4xx or 5xx is an answer the
  handler reads, not a failure.
- `action.step(name)`: what the run is on, by a name under `steps` ("Named steps" below).
- `action.done(...)`, `action.fail(message)`, the same with `resume=True, state=`, and
  `action.again(after=, state=)`.

An action ends within its declared `limits`, 10 minutes of work by default and at most an hour,
and after 100 calls by default. Longer work belongs in a scheduled job. Nothing is
retried by the core: a run that dies midway fails the action, because a POST
may already have landed. A handler may call again when it knows that is safe.

## What comes back

`result` declares typed values: `text`, `number`, `bool`, `date`, `url`, `table` and
`file`, the last not built. Only declared values leave the handler, and the database checks them as
it checks input. A `url` must be on a connection's origin. `link_origins`, for others,
is not built. A file is PDF, PNG, plain text or CSV, at most 5 MiB, and
is downloaded, never rendered. Results live 24 hours, stay out of backups and
are read only by the person who asked, while they may still run the action on
that row.

The person who asked gets them with the send's status, over the API and in
`mb actions status`. A column with a policy tag is masked or left out as in a read,
decided when it is asked for. The action's panel and the page Sent show them. The page of
an app reads those of its own listed actions with `mb.sent(send_id)`, with every tagged
column masked, since it is another origin.

## One press sends once

A browser repeats a request, a person presses twice, an agent runs a command again
after a lost answer. Each would send twice. So a send names its press, a UUID from
the caller, and the database holds one send per requester and press:

- The same press with the same values answers with the first send. With other values
  it is refused. A send without a press is refused, so no caller can leave it out.
- A send that may have gone through reads as `unknown`, with "check the service
  first", never as a plain failure to try again.
- `effect` says what it did there. The sender writes down each call before it leaves,
  with whether the connection declares it a read, and the api decides `none`, `part`,
  `all` or `unknown` from that. The record is stored when the run ends, so a sender that
  is killed leaves none, and that reads `unknown`. Where a write may have gone through,
  it is never `none`. "Nothing was done" and giving back a held amount ask for the same
  proof, so a send whose status is `unknown` never reads `none`. Four reasons alone are no
  proof, since earlier senders gave them after a write as well: `destination_refused`,
  `destination_unavailable`, `request_refused` and `response_too_large`. The sender keeps the
  call beside each, and without that record the effect is `unknown`.
- The record of the calls is gone after 24 hours, so the api keeps the effect with the send
  before that, within seconds of its end and by the same rule (`action-effects.ts`). The
  database takes it once, and refuses `none` for a send that is done or unknown. Each round
  keeps one page of them, after the reconcile and beside it, so neither the api's start nor a
  reconcile waits for it. Until it is kept a read works it out. Where the api was down for
  the whole day, it reads `unknown`.
- A handler names the refusals it reckons with at the call (`expect=[409]`), so a finished
  run with one is not `part`. Where it named every refusal and said done, its word stands: the
  effect is `all` and the amount counts, also where no write was taken. Where it did not name
  one, nothing was taken and each was a 4xx other than 408, the host ends the run as failed
  (`refusal_unnamed`) and the amount is given back.
- **What a handler says never stands against the calls.** Where it said done and the send
  failed, or the effect is `part` or `unknown`, the api gives no `result`. What it said is in
  `run.result`, for whoever asked, so the missing name is easy to find.
- A service may refuse inside a 200. The connection says where (`refused_at`), since the
  handler must not judge what was done, and the sender reads it from the deployed file. It is
  outside the operation digest, as `reads` is. An answer that cannot be read there is unclear,
  and so is one that lacks what would hold the refusal, as a GraphQL answer with `errors` alone.
- Such a refusal proves that nothing was done only for an action without a handler, whose
  body the core builds. A handler writes the request, and a second mutation or an alias in it
  can be done while the first reads as refused. There it is noted and `.ok` is false, and the
  amount stays held.
- The api holds `within` and a delete's confirmation, so no door can skip them. A
  delete is refused with the text of what goes and a value that stands for exactly
  those values; a screen or an agent shows the text and sends the value back.
- The database takes a run for lost after a minute more than the action's own
  `timeout_seconds`, not after a minute, or a long handler would be marked failed
  while it runs.

Everybody lists their own sends, and an administrator everyone's: `mb actions sent`, the page
Sent and `GET /api/v1/action-sends`. There is no level in between. The administrator is
decided as for the audit log, which names the same people (`read_audit`), so a project needs
no new rule. The key of the row is kept with the send and read only by the api, which names
the row where the person may run the action on it and see its key now. Where the action has
changed since, nobody can say who may see the row, and the line says that instead. What was
typed and a handler's sentence are kept nowhere new. This stops being right when a team lead
must see their team's sends: that is a rule about people, and needs a policy of its own.

The page is in the navigation of whoever may run an action that sends, or has sent something
before: a person who lost their role still finds what they did. Whoever may read everyone's has
it as soon as the project has an action that sends, since watching what others send needs no
send of their own, and it opens on everyone's while they have none. A project without actions
has no entry.

A read of the list takes one token of the caller's query allowance, as the other lists that
count do: a read decides every line again, may query the dataset and writes an audit row.

This stops being right when a press must hold longer than the row it is kept in: a
press is forgotten with its send, and a database put back from a backup does not
know the presses made since.

## Decided on the values, and asked again before it is sent

An action may have a policy of its own (`policy: refund`), for rules such as "up to
1,000" and "only open orders in my market". Two questions are asked, and both must say yes:
`run` of the shared policy, and `submit` of the action's own, with the values.

- **`decide_on` says what the policy hears:** typed fields, and columns of the row. The api
  reads the columns through the person's own governed query. One that is empty, or that they
  may not see, is left out, and Cerbos evaluates strictly, so a rule about it refuses. The
  read must find exactly one row with that key. So the row's model needs a dimension with
  `primary_key: true`.
- **The row comes first.** One the person may not see answers as a missing action, before
  any rule could tell something about it. A refusal by the policy is `actions.refused`, with
  the fixed sentence its rule carries.
- **One function decides, and it opens no database** (`apps/api/src/access/action-decide.ts`).
  It holds the order of the questions and which refusal wins: `admit` asks who, the fields,
  `within` and the row, and `submit` asks the action's own policy with the totals. A press, a
  dry run, a batch and the release go through both, and the limits shown share its first
  question, its row and what it asks the policy. What it reads comes from the caller, asked
  for only when its turn comes, so nothing is read of an action before the answers that hide
  it. Each no says which question it came from, for the tests of an action.
- **One pure function builds the question** (`apps/api/src/access/action-question.ts`), and
  every door calls the same service. Besides the assigned values it has the person's email,
  `via` and `asked_via`, set last. The email is sent only where the sign-in verified it, or
  a rule such as "only my own" could be met with an address that is somebody else's.
  `mb actions can` builds the same question in Python
  (`apps/cli/src/metrics_book/project/action_questions.py`), so that it needs no api.
  `apps/api/test/action-questions.json` holds both to the same cases. This stops being right
  when the api's image has a command that asks, as the tests of an action are to use.
- **`roles: everyone` is a word, not a role.** The catalog and Cerbos get the text
  `everyone` where another action has a list, so no role of that name can stand for it, and a
  shared policy from before the word lets nobody in. It means a signed-in person. The shared
  policy asks `principal_kind`, and since a project edits that file, the api also refuses
  everyone else before it asks Cerbos (`closedTo` in `apps/api/src/access/authorize.ts`). It
  needs a policy, or it would open the action to all. An action on a record cannot say it,
  since its roles are also the writers of the record type. This stops being right when a
  record type says who writes it itself.
- **A limit is read from the policy, never declared beside it.** `GET /api/v1/actions/{name}`
  asks Cerbos to plan the same `submit` with the fields open, and states what is left. A
  number declared in the action would be a second copy that can differ. It is a help: a press
  is decided as before. A number too high is worse than none, so a field that stands in a
  form the reader does not know gets none, and each number is put to Cerbos before it is given:
  a yes at it and a no one step past it. Where the answer says that more rules apply, only the no
  past it is proven, since a no at it may be another rule's.
  This stops being right when Cerbos gives such a bound itself.
- **Who may do what is the same reading, for somebody else.** The access screens' table and one
  person's reading (`services/action-rights.ts`) ask Cerbos too, and no file says what a rule
  means in words. A role has no assigned values, so the plan is asked with stand-ins whose
  values are turned back into names, and then checked against everyone who holds the role, since
  a rule that names one value does not show for a stand-in. That is a few questions for each holder
  and policy, for at most 500 holders of a role and about 2,000 questions a table, on a page an
  administrator opens now and then. A role that nobody holds cannot be checked, so its line says
  that more rules apply. This stops being right
  when Cerbos says which attributes a policy reads, or when a role is held by so many that the
  check says little.
- **A number has a unit, and the row may say it.** The unit of each number the policy
  decides on is stored with the send, by field (`decided_units`), and the release compares it:
  the policy may allow the same number of either currency, and the row or the deployed action may
  say another by then.
- **It holds for a record's action too.** That one writes at once, so it is asked once. The
  policy hears what the request does: `delete` for a hide, `create` where the write can only
  add, else `update`, as for a budget, whose period may hold one. `replace` in a batch of
  budgets is refused, since the policy is not asked about the ones it hides.

A send may wait ten minutes, and in that time the order may close or the person may lose the
market. So a send of an action with `policy`, or with a field that has `within`, needs a
**release**: the sender asks for it, the api asks the same questions again with the person's
roles and values of that moment, and releases the send for 30 seconds or ends it
(`access_changed`, or `paused` while its app or a connection it uses is
[paused](../specs/2026-12-23-apps-and-their-contracts.md)).

- **The database holds it back, not the api.** `action_send_take` gives no such send to the
  sender without a live release, so an api that is down or slow sends nothing. The send ends
  after its ten minutes (`grant_expired`).
- **A pause is held in the same place.** `action_send_take` ends a send whose connection stands
  in `paused` before it spends the grant, so no sender can leave it out. It knows the send's own
  connection alone. The others a handler may call are in its file, so the sender names them to
  `action_send_pause` just before the take. The send of an action on an app's operation holds
  the app's name where another holds its connection's, so a paused app ends it the same way.
  That function can only end a send, and only when one
  of the names is paused. A pause between that call and the take, of such a further connection,
  does not stop that one send.
- **An outage is no refusal.** Only a known refusal ends a send: not found, a masked field or
  a row rule. When Cerbos or Postgres does not answer, the warehouse cannot run the read, or
  the api runs with row rules that are not published yet, the send stays and the sender asks
  again after ten seconds.
- **An answer counts for the request it was made for.** Once the sender has asked anew, an
  older answer changes nothing. The audit row then has a second one, `unused`.
- **The last audit row says how it ended.** `audit_event` only takes rows, so a press that
  Postgres refuses after its `accepted` row adds a refusal with the same code the caller gets.
  When a batch is refused, every item that had `accepted` adds one with the reason
  `batch_refused`. Where the connection broke during the write, the reason is
  `outcome_unknown`, since the write may be there. A record write has no press, so its caller
  gets `actions.outcome_unknown`, which says to look at the row and never to retry. It can also be written for a connection
  that was never made, which errs on the safe side. A release that could not be given adds
  `unavailable`. A row names the policy (`submitted`) only where the policy was asked.
- **A send that waits holds up no other for long.** The sender takes the oldest it may take,
  and asks for at most five releases at a time, since one lane sends and a release is short.
  A turn gives the api three seconds to answer for an older send before a younger one
  leaves. Without that, an older send would lose each release to a long handler.
  Where the api takes longer than that, the younger send still leaves first, and under a
  steady queue of slow handlers the older one can run out its grant unsent.
- **Every send** is held to its press by the database as well (`action_send_held`): not suspended,
  still every role, the same assigned values, and the sign-in or the key it was asked with not
  ended. Any change of a value ends it, a raised limit too, since a rule may read a value either
  way and nobody can tell which change is harmless. The person presses again
  ([Reverse ETL](reverse_etl.md)).

What remains: the thirty seconds between the release and the send, and the time a handler
runs after it. A send queued before a deployment that gives its action a policy leaves
without one. So does a send with a `within` field that was queued before migration 0160: it
leaves under the check in the database alone, within its ten minutes.

This stops being right when several lanes send: five releases at a time is counted for one.

## Running totals

An action may count what was done with it (`totals`), so that its policy can say "5,000 a day".
Postgres holds the count (`action_total`), for every door together. The api reserves first and
asks after:

1. `action_total_reserve` takes one advisory lock for the total, or for the total and the person,
   adds what this press would, and returns the total with it. That is a transaction of its own.
2. Cerbos is asked `submit` with those totals.
3. A yes is settled in the transaction that queues the send or writes the record. A no, a delete
   without its confirmation and any failure take the reservation back.

- **No transaction is held open over the call to Cerbos.** A lock from the question to the send
  would do the same, and one slow answer would then hold a connection and everyone behind it.
- **A reservation counts from the start,** so of two presses at once the second sees the first.
  The price: a press may be refused because of one beside it that is refused a moment later.
- **One that is never settled stops counting after five minutes,** and cannot be settled then: the
  send or the write fails and nothing happens. Settling takes the lock of the total too, so none
  is kept just after another press counted it out.
- **Only what surely did nothing is left out:** a send that failed for a reason other than
  `sender_failed`, the line its status draws between `failed` and `unknown`. So is one that a
  person continued: the send that goes on from it holds the amount ("Continuing" below).
- **Before the send leaves** the total is read as it stands for that send: what counted when it
  was pressed, itself included. Sends that wait together would otherwise refuse each other.
- **Each unit is a sum of its own** (`unit`). 1,000 EUR and 1,000 DKK are never added up, so a
  limit of 1,000 a day is 1,000 in each. The unit is the summed field's, fixed or from the row as
  the press read it, and a send is asked about again in the unit it was pressed in. A count has none.
- **A press counts once.** Its id finds its reservation again, for the same amount and unit only.
  A record has no such id, so each write counts.
- **What is left is shown by the same function** that counts (`action_total_used`), less from the cap that
  Cerbos' plan leaves. It reserves nothing, so it is true when it is read and may be gone at the press.
- **A total that cannot be read is an error, never 0,** and a send without a part in one is refused.

`action_total` is in the backup with its rows. After a restore a total lacks what was pressed
since that backup ([restore](../operations/backup-restore.md)).

This stops being right when a total must reach further back than 31 days, since older rows are
deleted, or when so many press at once on one total that they wait for its lock.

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
  on the origin in use (the file's, or the operator's `CONNECTION_ORIGINS`), and only its
  path and query are used;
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
[the spec](../specs/2026-12-23-what-an-action-can-do.md) (S4). So the connection says
which kind it has, `changes: false` or `changes: true`, with no default: a file that
leaves it out or says `true` is refused by `mb check`, the build and the sender before
the token is used. Finding out at the first run would spend the token. The sender still
refuses an answer with another token, for a file that was wrong.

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

**A lost answer is not "could not be reached", and a refusal is a 4xx other than 408 or, for
an action without a handler, one that stands inside a 2xx where the connection says so.** Once the
request is being written, a timeout, a broken connection, a 408, a 5xx, a redirect, or an answer
that does not read or is too large says "check the destination before trying again". A
service may answer each of them after it did the work. So does a 2xx whose result cannot
be read or kept. Any other 4xx says that the service refused, and stays "the destination refused".
Before the request is written, nothing was sent, and the person may simply try again. The
one exception is an action with `does: read`: it changes nothing, so a lost answer is
"could not be reached". The action decides that, never the method or `reads: true`, because
an update or a delete may call a `GET` that changes something. The same holds for a
handler's call without an answer. Syncs and notifications keep their own reasons and
retries.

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
- Per call: 15 seconds and 32 KiB out unless `limits` says otherwise, and 1 MiB back.
- A handler is reviewed code, like a pipeline, but it holds no credential and has no
  network, so it cannot send what it reads elsewhere. It can still put it into a call its
  action allows, to a service its action uses. The review of `handlers/` and of `uses`
  is what stops that.
- **This moves a boundary:** data from a destination now reaches the app
  database and the person, through the declared result only.
- **So does `from_row`:** data from the warehouse reaches an outside service, one row at a time,
  as the person sees it and has confirmed it.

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

`call` is answered from the file: a test sends nothing and reads no secret. `requests` may
leave out a call that reads, and must name every one that writes. A request the connection would not allow, or a
result outside `result`, fails the test as it would fail for real. An action
with a handler and no test fails `mb check`. For an action with `operation:`,
`mb connections test` shows the request.

`mb actions test NAME` runs one action's tests and prints every request. `mb check` runs
the same function, and that of `mb connections test`, for what a change touches: a
connection's own test, and the test of each action whose handler, file or connection
changed (`outbound_tests`). A test proves the handler against the answers its author wrote, not that the
destination really answers that way.

**A test may also say who presses.** `who` names a person in `tests/people.yml`, and `expect`
says how it ends for them: `outcome` is `done`, `refused`, `failed` or `unknown`, and `by` what
refused. Whether they may is asked of the api's own decision, not of a copy: `mb check` starts
the pinned Cerbos with the project's policies and the core's api image with
`node dist/decide.js`, once each for all cases. The handler then runs as above, so `failed` and
`unknown` come from the code that decides them for a real send.

- `mb check` adds the cases nobody writes, each made from a test that ends `done` with one thing
  changed: another role, a value that is not theirs, a masked column, a lost answer, an answer
  that is an error or nonsense and holds a secret.
- An action with a policy has a test on each side of it (`scenarios.missing`). This replaced a
  check that only counted Cerbos suites, which type the action's roles again and so miss a change
  to them.
- Without Docker or an image nothing is proven, and the check says so: a warning, and a refusal
  under `mb check --all`. It pulls nothing. A released core names its images by digest, so a
  moved tag proves nothing. Only a checkout of the core uses its own build, and it says which.
- For an administrator who may run what their roles do not say it warns: that is wider than the
  action's file, and may be meant.

**Reconsider when** a project cannot run Docker where it checks, or the two starts take most of
the 30 seconds that 50 actions may cost.

## The row's own columns

24 December 2026. If the person may change it, it is a field; if it must be what our data says, the api reads it. `from_row: [products.product_name]` gives the handler
`action.row["products.product_name"]`.

- **Its own word.** The first design said `reads`. `reads: true` on an operation already says that
  a call changes nothing, and one word for two things is misread.
- **Two reads, one answer.** The read before the press (`GET /api/v1/actions/{name}` with the row's
  key, or a dry run) gives each value, when it was read and a digest. The press carries the
  digest. The api reads the row again at the press and refuses where the digest differs, with the
  values as they are now. So what was confirmed is what leaves, and nothing has to be kept
  between the two. The digest covers the action, what its send is bound to, the key, and every
  name and value. A press with no digest gets the same answer, so the caller always has the values
  to show.
- **The digest is keyed and stays with the send.** It is an HMAC under a key derived from
  `AUTH_SECRET`, since it lands in shells and transcripts where a short value could be guessed
  from a plain hash. The send keeps it after the values are deleted, so a repeated press with
  another digest is refused as other values under one press are.
- **A mask refuses.** For a policy a masked column is left out, and a rule about it says no. Here
  nothing would say no: the handler would send an empty text or a hash as if it were the value.
  So the press is refused and names the column. A tag that `unmask` does not name refuses for
  everyone, also one added since the build, since the tags are read from the catalog each time.
- **Asked before the row.** Whether a column may leave is asked of the column alone and answers
  the same for every key, so it tells nothing of a row the person may not see.
- **A number is exact decimal text,** as every governed read gives it. A policy compares numbers,
  so `decide_on.row` hands them over as numbers and leaves out one a double cannot hold. A value
  that is sent on must not change on the way.
- **A table of their own** (`action_send_row`), not the send's `fields`: those stay for good and are
  in the backup. So a table's `fill` takes no tagged column for such an action, whatever `unmask`
  says. The api writes it in the transaction that queues the send, the sender reads it
  through one function while it holds the send, and a trigger deletes it when the send ends.
  A trigger, since about ten functions end a send, and one that forgot would leave values
  behind. Backups leave its rows out. The sender refuses a send whose values are not exactly the
  columns the deployed file lists.
- **The release asks about the columns again, not for the values.** The person confirmed those.
  An action without a release keeps the check of the press for its at most ten minutes.
- **No app lists an action with `unmask`.** The app's page reads the result with `mb.sent`, and a
  handler could put a value it was given into that.
- **One dialog for a script's press.** The shell first asked about the action and then, once the api
  refused, about the values or the delete. Two questions in a row teach a person to press without
  reading. It asks the api first now (`GET /api/v1/actions/{name}`, and for a delete a dry run, since
  only that gives `confirm` for the very values), and the script's call waits. A press without a key
  is asked about the same way, since only the api can say that it deletes. A second dialog means
  that something changed. The price is a request before each dialog.
- **A format never rounds what is confirmed.** A number is written as its dimension's `format` says,
  and by its digits where the format would leave some out.
- **What a handler does with a value** is for its review, as with every call it makes. It could
  give one back as a result or say it in `action.fail`, which is kept for 24 hours.

This stops being right when a press takes many rows (`rows: 50`): nobody reads 50 rows of values,
so another way to confirm is needed. It also stops when a handler needs a value of another row or
a metric.

## What an action's row is called

24 December 2026. A person who reads "Purchase order 7" on an app's page and "For 7" in our dialog
cannot tell whether the two are one thing. So every dialog that asks for an action says the row's
name, then its key, and so does the page Sent.

- **No key of its own.** The name is the `label:` of the entity's page, else the one `label:` that
  the tables of those rows have (`project/entity_names.py`). A second place to say it could say
  something else. Tables without a `label:` are not counted against the others. Two that differ
  give the key alone and a warning.
- **One digest.** The row's digest covers the name beside the values of `from_row`, so the refusals
  (`actions.row_unconfirmed`, `actions.row_changed`), `--confirm-row` and the dialogs stay one
  mechanism. A second one would ask a person twice about one row. An action whose rows have no
  name keeps the digest it had.
- **The send keeps the digest of values only.** `action_send.row_digest` stays null where a name
  alone was confirmed. A repeated press then answers with the first send also after a rename: what
  was sent is the key.
- **Asked for where the action asks to confirm.** A press of an action with `confirm: true` needs
  the digest where the row has a name. Any other press runs without one, for callers that were
  shown nothing, and one with an old digest is refused. Our own screens always send it.
- **No row yet, the key alone.** An app makes an order, and the next press is about it. The
  warehouse has it after the next load, so a key without a row goes on where saying so tells
  nobody anything: `row.name.not_in_data`, "Not in our data yet, so check the number". The digest
  covers that state, and an action with `confirm: true` asks for it, so a row that arrives with a
  name before the press is `actions.row_changed`.
- **Not where a row rule could be the reason.** With a rule on any dataset of the entity, a missing
  row and one that is not theirs get one answer, `action_not_found`: another one would tell the two
  apart. A rule holds for everyone, so it is asked of the data and not of the person. Where the
  published catalog or the api does not say whether there is a rule, there is one.
- **Not where the decision needs the row.** `from_row` has nothing to send, and a policy with
  `decide_on: {row: [...]}` nothing to decide on.
- **Only a read that was answered counts.** One that failed, and rules that are not published yet,
  are "try again". Two rows with the key, a masked key, and a key no row can have, such as a word
  where keys are numbers, are not found as before.
- **What was not known stays so.** `action_send.row_not_in_data` keeps it with the send and
  `row_not_in_data` with the audit row, so Sent gives the key with "Not in our data when this was
  sent" also after the next load: a name there would say that the person had read it.

**Reconsider when** a project with row rules needs its apps to act on things newer than the last
load, or a project needs another name in the dialog than its pages show.

## Named steps

24 December 2026. A run of several calls takes a minute, and a person who waits, or reads that
only part was done, wants to know how far it came. The action's file lists `steps`, and the
handler says which one it is on.

- **Only a number leaves the handler.** `action.step` looks the name up in its own process and
  hands over its place in the list. The sender refuses anything else on the pipe, so neither the
  handler nor a service it read from can put a word on the screen this way. The price: a step
  cannot say "picture 3 of 7". How often it finished is counted instead.
- **The words are kept with the send,** as the api read them from the deployed file when it queued
  the send (`action_send.step_names`). Read from the file at each look, an edit would rename what
  was done last week. They are not part of what a send is bound to: that would close the status of
  every earlier send for a changed word. The sender compares the two lists before its first call
  instead, and sends nothing where they differ, or a number would stand for another word.
- **Written before the next call leaves,** in a transaction of its own
  (`action_send_step`). The handler gets no answer to a step. Its next message is read only once
  the step is kept. Where it cannot be kept the run ends (`step_unkept`), since a call after it
  would leave with nobody knowing how far it came. The price is one short write for each step, and at
  most 1,000 in a run.
- **Finished means that the next one was named,** or that the run ended `done`. The handler
  has no call that says "finished", which it could forget. The step it named last is running until
  the run ends, and afterwards it is where the run stopped.
- **`effect` alone says what was done.** A step is the handler's word for where it was. The
  heading, the advice and what a send held of a total come from the calls, as before. So "Nothing
  was done" can stand over a step that finished, such as a lookup.
- **Counts, not a list of every report.** Each step has a count, beside which one is now and which
  was before. That answers what is shown, and holds less of what a handler could hide in an order.
- **For good, and in backups,** as the effect is. A line that says "Only part of it was done" is
  read long after a day. What stands there is words from git and counts.
- **Whoever may read the status sees them,** an administrator too. On Sent also the
  person whose send it was, where the action is another one now: the words are those of the day
  they pressed. The page of an app and a script are told nothing.

This stops being right when a person needs to read what differs from run to run, such as which
picture failed. That is text of the handler's own, with the rules of `action.fail`.

## Waiting

24 December 2026. Many services start a job and are done minutes later. A handler that slept until
then would hold the one lane that sends for everyone. So it ends its run with `action.again`, and
is run again.

- **The same send, not a new one.** One row, one press, one audit trail, one amount held. Its status
  is `waiting`, with the time it wakes. `action.chain_id` is the send's own id, or that of
  the first of its chain where a person continued one ("Continuing" below).
- **A wake is taken once, by Postgres.** What the handler kept is deleted in the statement that hands
  it to the sender, and only the sender that holds the send can read it. A run that dies after that
  has nothing left to start from, and ends `unknown`. It is never run again from the old state,
  since nobody knows which of its calls landed.
- **Every wake is a first take.** The api gives each a new grant, by the release that sends with a
  policy already use, and asks what it asks there: sign-in, roles, assigned values, the policy
  with the row as it is now, the columns under `from_row`, and what is paused. So a send whose
  action has no policy is asked about too, once it has waited. The values of `from_row` are
  those the person confirmed: reading them anew would send what nobody saw.
- **Another action ends it.** The state was written by one version of the handler. Handed to the next,
  it could mean something else. So a deployment that changes the action, its handler or its
  connection ends a send that waits. One that changes nothing of it does not.
- **The file sets the bounds** (`waits`), as `limits` does. The shortest pause is at least 5
  seconds, since each wake is a decision, an audit row and often a query, and below
  `total_seconds`, or it would never be woken. `total_seconds` says
  until when a run may begin. One that began in time may finish within `limits`: to cut it off
  would leave a write that nobody knows of.
- **The limits are of the whole job.** Calls, working time and steps are added up from run to run, so
  a handler cannot get round a limit by waiting.
- **What it kept is no record.** It may hold what a service answered. So it is at most 8 KiB, in a
  table of its own that no login reads and no backup holds, and a trigger drops it when the send
  ends. A restored stack finds a send that waits without it, and ends it.
- **What an earlier run did is remembered with the send** (`action_send.wrote`), beside the
  record of the calls. That record is gone after a day, and "Nothing was done" and giving an
  amount back must not come back when it is.
- **It counts among its caller's 20** until it ends. One lane runs every handler, so without that
  one person's waiting sends could fill it.
- **It waits its turn.** A wake that is due queues behind the sends that were asked for before it
  was due.
- **An empty state is refused.** That is how a handler knows its first run, so one that kept
  nothing would do the first part again.
- **The page of an app is told `sending`.** Its contract has no other word for "not ended yet".
- **Lost access hides the send's own address,** as for any send. The panel then reads the ending from
  the person's own list, which names no service and nothing they may no longer see.

There is no button that stops one. Pausing the app or a connection ends it at its next look, for
everyone who uses it.

**Reconsider when** people wait for jobs longer than an hour, which needs a schedule and a
notification rather than a panel, or when they ask to stop one send of their own.

## Continuing

24 December 2026. A run of several calls can stop halfway, and starting over would do the first
part twice. So a handler ends with `action.fail(message, resume=True, state={...})`, and the person
who sent it goes on from there.

- **A new send, not the same one.** The person looks and says yes a second time, so it has a press,
  a decision, an audit row that names the first send, a grant and the ten minutes of its own. The
  first send stays as it ended. `action_send.continues` names the one before and `chain_id` the first.
- **Only where every call of the chain can be told:** a 2xx, or a 4xx other than 408. After a lost
  answer, a 408 or a 5xx nobody knows what was done, and going on would guess. A 5xx to a read
  counts too: the rule has to be one that an author can remember. The host decides it from its own
  record of the calls, whatever the handler asks.
  The database judges the same record again (`action_send_goes_on`): when the sender ends the send,
  when a screen asks whether to offer Continue, and at the press.
- **Only where something was done.** Where no call that writes went through, starting again is the
  same and simpler. A Continue under "Nothing was done" would say two things at once.
- **Only while its record has room.** The record of a chain holds every call of it, and the database
  takes 512 KiB. A run that did everything and could not write that down would read as one that
  nobody can tell of. So nothing is kept once the calls that one more run may make could pass it.
- **Such a send ends as `destination_refused`,** and the database takes a time to continue until with
  no other reason. What it did is kept in `wrote`, so it holds its part of a total where it wrote.
- **What was kept moves to the new send in the transaction that queues it.** So it is given once,
  and two presses at once give one run: the second finds the row locked, and then the send that goes
  on from it. Where the new send never runs, because a sender was down or access went, the state
  is gone and the chain ends there, which the person reads. The other choice, to give it back, could run the same part twice.
- **The api names no value.** The request holds a press id and what the person confirmed. Action, row
  and fields are read from the first send, and the database compares the two sends again: action,
  connection, operation, digest, row, fields, units and steps.
- **Changed means that it could act differently:** the digest of the action with its handler and
  connection, the steps, and the units of its amounts. The steps are in no digest ("Named steps"
  above), so where they alone changed, what was kept stays until its day is over. It is refused all
  the same, and no run gets it. A label, a policy or the roles may change:
  they are asked anew at the press.
- **They still hold all they had.** The check a take makes (`action_send_held`) is made at the press:
  every role of the first send, the same assigned values, and the sign-in it was asked with not ended.
  That is stricter than a new press, since what was kept was read with that access.
- **The columns of the row are read again,** other than at a wake: here somebody looks. The values the
  first send gave stay for the 24 hours too, to say which changed. The api shows an old value only of
  a column that it has just read in the clear for this person.
- **A pause leaves the button.** It ends, and the state is still there, so the press says that the
  connection is paused. Lost access takes the button away.
- **Calls, steps, time and waits count from zero,** since it was allowed anew. A chain is continued five
  times at most, held by the database, so a handler that always stops does not go on for ever.
- **A step that finished stays finished,** and the one it stopped in counts when it finishes. The calls
  of the earlier runs stand in the record of the new send, so `effect` speaks of the whole job. A
  refusal the chain went on from is no part left undone.
- **An amount counts with the last send of its chain,** from the time of that one. While a Continue is
  being decided both count, and the api takes off what the first counts for, read after the
  reservation. So a press beside it can be refused a moment too early, and no limit can be passed.
  Where the first send held nothing any more, the new one is counted like any press.
- **For a person alone.** A service account has nobody who looks. The page of an app is told nothing
  of it, and an assistant has no tool for it: Continue stands in our panel, on Sent and in
  `mb actions continue`.
- **An older sender takes no such send,** since it would run the handler from its start: the function it
  calls passes over them, and they run out after ten minutes. A newer sender on an older database
  finds none of its functions and sends nothing.

**Reconsider when** people come back after a weekend to go on, which 24 hours do not allow, or when
somebody else than the sender has to finish a job.

## Not in this design

Client certificates, AWS signing, a sign-in script, a refresh token that changes,
sending files. [What an action
can do](../specs/2026-12-23-what-an-action-can-do.md) proposes them.

## Built in steps

1. Credentials, handlers, the sender and action tests. Built. So are waiting and
   continuing.
2. Results, files and saved records. Results are built.
3. The screens and `mb.sent`. Built.
4. An actions lane of their own, so a person waiting for a label is not queued
   behind a sync. Built.

## Stops being right when

A destination changes its refresh token at each use or needs a certificate, or
work runs longer than an hour.
