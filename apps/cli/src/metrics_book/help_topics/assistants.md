# What a person's assistant may do

An assistant is a connector such as Claude or ChatGPT, or `mb`, that a person signed in.
It never has more than that person. A project gives it tools in git: an action, or a read of
an app, whose file says so.

```yaml
# actions/find_order.yml
label: Find an order
summary: Find one order at the shop by its number, with its lines and status.
does: read
unscoped: Everybody who handles orders may look one up.
fields:
  - {name: number, type: text, max: 40, required: true}
target: {connection: shop, operation: get_order}
roles: [support]
assistants: look
```

```yaml
# apps/purchasing.yml
reads:
  stock:
    permission: see_orders
    label: Stock on hand
    description: Units on hand and sold a day, for each product by its SKU.
    rows: products.product_sku
    metrics: [stock_on_hand, average_daily_units_sold]
    assistants: look
```

| `assistants` | On | What it gives |
|---|---|---|
| left out | anything | no tool |
| `look` | an action with `does: read`, or a read of an app | a tool that answers at once |
| `ask` | an action that changes something | a tool that asks the person, and changes nothing itself |

`run`, an assistant that changes something without a press, does not exist
(`assistants.run_not_allowed`).

## The tool

- Its name is `<app>_<name>` for an action on an app's operation and for a read, such as
  `purchasing_stock`, and the action's own name for any other. At most 64 characters, and
  none that another tool has or would have (`assistants.name_taken`): of two by one name an
  assistant gets neither, also where only one of them names a level.
- An assistant chooses it by `summary` on an action and `description` on a read. Say what it
  answers and when to use it. None, a few words, or the words of another tool are a warning
  (`assistants.hard_to_choose`).
- `look` on an action that sends typed fields to a service is a warning too
  (`assistants.sends_out`): an assistant can put a value it read here into them. The
  person reads "Look also sends what the assistant types to ..." under that service,
  with its `label`, where they switch it on. They read it for a typed row key too.
- `look` does not fit an action a person confirms, by `confirm: true` or because it sends
  values of the row under `from_row` (`assistants.level_not_fitting`).

## Four answers, each a no by itself

1. The person: their roles, values, rows and the action's own policy, as for a press.
2. The file: `assistants:` above.
3. The company: `access/policies/assistant.yaml` (`mb help apps`). A rule there reads
   `R.attr.level`, which is what the file says.
4. The person's choice for this connection: Off, Look, or Look and ask, for each app and each
   service. Off until they choose, on the page where they connect it or under Settings, My
   connected apps. Only their own signed-in browser changes it: no connector, `mb`, key or
   app can. Once the project no longer has the app or service, the choice is deleted: one
   that gets the same name later is Off.

All four are asked at every list and every call. A tool that one of them holds back is not
listed, and a call to it is answered as one that does not exist. The audit log says which
of the four said no: `use_assistant_tool`, with `refused_by` as `person`, `file`, `ceiling`
or `choice`.

An administrator reads which of them says no with `mb assistants show --role support`, for
every tool, and `mb assistants can find_order --as person@example.com`, for one person and
each assistant they connected. Both only read. Your own rights stay `mb actions list`.

On your own development stack, `mb assistants try purchasing` connects an assistant of a dev person
the way a client does, lists the tools of that app as the client sees them and calls each. An
action gets the values of its first test, and any other tool made-up ones. A tool that asks for a
change is only listed, since a development stack changes things at once: `--changes` calls it too.

A connection needs the scope `apps:use`, which a client asks for when a person connects it.
One that was connected before has no tools of the project until it is connected again.

## A call

It goes the way a person's press goes, with the same checks, limits, masks and rows in the
audit log. The action's own policy sees `via: assistant`. What comes back is marked with the
name of the app or service it is from, and as data.

A `look` on a service waits up to 25 seconds for the answer. A service that takes longer is
refused with `assistants.answer_late`, and the assistant may ask again: it only reads.

One list holds at most 40 tools of the project (`MB_ASSISTANT_TOOLS`, which the operator
sets). An app whose tools do not all fit is left out whole. `tools_left_out` then tells the
assistant which app that is and where the person switches another one off, or, for an app that
has more tools than that alone, that the operator can allow more. An app or a service that is
paused lists nothing.

## Asking for a change

An `ask` tool answers `waiting` with a link and changes nothing. The person finds it under Alerts
too. They see what would happen now, worked out as for a press of their own, and approve or decline
it in their own signed-in browser. No connector, `mb`, key or app can answer it, and to anybody else
it does not exist.

- The page names what the change is on: the record with its key and what it holds, or the metric, the
  period and what narrows it. Old text stands under new, and a handler that may delete says so.
- A person who may change a record and not read it cannot approve it. Asking for one is refused with
  `assistants.record_unreadable`.
- An approval counts for exactly what the page showed. Where the row, a total, a unit or the action
  itself changed, nothing is sent and the page shows what is new.
- All four answers are asked again at the approval, and once more before the send leaves. The
  action's own policy sees `via: assistant`.
- `get_request` tells the assistant how it stands: `waiting`, `approved` with how far it came,
  `declined`, `expired` after a day, or `gone` where the person ended the connection. That ends all
  it asked for, and connecting again starts with none.
- The same change asked again while it waits is the same request. At most 20 wait for one person
  (`MB_ASSISTANT_REQUESTS`, which the operator sets); one more is refused with
  `assistants.requests_open`.
- The audit log has `ask_person`, `approve_request`, `decline_request` and `expire_request`, with the
  client, the level and which of the four said no.

`mb actions run` asks in the same way, also for an action whose file names no level: it prints the
link and waits for the answer. A service account runs what its roles allow. On a development stack
of `mb dev up` a change happens at once (`MB_ASSISTANT_WRITES=run`), which the api refuses anywhere
else.

An action on a record of ours goes under Records, and one on a service under that service's
`label`. One that calls two services needs both switched on.
