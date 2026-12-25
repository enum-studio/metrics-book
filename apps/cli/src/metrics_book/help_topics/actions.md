# What an action does, and what it may call

`actions/<name>.yml` is one thing a person can do from Metrics Book. Its target is a
record kept here (`target: {records: customer_note}`) or one operation of an outside
service (`target: {connection: shop, operation: change_price}`). This topic is about
the second. `mb help connections` explains the service's own file. A third target is an
operation of your own app ("An operation of your own app", below).

## The four kinds

| `does` | Starts from | Rules |
|---|---|---|
| `create` | nothing | `within`, or `unscoped` with the reason, where nothing else narrows it |
| `read` | the row of its `entity`, or nothing without one | only operations that read; may give a table back |
| `update` | a row | what an action does when it says nothing |
| `delete` | a row | `confirm: true` |

Left out, an action over a `DELETE` operation is `delete` and any other is `update`. An
action on a record has no `does`: each request creates, changes or hides one.
`mb actions list --json` shows for every action what it does, what it starts from and
what it may call, worked out where the file leaves it out.

`assistants: look` gives a `read` to a person's assistant as a tool, and `assistants: ask`
says a change may be asked for (`mb help assistants`).

```yaml
# actions/create_product.yml
label: Create product
does: create
entity: products.product_sku
fields:
  - {name: title, type: text, max: 200, required: true}
  - {name: market, type: choice, options: [DK, SE], within: markets, required: true}
target: {connection: shop, operation: create_product}
roles: [buyer]
```

```yaml
# actions/list_categories.yml
label: List categories
does: read
unscoped: The categories are the same for every market.
fields: []
target: {connection: shop, operation: list_categories}
result:
  - name: categories
    type: table
    columns:
      - {name: id, type: text}
      - {name: title, type: text}
roles: [buyer]
```

## Where the button stands

A person presses only what a screen offers. `mb check` warns about an action that no
screen offers (`actions.no_button`) and gives the line to add.

| The action | What gives it a button |
|---|---|
| starts from nothing: `does: create`, or `read` without `entity` | `actions: [name]` at the top of a page, or under a records block or a table block, whose header shows it; a custom block's, an HTML report's or an app file's `actions:` |
| starts from a row of its `entity` | `actions: [name]` under a table block of those rows; a custom block's, an HTML report's or an app file's `actions:` |
| writes a record (`target: {records: <type>}`) | a records block, `- records: {type: <type>}`, or a table block's `actions:` |
| writes an `annotation` | a trend chart of a metric the type attaches to, with `date: point` or `range` |
| `set_budget`, on `budget` records | the Budget tab of a metric's page |
| explains a follow-up (`target.explanation`) | the Inbox, for the follow-ups of an alert's `follow_up.records` |
| sends to an app's operation | `actions: [name]` in the app's file |

A press from a table's row sends the row's key, and the api reads it as a value of the
primary key of the entity's model, whichever dimension of that model `entity` names. So a
table lists an action on a connection that has an `entity` only where the table's key is
that primary key: `rows` is one dimension of the entity's model, never a list. Where a link
that opens a page by another name, or a breakdown, reads the table by `rows`, or `rows` is
written without its model, `rows` is the primary key itself. Where the model has no primary
key, `rows` is the `entity`. A primary key marked `hidden: true` is read by no table, so
remove `hidden` from it. `mb check` and `mb build` refuse the rest (`pages.app_action`).
A row whose key or `rows` value is masked for the person, or whose first column is
withheld, says "Key masked for you" in place of the button. Which key the script of a
custom or drawn block sends is not checked there.

**Fields may start from the row.** A table's `fill` says which of its columns a button's
fields start from, `fill: {hold_order: {comment: owner}}`, by action, then field, a column
as `columns` names it. It is for an action with a handler that a row offers, and for one on
an app's operation; the rules for columns and values are those under "An operation of your
own app" below. A column with a policy tag never fills a field of a handler's action, whatever
its `unmask` says: a filled value is kept with the send and in backups for good, and a value
under `from_row` is deleted when the send ends. List the column there instead.
An action that sends one operation, writes a record or starts from
nothing has no `fill`. Where the person changes a filled value, the panel says under that
field what it started from and what stands there now, such as `100 to 120`. A column with a
number format is written as the table writes it, and by its digits where the format would
round it.

An app's page asks for one that starts from nothing with `mb.action(name, {fields})`, and
for any other with the `key` of its row. An action meant for the API and `mb` alone keeps
the warning: nothing is wrong with it, and no key turns the warning off.

A button has room for 28 characters. A longer `label` is cut with dots on the page, and
`mb check` warns (`actions.label_long`). Say what the button does, such as `Create
product`, and put the rest in `summary:`.

## What the row is called

Whoever confirms an action reads what it is for: the row's name first and its key beside it,
such as `For Purchase order 7 (7)`. The panel, our dialog for an app's page, an HTML report or
a `custom` block, and the page Sent all say it. The panel's title holds the name alone, with
the key on the line below, after what the key is: the `label:` of the key's own column in the
semantic model, as in `SKU LT-9482`, and `Number 1040` only where that column has no label.
`row.name.key_label` gives that label. An action on an app's operation has it where the
operation names an `entity`. There is no key for it: the name is the `label:` of the entity's
page, as `entity_label` in `mb page list --json` gives it, else the one `label:` that the tables
with `rows: <the entity>` have. `mb check` warns where no block has one (`actions.row_unnamed`)
and where two differ (`actions.row_names_differ`): write `label:` on the entity's page.

- The api reads the name as the person, under their row rules and masks. A key they may not see
  is answered as a missing action, before anybody is asked.
- A key that no row has, such as of a thing made in an app a moment ago, goes on with the key
  alone and "Not in our data yet, so check the number" (`row.name.not_in_data`). When the row
  has arrived with a name before the press, nothing is sent and the refusal shows the name
  (`actions.row_changed`). Sent keeps the key
  with "Not in our data when this was sent", also after the next load.
- It stays a missing action, in the same words as a row that is not theirs, where a row rule is
  on any dataset of the `entity`, or nobody can tell whether one is. So it does for an action
  that needs the row: one with `from_row`, or with a policy that reads columns of it
  (`decide_on: {row: [...]}`). A read that failed, and row rules that are not published yet, say
  "try again".
- Where the name is masked for them it says "name hidden from you" beside the key. A row without
  a name, or an operation without `entity`, shows the key alone.
- `mb actions show NAME --entity-key KEY` and `mb actions run --dry-run` give `row.name` and a
  `digest`. An action with `confirm: true` is refused without that digest
  (`actions.row_unconfirmed`), as are values of the row (below), and any action is refused with
  one from before the row was renamed (`actions.row_changed`). Both say the name as it is now:
  show it to the person, and run it again with `--confirm-row` only when they say that it is the
  one they mean. An action that does not ask to confirm runs without a digest.

## The line above the button

`summary:` is optional: fixed words a person reads above the button before they press,
such as what happens and whether it can be undone.

```yaml
summary: The money goes back to the customer's card. This cannot be undone.
```

One line of plain text, at most 200 characters. No name is filled in, so `mb check`
refuses `{` and `}`, and a second line. It is shown and is never a safeguard: it changes
no decision. A delete still asks with the api's own words. `mb actions show` prints it,
and `mb actions list --json` carries it.

## The line that heads a result

`done:` is optional: fixed words that head the result of a press that did all of it, in
place of "Done".

```yaml
done: Refund sent
```

It follows the rules of `summary`: one line of at most 200 characters, no `{` or `}`.
`mb actions show` prints it after `When done:`, and `mb actions list --json` carries it.

The action panel takes the heading of a send from its `status` and `effect`, and never
works it out from the calls:

| the send | the heading |
|---|---|
| `effect: all` | `done`, or "Done" |
| `effect: none` | "Nothing was done", with "Change and try again" |
| `effect: part` | "Only part of it was done", with Continue where the handler can go on |
| `effect: unknown`, or none | "We cannot tell if it went through" |
| not finished | "Sending" |

Under the heading stands the handler's own message, else the api's advice. Where the
effect is `part` or `unknown` the advice always stands, since it says where to look, the
message below it. After `part` or `unknown` the panel has no button that sends again. Where
the handler said that it can go on, a button Continue goes on from there and does nothing twice
("Let the person continue" below), and what is done already stands in place of the advice, as the finished steps where the file has them. For a handler, whoever sent it also
sees the calls that write as steps, each with its operation and connection in words, for
24 hours. Where the action's file has `steps`, those stand there in place of the calls, also after
24 hours, and below them the calls that did not go through. Unless all was done, the writes that
went through are listed there too. While it is sent the panel says which step it is on. The panel names the connections it goes to under its title. A connection is named
by its `label` (`mb help connections`), else by its file's name put in words.

The api writes the advice after `part` and `unknown` from the handler's calls, so the panel
and `mb actions status` say the same: "Shop has it, Books does not. Check Books before you do
the rest." and "Check Shop before you do it again." Where the calls show no service, or are
no longer kept, it reads "Check what is missing before you do the rest." and, for a handler,
"Check the service before you do it again": an action that is one operation names its service
also then. In the list of what was sent, somebody who may no longer run the action is told
the same without a service's name.

## Who may do it to what

An update, a delete and a read with an `entity` start from a row, so the person's row
rules hold them to rows they may see. A create has no row yet, and neither has a read
without an `entity`. So such an action says one of two things:

- **`within: markets`** on a field: what is typed must be one of the person's own values of
  `markets`. The field is `text`, `choice` or `list` and `required: true`: `mb check` refuses it
  without, since leaving out a market must not get past the limit on markets. The name is one that a row
  rule or a policy in `access/policies/` reads (`actions.within_unknown`). A person without
  such a value can type nothing.
- **`unscoped: <why>`**: a sentence that says why everyone with a role in `roles` may.

The core holds what may be typed, and the service must apply the value: a service that
ignores the market it is sent lists every market. So a `within` counts only where its value
is sent. A `GET` and a `DELETE` send no body, so there the field stands in the
operation's path, as in `path: /markets/{market}/products`. A `read` with an `entity` sends
its row in the same way: `{entity_key}` in the path of a `GET`, or a `within`. This is asked
of every operation under `uses`.

A handler builds its own requests, so the sender asks at each call instead. In a create or a
read without `unscoped`, each call carries every value typed in a field with `within`, or
the row's key: whole, in its path, query or body, under any name. A field's own name holds
that value and no other. A call without it ends the run (`call_scope` in `mb actions test`).
Where one of the calls needs none, such as a list of categories, say `unscoped`.

`mb check` refuses one with neither (`actions.unscoped`). Where the rows of a create's
`entity` are narrowed by several values, each needs its `within`.

`entity` may be left out only for a create or a read. Then no path of its operation has
`{entity_key}`, and the service gets `"entity_key": null`.

The api holds `within` as well, before anything is sent: a value the person was not given is
refused (`actions.outside_within`), through every door. A press that leaves the field out is
refused as one without a required field (`actions.field_required`).

## Picking a row, or a choice the service gives

**`type: row`** is the key of a row of a model, picked from the rows the person may see.
`of` is the model's `primary_key` dimension, `label` a dimension of the same model that names
a row. The form searches as they type and shows at most 50. The value is the key as text.
Only a text can be searched, so a key that is a number needs a text `label`
(`actions.row_of_invalid`).

```yaml
# actions/move_stock.yml
fields:
  - {name: warehouse, type: row, of: dim_warehouses.warehouse_id, label: dim_warehouses.name, required: true}
```

The api reads the row at the press, as the person. A row that is missing, one their row rules
hide and a masked key are refused alike (`actions.row_unknown`). Whoever may not query the
model's datasets does not have the action. It is not offered under `roles: everyone`.

The key leaves for the service, so one with a policy tag needs `unmask: [<tag>]`: in the
action, or on the operation in the app's file where the target is an app. `mb check` and
`mb build` refuse it without (`actions.row_of_tagged`). With it the key goes for whoever sees
it in the clear and the press is refused for everybody else (`actions.key_held`), asked again
before the send leaves. The key is kept with the send and in backups, as any typed value is.
A record type has no such field, so an action on a record takes none
(`actions.field_wider`).

**`options_from`** on a `choice` or a `list`, in place of `options`, takes the choices from a read action:

```yaml
# actions/add_member.yml
fields:
  - {name: list, type: choice, options_from: {action: list_lists, value: id, label: title}, required: true}
```

**Several choices** are `type: list`, with `options` (1 to 200 texts) or `options_from`:

```yaml
fields:
  - {name: days, type: list, options: [mon, tue, wed], min: 1, max: 2}
```

`min` and `max` count the choices: `min` is 0, or 1 with `required: true`, and `max` is the
number of options, at most 50. The value is a list of different texts, kept in the order of
`options`. A handler gets a list and an operation's JSON body an array. A list is never part
of a path, and a record has none (`actions.list_invalid`). `within` holds for every choice,
and a policy under `decide_on` gets the list. No unit and no total. Where it is written out,
as in a confirmation, each choice stands on its own line, as the service gave it.

In the project, give `--field` once for each choice: `--field days=mon --field days=tue`.
Anywhere, a JSON array works: `--json-field 'days=["mon","tue"]'`.

`options_from: list_lists` alone takes the first column as the value and the second as the
label. The read has `does: read`, no required field, no `from_row`, no `options_from` of its
own, one result of type `table`, and starts from nothing or from the same `entity`. At most
1,000 choices, each value at most 200 characters. The value leaves for the service and is kept
with the send, so one from a column with `policy_tags` needs `unmask`, as a picked key does
(`actions.options_from_tagged`).

The form runs the read when it opens, under the read's own roles, limits, pauses and audit, and
uses an answer of the last 10 minutes again until you press Refresh. At the press the value
has to be in your own newest finished answer of the read for the same row, at most 24 hours
old (`actions.choice_not_fetched`: open the form again). Only a run with no field typed counts,
as the form makes it: an answer may repeat what the read was asked with. Whoever may not run the read does not
have the action.

`mb actions options add_member list` runs the read and prints the choices. `mb actions run` in
a project reads them first and refuses another value with the nearest ones. Over the API, run
the read and wait for it to end before the press.

## Deciding by what is typed and by the row

`roles:` says who sees the button. A rule such as "open orders, in your own market, up to
1,000" is a Cerbos policy of the action's own. Three files make one.
`mb access policies new refund` writes the last two, to change into your rule. Run it
after the action says `policy` and `decide_on`, and the rule has a condition for each
value listed there. Without them it lets in every person with the role, so it narrows
nothing yet. `mb check` warns until you write the rule's sentence, and refuses the policy
until then where the action says `roles: everyone`.

```yaml
# actions/refund.yml
label: Refund
entity: orders.order_id
fields:
  - {name: amount, type: number, min: 0, required: true, unit: EUR}
target: {connection: shop, operation: refund}
roles: [support]
decide_on: {fields: [amount], row: [orders.status, orders.country]}
policy: refund
```

```yaml
# access/policies/actions/refund.yaml
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: refund
  rules:
    - actions: [submit]
      effect: EFFECT_ALLOW
      roles: [support]
      condition:
        match:
          all:
            of:
              - expr: R.attr.row.status == "open"
              - expr: R.attr.row.country in P.attr.markets
              - expr: R.attr.fields.amount <= 1000.0
      output:
        when:
          conditionNotMet: '"Support refunds open orders in their own markets, up to 1,000."'
```

```yaml
# access/tests/refund_test.yaml
name: RefundRights
principals:
  support_dk:
    id: support_dk
    roles: [support]
    attr: {principal_kind: person, markets: [DK]}
resources:
  small:
    kind: action
    id: refund
    policyVersion: refund
    attr:
      {name: refund, roles: [support], fields: {amount: 800}, row: {status: open, country: DK}}
  too_large:
    kind: action
    id: refund
    policyVersion: refund
    attr:
      {name: refund, roles: [support], fields: {amount: 1200}, row: {status: open, country: DK}}
tests:
  - name: Support refunds up to 1,000
    input: {principals: [support_dk], resources: [small, too_large], actions: [submit]}
    expected:
      - {principal: support_dk, resource: small, actions: {submit: EFFECT_ALLOW}}
      - {principal: support_dk, resource: too_large, actions: {submit: EFFECT_DENY}}
```

`mb check` compiles the policy and runs the test in the pinned Cerbos.

That suite is optional: it types the roles again, so it does not notice when the action's
own change. **The tests that are required** name a person, a row and values, and are asked of
the api's own decision:

```yaml
# tests/people.yml
anna: {roles: [support, viewer], assigned: {markets: [DK]}}
lea: {roles: [support, support_lead, viewer], assigned: {markets: [DK]}}
```

```yaml
# tests/actions/refund.yml
- name: Support refunds up to 1,000 in its own market
  who: anna
  row: {key: "1001", status: open, country: DK}
  fields: {amount: 1000}
  responses: [{operation: refund, json: {id: r1}}]
  expect: {outcome: done}
- name: One more is refused
  who: anna
  row: {key: "1001", status: open, country: DK}
  fields: {amount: 1001}
  expect: {outcome: refused, by: policy}
```

Test a limit at the limit and just past it. "Testing who may run it" below has every key.

| Key | What it is |
|---|---|
| `policy` | names `access/policies/actions/<policy>.yaml`: `snake_case`, not `default`, not ending in `_test`. Several actions may share one |
| `decide_on.fields` | names of the action's own fields. A number among them has a `unit` |
| `decide_on.totals` | names of the action's own `totals`, each read as `R.attr.totals.<name>`. All of them are listed |
| `decide_on.row` | `<model>.<dimension>` on the model of `entity`, read as `R.attr.row.<dimension>`. Only for an action with a row, so not for a budget, an annotation or a follow-up |

**The policy.** A `resourcePolicy` with `resource: action`, `version` equal to the file's
name, and rules on `submit` alone. `run` is decided by `roles:` as before, and both must
say yes, so a policy only narrows. It may import derived roles and variables from
`access/policies/`. It has no `scope` and is not `disabled`. No other policy may answer
`submit` of an action: not a principal policy or a role policy, and not another policy of
`resource: action`.

A condition names each value whole, `R.attr.row.status`: not `R.attr.row`, not an index, no
dot in front of `R`, and not `request` alone. Text stands in plain quotes, not in a raw or
triple-quoted string.

| A condition may read | What it holds |
|---|---|
| `R.attr.fields.<name>` | what was typed: a `number` as a number, a `bool` as a bool, the rest as text |
| `R.attr.row.<dimension>` | the row's column, read as the person |
| `R.attr.totals.<name>` | a running total with this press in it, as a number |
| `R.attr.does` | `create`, `read`, `update` or `delete`. For a record, what this request does: hiding is `delete`, and setting a budget is `update`, since its period may hold one already |
| `R.attr.name`, `roles`, `target_kind`, `entity`, `connection`, `app` | the action itself |
| `P.id`, `P.roles`, `P.attr.<assigned>` | the person or service account and their assigned values: a list of text, or one number |
| `P.attr.principal_kind` | `person` or `service_account` |
| `P.attr.email` | a person's address, only where their sign-in verified it |
| `P.attr.via`, `P.attr.asked_via` | the door: `browser`, `cli` or `api`. `cli` may be a person or their agent, and counts as the person. A person's connector comes through `assistant`, for an action with `assistants: look` or `ask` (`mb help assistants`). What it asked for keeps `asked_via` as `assistant` when a person approves it, and again before it is sent |

**`roles: everyone` leaves it all to the policy.** Write the word, not a list, where no role
says who may, such as "only the owner of the row":

```yaml
roles: everyone
decide_on: {row: [orders.owner_email]}
policy: own_order        # rules: roles: ["*"], R.attr.row.owner_email == P.attr.email
```

- It means every signed-in person, whatever their role, and never a service account, whatever
  its roles and whatever the policy says. Somebody no assignment gives a role is not signed in.
- They still need the row, and the right to query the action's dataset.
- Without `policy:` it is refused, and so it is in a list with other roles and for an action
  on a record (`actions.everyone_invalid`). In the policy, a rule for them says `roles: ["*"]`:
  `everyone` is no role, so giving somebody a role of that name opens nothing.
- `access/policies/actions.yaml` needs the rule that lets them ask. A new project has it. For
  an older one `mb check` prints the rule to add under `rules:` (`actions.everyone_closed`).
- One of the policy's tests refuses a person (`scenarios.missing`). A refused service
  account proves nothing here, since it is refused without the policy.
- With a total that is `per: everyone`, whoever may sign in can see the shared sum, and hold it up
  for a moment by pressing large amounts that the policy then refuses. Give the summed field a
  `max:`, so one press holds no more than that, or write `per: person`. `mb check` warns about the
  two together (`actions.everyone_total`).

**A missing value refuses.** A field nobody typed, a column that is masked for the person
and a value nobody assigned are all absent, and a rule about one says no. Do not guard one
with `!has(...)`: a masked column and an untyped field look the same to a policy, so
`!has(R.attr.row.status) || R.attr.row.status == "open"` says yes to everyone who may not see
the status.

**A limit may belong to the person.** An assigned value may be one number, so one rule
serves everyone, with 1,000 for support and 5,000 for a lead:

```yaml
              - expr: R.attr.fields.amount <= P.attr.refund_limit
```

Give the field `min: 0`, as `amount` has above. Without it any negative amount passes.

An admin gives it with the person's other values, in the file of
`mb access assignments create --attributes limits.json`, and a service account has it under
`attributes` in `access/service_accounts.yml`:

```json
{"markets": ["DK"], "refund_limit": 1000}
```

**An assigned number is always a ceiling: the most this person may.** Of several assignments
the largest number counts. Write a minimum in the policy itself, such as
`R.attr.fields.margin >= 10.0`: `R.attr.fields.margin >= P.attr.lowest_margin` would ask for
more with each assignment, and `mb check` warns about it where a rule's condition compares the
two plainly (`actions.assigned_minimum`).

Somebody without the number is refused by the rule that needs it. A missing number is neither
no limit nor 0. `mb access people explain ADDRESS` shows the number that holds and the rule that
gives it. An administrator reads what each role may do with every action with `mb access actions`,
and what one person may with `mb access people actions ADDRESS`. A test gives one to its principals:
`attr: {principal_kind: person, refund_limit: 1000}`. A row rule and `within` read lists, and
find nothing in a number.

**A name that is a number in one assignment and a list in another has no value**, so one more
assignment can take a value away. A plain rule then refuses. A guard would lift the limit
instead: `!has(P.attr.refund_limit) || R.attr.fields.amount <= P.attr.refund_limit` holds such a
person to nothing, and so does one on `type(P.attr.refund_limit)`. Never guard an assigned value.

**How much in all.** A limit at once does not stop fifty refunds of 1,000. `totals` counts what
was done over a time, and the policy compares it:

```yaml
totals:
  refunded: {sum: amount, per: person, within: 1d}
decide_on: {fields: [amount], row: [orders.status, orders.country], totals: [refunded]}
```

```yaml
              - expr: R.attr.totals.refunded <= 5000.0
```

| Key | What it is |
|---|---|
| `sum` | a number field of the action with `required: true`, `min: 0` or more and a `unit`, so no press takes from the total |
| `count: true` | how many, in place of `sum` |
| `per` | `person`: each has a total of their own, and so has a service account. `everyone`: one total for all |
| `within` | how far back it reaches from now, `1h` to `744h` or `1d` to `31d`. `1d` is the last 24 hours, not today |

**A total of 1,000 a day is 1,000 in each currency.** A sum counts each unit on its own, and an
amount in one is never added to another. With `unit: {column: currency_code}`, a person may refund
1,000 EUR and 1,000 DKK in the same day, and `R.attr.totals.refunded` is the sum in the unit of
the row at hand. A `count` has no unit: it is how many, whatever they were in.

The total has this press in it, so `<= 5000.0` is the limit itself. Postgres counts over the
browser, `mb`, assistants and the API together, and two presses at the same moment cannot both
take the last of it. What waits, what is being sent, what was done and what reads as `unknown`
counts. What was refused or surely failed does not, and neither does a dry run. While a press is
being decided it counts too, so another at that moment may be refused because of one that is then
refused itself: try again. With `per: everyone` anybody who may run the action can cause that, and
can work out the shared sum: `mb actions show` with a row says how much is left of a plain limit,
and a dry run is decided with the total in it, so trying amounts finds it too.

An action with `does: read` whose read failed, because the answer was lost, too large or not the
declared result, does not count toward a `count` total, though the service may have been asked.

Budgets sent together count as a whole before any is written, and each is asked about with that
total. A limit on `value` alone lets 400 budgets through at the limit each, so `mb check` warns
(`actions.batch_unlimited`). A record counts at each write: setting a budget twice counts twice,
and hiding one adds 0 to a sum and gives nothing back.

Just before a send leaves, the total is read again in the unit it was pressed in, without what was
pressed after it, against the limit of that moment. A send queued before its action had the total
ends as `access_changed`. A total is known by the action's name, its own and its unit. Rename the
action or the total, turn a count into a sum or back, or give the field another unit, and it starts
from nothing: somebody who used up their day has a whole one again. `mb check` warns when a branch
changes one of these (`actions.total_restarts`). A send that waits ends too when its
action counts something else in the total by then, such as `sum: amount` in place of `count: true`.

In a test the resource has `totals: {refunded: 4800}` beside `fields` and `row`.

**A number says its unit.** A `number` under `decide_on.fields` has `unit:`, so a limit is
never a bare number:

| `unit:` | What it says |
|---|---|
| `count`, `quantity`, `rate`, `ratio`, `duration` | the words of a metric's `unit:` tag. `money` is refused, since it does not say which |
| `EUR` | one currency, as an ISO 4217 code |
| `{column: currency_code}` | each row says it, in a column that also stands under `decide_on.row` |

With a unit from the row, **a limit of 1,000 means 1,000 of each**: 1,000 EUR on one order and
1,000 DKK on another. A running total counts the same way: 1,000 a day is 1,000 in each
currency. Where that is not what you mean, write one limit for each unit, of the total too:

```yaml
              - any:
                  of:
                    - expr: R.attr.row.currency_code == "EUR" && R.attr.fields.amount <= 1000.0
                    - expr: R.attr.row.currency_code == "DKK" && R.attr.fields.amount <= 7500.0
```

The unit is read from the row, never from what is typed. The policy meets it trimmed and in
capitals, so compare it with `"DKK"`: `!= "dkk"` would always hold, and `mb check` refuses it
(`actions.unit_unknown`). A row that says none refuses the press. A send that waits ends when its row, or the
action as it is deployed by then, says another unit. `mb check` warns when one of the action's roles may write the column
through a record (`actions.unit_editable`): it finds a field of the same name in a record type
on the same model.

**A refusal can say why.** `output` is a fixed sentence, written as a CEL string: a quoted
string inside quotes. The person gets it with `actions.refused` (403). A sentence built
from values is refused by `mb check`, since it could tell what the person may not see.

**Asked again before it is sent.** A send with `policy`, or with a field with `within`,
`options_from` or `type: row`, waits until the api has asked again with the person's roles, their assigned values and the
row as they are by then. If it is no longer allowed, the send fails as `access_changed`.

**Every send is held to its press,** with `policy` or without, just before it leaves and before
each run of a handler that waits. It fails as `access_changed` when the person was suspended,
lost a role, or has other assigned values, a raised limit too. The same goes when they signed out
everywhere, set a new password, or had that sign-in of `mb` revoked, and for a service account
when the key it asked with was revoked. Nothing is sent, and the person can press again.

When nobody can say, because the warehouse or Cerbos does not answer, it is asked again
until the send is ten minutes old (`grant_expired`). A send that has not run yet ends so, with
`policy` or without, when it is still waiting ten minutes after the press. One whose handler
waits (`action.again`) is asked again before every run, until its `total_seconds` are over
(`wait_over`).
While the app or a connection of the action is paused, a press is refused (`actions.paused`)
and a send that waited ends as `paused`, with nothing sent: `mb help connections` and
`mb help apps`.
An action without `policy` is decided as before.

**Budgets sent together** are each asked about. `replace: true` (`mb budgets set --replace`)
is refused for an action with `policy`, since it hides budgets at another grain that the
policy is never asked about. Hide those one at a time first.

`mb check` holds the three files together:

| Code | When |
|---|---|
| `actions.policy_missing` | `policy` names no file |
| `actions.policy_invalid` | the file is not this shape, reads a value in a way that hides which one, or builds its `output`; or another policy could answer `submit` of an action |
| `scenarios.missing` | no test in `tests/actions/` ends `done`, or none is refused by the policy. With `roles: everyone` the refused one is a person |
| `actions.everyone_invalid` | `roles: everyone` without a policy, on a record, or in a list. A list in an action without a policy is a warning |
| `actions.everyone_closed` | `access/policies/actions.yaml` has no rule for `roles: everyone`. The suggestion is the rule |
| `actions.everyone_total` | a warning: `roles: everyone` with a total that is `per: everyone` |
| `actions.decide_on_missing` | the policy reads a value that `decide_on` does not list |
| `actions.decide_on_unused` | `decide_on` lists a value that the policy never reads |
| `actions.total_invalid` | a total sums a field that is not a required number with `min: 0` or more, or `decide_on.totals` names one that is not declared |
| `actions.total_restarts` | a warning: against the branch it merges into, a total has another name, action or unit, so it finds none of the earlier presses |
| `actions.batch_unlimited` | a warning: a policy limits a number of each budget, and no total sums it |
| `actions.assigned_minimum` | a warning: the policy asks for at least an assigned number, which is always the most |
| `actions.unit_missing` | a number the policy decides on, or a total sums, has no `unit` |
| `actions.unit_unknown` | `unit` is no word or currency we know, or names a column that is not under `decide_on.row`; or the policy compares that column with text that is not trimmed and in capitals |
| `actions.unit_editable` | a warning: a role of the action may also write the column that says the unit |
| `actions.policy_placeholder` | a warning: a rule still has the sentence `mb access policies new` wrote. Refused where an action with `roles: everyone` names the policy |
| `actions.assistant_door` | a warning: a rule tells an assistant apart, and no action with this policy has `assistants: look` or `ask`. No assistant comes through this door, so the rule holds nothing back |

A policy changes in git with a reviewer. Propose the rule with its tests; a person merges it.

### Testing who may run it

A test in `tests/actions/<action>.yml` with `who:` is asked of the api's own decision, in the
core's api image, with the project's policies in the pinned Cerbos. No stack, database or
secret is needed. Any action may have such tests, and one with a policy must.

| Key | What it is |
|---|---|
| `who` | a person in `tests/people.yml`: `roles`, and where they have them `assigned`, `email` and `kind: service_account`. They need a role that may query the action's dataset too, such as `viewer` |
| `via` | the door: `browser`, `mb` or `app`. Left out, `browser`. The other two are a person's assistant, so `access/policies/assistant.yaml` is asked too |
| `row` | `key`, the row's key, and its columns as this person sees them, each written in its column's type (below) |
| `fields` | what they type |
| `missing` | each column or field the policy reads that has no value here, such as `[status]` for one that is masked |
| `so_far` | what each total holds before this press: `{refunded: 4500}` |
| `metric` | the metric's name, without its dataset, for a budget or an annotation |
| `expect.outcome` | `done`, `refused`, `failed` or `unknown`. The last is a call that writes and got no answer: `responses: [{operation: refund, no_answer: true}]` |
| `expect.by` | what refuses it: `role`, `field`, `within`, `missing_value` or `policy`. A press that is refused by something else fails the test, since it proves something else. So does one the ceiling on assistants refuses (`access/policies/assistant.yaml`): it answers by `assistant`, which no test expects |
| `expect.rule` | the name of the policy's rule, where it has a `name` and an `output` |

`requests` may stand beside `outcome` and is compared only then. An action with one operation
names `operation` and `path` there: the core writes its body. A test without `who` proves only
the request.

A column of the row arrives as the api hands it to the policy, so `mb check` refuses a value
of another type, and any value for a column whose model gives it none of these types
(`actions.test_invalid`):

| The column is | Write | It arrives as |
|---|---|---|
| `number` | `paid_total: 500`, without quotes | that number. A whole number above 9007199254740991 is left out: list it under `missing` |
| `truefalse` | `is_paid: true` | true or false |
| `text` | `status: "open"` | that text |
| `date` | `ordered_on: "2026-01-31"` | its day. A longer text is cut to its first ten characters |
| `datetime`, a timestamp | `created_at: "2026-01-31T13:45:00Z"` | that text, unchanged. Write it as the warehouse answers it: with `Z` for a column with a time zone, without for one that has none |

A test gives what the route asks for before it decides: `row.key`, not empty, where the
action starts from a row and none where it starts from nothing, and `metric` for a budget or
an annotation, which have no row. An action that starts from a row or sends to a connection
takes no `metric`. `.nan` and `.inf` are refused. A person's value that a `within` reads is a
list, such as `markets: [DK]`.

A value under `fields` fits the field's type: a number without quotes, `true` or `false`, a
date as `"2026-01-31"`, and text for `text` and `choice`. A budget's amount is the exception:
it is exact decimal text, such as `value: "120000.25"`, as the api takes it.

For an action on a connection `by: field` is a field that is missing, not declared or a text
under its `min`. Postgres refuses a number outside `min` and `max` and an option that is not
listed, after the decision, so no test here shows those. Remove such a test; do not change the
policy for it.

A test counts as the policy's refused side only with `by: policy`, no `missing`, and a person
who has every assigned value and address the policy reads. A value that is not there refuses
whatever the rule says, and so does a list that the policy compares with `<`, `>`, `<=` or
`>=`. A service account has no address.

**What you need not write.** From the first test that ends `done` for each set of roles,
`mb check` makes more, and
each must be refused: somebody with none of the action's roles, an administrator without them, a
value outside what the person was given and a person who was given none, each column the policy
reads masked, and 0 and -1 in a number that has no `min`. For a handler it also takes away the
answer of each call that writes, which must read as `unknown`, and gives each call an error and
nonsense, both with a made-up secret in the text. After an error the handler ends itself, so ask
`.ok` before `.json`.

One press sends once, totals count every door, and rights are asked again before a send leaves:
the core proves these for every project, so there is no test to write for them.

| Code | When |
|---|---|
| `scenarios.failed` | a test did not end as it says. A warning where an administrator may run what their roles do not say |
| `scenarios.wrong_reason` | it was refused, but by another rule than the test says |
| `scenarios.missing` | a policy without a test on each side, or a handler without one that ends `done` |
| `scenarios.unknown_name` | a person, role, assigned value, field or column that no project file names. The suggestion is the nearest |
| `scenarios.value_missing` | the policy reads a value that the test neither gives nor lists under `missing` |
| `actions.test_not_run` | not proven: Docker or an image is not here, or no test of an action with a policy became a question. A warning, and a refusal under `mb check --all` |

A change to the tests, the people, a policy, `semantic/`, `records/` or the core's version runs
the tests it can turn, since the cases are made from all of them.

A refusal by the policy may say "This person has no value for refund_limit". That is a fact
beside the refusal, and not always its cause.

`mb check` never pulls an image. It prints the `docker pull` command for one that is not here. A
released `mb` names the core's images by digest. In a checkout of the core it uses your own
build and says so.

### Ask whether someone may

```bash
mb actions can refund --role support --attr markets=DK \
  --field amount=800 --row status=open --row country=DK --json
```

It asks the pinned Cerbos the two questions the api asks, `run` and then `submit`, from the
project's files. It needs Docker and no stack, and sends nothing. It exits 0 for yes and 1
for no.

| Option | What it gives |
|---|---|
| `--role support` | a role they hold; repeat for each |
| `--attr markets=DK,SE` | an assigned value, as a list of text |
| `--number refund_limit=1000` | an assigned value that is a number, at most 9007199254740991 |
| `--field amount=800` | what they type, read in the field's own type |
| `--row status=open` | a column under `decide_on.row`, as the person sees it |
| `--total refunded=4200` | what counts in a total before this press; its own amount is added, as the api does |
| `--email`, `--id`, `--via`, `--service-account` | who asks and through which door: `browser` when left out, `api` for a service account, which never comes through a browser |
| `--does update` | what the request does, for an action on a record |

| In the answer | What it says |
|---|---|
| `allowed` | `true`, `false`, or `null` where a value is missing |
| `decided_by` | `permission` for an action on an app, `roles` (for `roles: everyone`, that they are no person, or that `access/policies/actions.yaml` lacks the rule for it), `within` or `policy`, or `fields` where only a required field was left out |
| `policy`, `rules`, `says` | the policy, each rule that spoke, and the sentence the person gets. A rule is named when it has a `name` and an `output` |
| `missing` | the options that would give what the policy reads and you left out, and each required field (`actions.value_missing`) |
| `questions` | what Cerbos was asked, word for word |
| `not_asked` | what the api checks besides: whether they may query the dataset and see the row, the limits of each field, what counts in a total by now, and what `access/policies/assistant.yaml` lets an assistant do |

A value the policy reads and you left out gives no answer, even where Cerbos said yes without
it: a rule with a `has()` guard says yes only because it did not hear the value. Say that there
is none with nothing after the `=`, as in `--field note=`, `--row country=`, `--attr markets=`
or `--number refund_limit=`. Cerbos is then asked without it, as the api asks where there is
none. A required field must have a value. `--attr markets=[]` is different: the person holds
the list, and it is empty.

A name that no file has is refused with the nearest one, and is never a no.

It never says how much: it tests the policy with the values you give. For the limit, ask the
running stack.

### See your own limit

```bash
mb actions show refund --entity-key 1001 --json
```

It asks `GET /api/v1/actions/refund?entity_key=1001` with your own sign-in and prints one line,
such as "Amount at most 1,000 EUR; 800 of 5,000 EUR left in 1 day.". It runs nothing and holds
nothing of a total, and the read of the row and the question are audited.

| In the answer (`data`) | What it says |
|---|---|
| `allowed` | `false` where no value could pass: you cannot do this, or not on this row, or nothing is left of a total |
| `deletes` | `true` where it deletes, and absent otherwise: a press is refused without the `confirm` that `mb actions run --dry-run` gives |
| `limits` | conditions that must all hold, each `{subject, op, value, unit}`. `subject` is `fields.<name>`, `row.<column>` or `totals.<name>`, a running total with the press in it |
| `more_rules` | others apply that cannot be said exactly, so a press may still be refused |
| `fields` | each number with a most, with its `unit`: `per_press` (of a list, its largest value that what is left still takes), `left` and which of the two is `tighter`. `left` is `{total, op, value, within, per}`: what the running total over it still takes now, the least where several do; `per` is `person` for your own total and `everyone` for one that all share |
| `presses_left` | how many more times you may run it: `0` where `allowed` is `false`, and `null` where no total has `count: true` or one that does cannot be said |
| `presses_per` | whose total leaves that few presses, `person` or `everyone`; absent where `presses_left` is not from a total |
| `text` | the same in one line for a person: the action by its label, a field or a column by its name in words, a total by its amount and span. Read names and figures from the rows above |

- **It is read from the policy, with nothing written a second time.** A number is given only
  where Cerbos's own answer can be read exactly: a plain comparison with one value, or the
  loosest of several upper bounds joined by `||`. A field that also stands in a `!`, a function or
  a choice with a column gets no number. Write a limit as `R.attr.fields.amount <= 1000.0` or
  against an assigned number, and it can be shown.
- **A total is shown too**, where the policy compares it plainly: `R.attr.totals.refunded <= 5000.0`.
  What is left is read now, in the unit of the row, for you or, with `per: everyone`, for all
  together. What is left for all is shown only with `--entity-key`, where the action starts from a
  row; without it you see the limit alone. It is not held for you: somebody else may take it before you press. A total in a choice
  with a column or in a function gives no number, and neither does the field it sums.
- **Nothing left is `allowed: false`:** no press left of a `count`, or less left of a `sum` than the
  field's `min`. A field that may be 0 still passes at 0.
- **It is a help.** The press asks the policy again with the real values.
- **It is for you and your door.** A policy that reads `P.attr.asked_via` may give another limit in
  the browser than here.
- **With a row** (`--entity-key`) its columns are part of the question: 1,000 on a Danish order,
  200 on another. Without one, a rule that depends on the row gives no number, and a unit that the
  row says leaves the number out. A column that is empty or masked for you gives none either.
- **A field with `within`** always gives `more_rules: true`, and `allowed: false` where you were given
  no such value.
- **An action on a record** creates, changes or hides, as each press says. A policy that reads
  `R.attr.does` gives no number here.
- An action on a metric, such as a budget, takes `--metric`.

A whole example, a refund with a limit, is at
https://github.com/enum-studio/metrics-book/tree/main/examples/ecommerce/demo/refund_order:
copy each file to the same path in your project and add its secret to `secrets.yml`.

## Running it

`mb actions run add_product --field title="Red mug" --json`. Leave out `--entity-key` for one
that starts from nothing.

**You approve it in your browser.** An action that changes something prints a link and waits. The
page behind it shows what would change now, and you approve or decline it there, for a day. Nobody
answers it from the command line, so an agent passes the link on. The link goes to stderr, and the
answer to stdout: `request.state` is `approved` and `sent` says how far it came. Declined, run out
or ended with its sign-in is refused (`actions.not_approved`), and nothing was changed.
`--no-wait` prints the link and how it stands now, and the same command with `--press-id` comes back
to it. `mb budgets set` asks in the same way. A service account, and a development stack of
`mb dev up`, change at once.

**One press sends once.** A run is one press, named by a UUID, `press_id`, and the database
holds one send per press. `mb actions run` makes the id and prints it; over the API
the caller sends a new one. The same press with the same values answers with the first send
and `repeated: true`. The same press with other values is refused (`actions.press_reused`), also
while the first is still held in a total and nothing was sent: wait for it, or use a new press.
So after a lost reply, run it again with `--press-id`, never as a new press.

An action on a record has no press. Where the api cannot tell whether the write was saved, it
answers `actions.outcome_unknown`: look at the row before you send it again.

`mb actions status <send_id> --wait` says where it is: `pending`, `sending`, `waiting` (its
handler looks again at `wakes_at`, by itself), `done`, `failed` with a `reason` and what to do
(`advice`), or `unknown`. Unknown means it may have gone through: check the service before doing
it again.

`effect` says what the send did at the service, whatever its status:

| `effect` | What it means |
|---|---|
| `none` | nothing was changed: no write was made, or the service refused every one |
| `part` | at least one write was done, and another was not or the run broke off. Repeating it does that part twice. A refusal the handler named (`expect`) does not make a finished run `part` |
| `all` | everything it asked for was done, or the handler named every refusal it met and said done |
| `unknown` | nobody can tell. Check the service first. Where the status is `unknown`, this is `unknown` or `part`, never `none` |
| `null` | it has not ended, or it is a handler's done run from before the effect was kept |

A write is every call but a `GET`, or a `POST` with `reads: true`. A `GET` that changes
something says `reads: false` in the connection and is a write like any other: left out, what
it did is not counted. So say `reads: true` only of a `POST` that changes nothing. A refusal is a 4xx other
than 408. For an action without a handler it is also a 2xx with a refusal where the connection
says one stands (`refused_at` in `mb help connections`). A handler writes its own requests, so
there such an answer proves nothing: another change in the same request may have been made. Nor
does a 2xx of a `POST` with `reads: true`, for the same reason: a handler that fails after one
reads `unknown` and keeps its amount, so look things up with a `GET` where the service has one.
The effect is kept with the send, so it reads the same after 24 hours, when the calls are
forgotten. A send whose calls were gone before that, as from an earlier version, and that was
refused, partly done or did not reach the service reads `unknown`. The
person who asked also sees each call of a handler in `run`, with `write`, `started`,
`expected`, `refused` and `unclear`. An action with `steps` gives those the run came to, each with
`state` (`finished`, `running` or `stopped`) and how many times it `finished`, and `last_finished`
where the run did not do all of it. `advice` is there whenever the effect is `part` or
`unknown`, also for a done run.

**What was sent.** `mb actions sent` lists your own sends, newest first, and the page Sent shows
the same. They are never deleted. An administrator also sees everyone's, with who sent each:
`mb actions sent --everyone`. The row a send was about is named only while you may run the action
on it and see its key. Then `on.label` holds its key, and `on.name` what it is called, where
something names these rows. Otherwise the list says "A row you can no longer see", or, where the action
is another one now, "The action has changed since, so its row is not named", which the page puts
as "No longer known". With `--json`, `on.unnamed` says why as `hidden`, `changed` or `unread`. No
field holds the key. The name shown on the page Sent is today's, looked up for whoever reads it;
the key is what was sent, and the audit keeps the key alone. What was typed is in no list, and a handler's own sentence is there for 24
hours, for whoever asked. The page is in the navigation of whoever may run an action that sends,
or has sent something before. An administrator who may read everyone's has it as soon as the
project has an action that sends, and with no sends of their own it opens on everyone's. Each read
of the list takes one of the 60 queries a minute a caller has, and over that the answer is
`rate_limited` with when to try again.

**The service's answers decide, not the handler's word.** Where a handler said done and the send
failed, or its effect is `part` or `unknown`, there is no `result`. What the handler gave back is
then in `run.result`, beside the calls and only for the person who asked, so a page never shows
"Refunded" over a refund that was refused.

**The result** is given with the status to the person who asked, for 24 hours, and to
nobody else. It is not given to someone who no longer holds a value it was asked with. A
column with a policy tag is masked or left out as it would be in a read.

## What it may call

`uses: [list_categories]` lists the operations the action may call, the one in `target`
included. Left out, it is that one. The sender asks this list right before each call.

A `read` may use only operations that read: a `GET`, or a `POST` with `reads: true` in
the connection, as a GraphQL query needs. A `GET` with `reads: false` is not one. `mb check`
refuses another (`actions.read_writes`), and the sender does too.

An action that creates, updates or deletes must use at least one operation that writes, or
`mb check` refuses it (`actions.write_reads`): the one in `target`, or with a handler any
under `uses`. Where the service does change something by `GET`, say `reads: false` on that
operation in the connection, and take `reads: true` off a `POST` that changes something. A
lost answer then reads as `unknown`, and nothing is given back without proof.

## An operation of your own app

`target: {app: purchasing, operation: approve_order}` sends one signed request to the backend
of an app in `apps/` (`mb help apps`, "A write that matters").

- It has no `roles:`: who holds the operation's permission in the app's file runs it, and only
  a person.
- It starts from the object's key, which the app knows and the warehouse may not. Give it with
  `--entity-key`. The action's file takes no `entity`, `decide_on.row`, `uses`, `limits`,
  `result` or `handler`.
- `fields`, `confirm`, `done`, `totals`, and `decide_on.fields` with a `policy:` work as for
  any action. The policy hears the app's name as `R.attr.app`.
- The app's file lists the action when it has an `actions:` list (`actions.app_unlisted`).
- **A page's table offers it from a row** when the operation has an `entity` in the app's
  file and the table's `rows` are that entity. List it under `actions:` of the table. The
  button opens the same panel as any action, which says "Goes to Purchasing" and always asks
  once more before it sends. The row gives the key; the person types the fields, unless the
  table's `fill` says which of its columns they start from.
- `fill:` on the table starts a field from a column of the pressed row, such as
  `fill: {approve_order: {comment: owner}}`: by action, then field, a column as `columns`
  names it. Nothing is matched by name. The person sees each value and may change it, and
  the api takes what is posted, as for a typed field. Where the person changes a filled
  value, the panel says so under the field, such as `100 to 120`. A column masked for the person or empty
  on the row leaves the field empty, as does a value a `choice` field does not list or a
  `date` field's value that is not a plain date, and a `number` field's value that would be
  rounded on the way. A number fills as the row holds it, so a percentage fills as its ratio:
  a cell that shows 12.3% fills 0.123. A column with a policy tag, dimension or metric, fills
  only where the operation's `unmask` names every one of its tags and the person sees them in
  the clear; a tag added by a later run counts too, and the field then opens empty. A filled
  value is kept with the send and in backups for good, also a tagged one. The values are taken when the panel opens. `mb check`
  and `mb build` refuse an action not in `actions` or that no row can offer, such as an
  operation with no `entity`, a field the action does not declare, a
  `bool`, a `number` fed by something not numeric, and a column that is live, a change, a
  record, limited by `where`, the row's key, named twice, given several values for one row
  by `segments`, or tagged beyond the operation's `unmask` (`pages.app_action`).
- With an `entity`, each press is held to the rows the person may see, from the app's own page
  and `mb actions run` too, and they need the right to query the entity's datasets. A key
  column with a policy tag leaves only where the operation's `unmask` names the tag and the
  person sees it in the clear. Otherwise the row says so in place of the button, and a press
  is refused (`actions.key_held`).
- A press from a row carries the app's version from the person's menu. When the app, or what
  they may do in it, has changed since, nothing is sent and they are told to reload
  (`actions.app_changed`). `mb actions run` sends no version.
- `mb check` and `mb build` refuse it anywhere else (`pages.app_action`): on a table with
  other rows, with a list of rows or with `draw`, in a `custom` block and in an HTML app. An
  operation without `entity` is for the app's own page alone.
- `mb actions can` asks `hold` on the permission in place of `run`, then the permission's
  own `policy:` where it has one, and says `decided_by: permission`.
- A test in `tests/actions/` gives `row: {key: PO-1042}` and no columns. Where the operation
  has an `entity`, the person of the test also needs a role that may query its datasets.

## Several calls: a handler

Where one call is not enough, the target names a handler in place of an operation. It is a
short Python file, `handlers/<name>.py`, that chooses the calls, their order and their
bodies. It then says `does` and `uses`, since no operation can tell.

```yaml
# actions/add_product.yml
label: Add product
does: create
unscoped: Every buyer adds products to the one shop.
fields:
  - {name: title, type: text, max: 200, required: true}
target: {connection: shop, handler: add_product}
uses: [find_product, create_product]
result:
  - {name: product, type: url}
roles: [buyer]
```

```python
# handlers/add_product.py
def run(action, call):
    title = action.fields["title"]
    found = call("shop.find_product", query={"title": title})
    if not found.ok:
        return action.fail("The shop did not say whether it has the product.")
    if found.json["products"]:
        return action.fail("The shop has a product with that title.")
    made = call("shop.create_product", json={"title": title})
    if not made.ok:
        return action.fail("The shop did not take the product.")
    return action.done(product=made.json["url"])
```

| The handler has | What it is |
|---|---|
| `action.fields` | what the person typed |
| `action.entity_key` | the row's key, `None` for an action that starts from no row |
| `action.row["products.product_name"]` | a column of the row under `from_row`, read by the api at the press ("What our data says of the row" below) |
| `action.person` | `id`, `email` and `roles` of who asked; `email` may be `None` |
| `action.id` | this send's own id, for a service that takes an idempotency key |
| `action.chain_id` | the id of the whole job, the same in every run of it, also after a Continue. Give this one to a service that takes a key |
| `action.state` | what the last run kept with `action.again` or `resume=True`; `{}` in the first run ("Look again later" and "Let the person continue" below) |
| `call(operation, path=, query=, json= or form=, expect=)` | one operation under `uses`. `path` fills every `{name}` of its path. `expect` lists the refusals you reckon with |
| `.status`, `.ok`, `.json`, `.text` | the answer. A 4xx or 5xx is an answer too, so ask `.ok`. It is false for a 200 that holds a refusal, or cannot be read for one, where the connection has `refused_at` |
| `action.step("Add the pictures")` | what the run is on now, by a name under `steps` ("Say what it is on" below) |
| `return action.done(name=value)` | the end, with the values `result` declares |
| `return action.fail("...")` | the end, with a sentence for the person |
| `return action.fail("...", resume=True, state={...})` | the same, and the person may continue from here |
| `return action.again(after=30, state={...})` | the end of this run alone: the handler is run again in so many seconds |

**Several services:** `target: {connections: [shop, books], handler: add_product}`, at most
four. Each operation is then written as `connection.operation`.

**A refusal you expect.** "Create it, and update it where it is there already" is refused once
on purpose. Name that status at the call, or the finished run reads as partly done:

```py
made = call("shop.create_tag", json={"name": "sale"}, expect=[409])
if made.status == 409:
    made = call("shop.update_tag", path={"name": "sale"}, json={"shown": True})
```

`expect` takes 4xx statuses, never 408, which does not say that nothing was done. Any other
value ends the run before the call is made (`call_expect` in `mb actions test`). It counts for
that call alone. After `action.done`, a refusal you did not name makes the run:

| What the writes met | How it ends |
|---|---|
| every refusal was named | done, `all`. What it held of a running total counts, also where no write was taken |
| one was taken, and one refused that was not named | done, `part` |
| none was taken, one refusal was not named, and each was a 4xx other than 408 | failed (`destination_refused`), `none`, and what it held is given back. `cause` in `run` is `refusal_unnamed` |
| none was taken, and one was a 408, a 5xx or a refusal inside a 200 | done, `unknown`, and what it held counts |

**Say what it is on.** A run of several calls takes a while, so list its `steps` and name each
as it begins:

```yaml
# actions/add_product.yml
steps: [Create the product, Add the pictures, Publish]
```

```py
action.step("Create the product")
made = call("shop.create_product", json={"title": title})
for picture in pictures:
    action.step("Add the pictures")
    call("shop.add_picture", path={"id": made.json["id"]}, json={"url": picture})
```

The panel and the page Sent then say what is finished and what is running, and of a run that
failed, was partly done or is unknown the last step that finished. `mb actions status` and
`mb actions sent` give the same as `steps` and `last_finished`. A step is finished when the
next one is named, or when the run ends with `action.done`. One named in a loop shows once, with
how often it finished. A step the run has not come to is not shown.

- 1 to 20 steps of 1 to 60 characters, each on one line, and only with a handler. The person
  reads the words as they stand here, also in Sent long after: a send keeps those it was queued
  with. A send that waits over a deployment that changes them is not sent (`connection_changed`).
- A name the file does not list ends the run, as any mistake of the handler does. `mb check`
  finds one that is written out (`actions.handler_step_undeclared`), not one the handler puts
  together.
- At most 1,000 times in a run, a loop included. After that the run ends (`step_limit`).
- What was done at the service is for `effect` alone. The steps say where the handler was. So
  name the next one only when you have looked at the answer of the last.

**Look again later.** A service that makes a label or a picture says "started", and is done a
minute later. Do not wait inside the run: end it, and be run again. The action's file allows it:

```yaml
# actions/shipping_label.yml
steps: [Ask for the label, Wait for the label]
waits: {pause_seconds: 10, wakes: 20, total_seconds: 900}
```

```python
# handlers/shipping_label.py
def run(action, call):
    if not action.state:
        action.step("Ask for the label")
        made = call("create_label", json={"order": action.entity_key})
        if not made.ok:
            return action.fail("The carrier did not take the order.")
        action.step("Wait for the label")
        return action.again(after=10, state={"job": made.json["id"]})

    action.step("Wait for the label")
    job = call("job", path={"id": action.state["job"]})
    if job.ok and job.json["status"] == "ready":
        return action.done(tracking=job.json["tracking"])
    return action.again(after=30, state=action.state)
```

Name the step it waits in before you call `again`, and name it first in the next run: a step
named last before `again` and first in the next run goes on, and counts once.

| `waits` | What it is | Bounds |
|---|---|---|
| `pause_seconds` | the shortest wait `after` may ask for | 5 to 3599, below `total_seconds` |
| `wakes` | how often the handler is run again, at most | 1 to 60 |
| `total_seconds` | from the start of the first run: no run begins later. Left out, 600. `after` is below it | 6 to 3600 |

- **Nothing is held while it waits**, neither a process nor its place among the sends. It also
  survives a restart. When its time comes it queues like any other send, so it is woken at
  `after` or later, never earlier. If the stack was down it is woken late, and where
  `total_seconds` is over by then it ends (`wait_over`).
- **`state` is small**: a dict of JSON values, not empty, at most 8 KiB. Keep an id, and read the
  rest again. The next run gets it once. It is gone when the send ends, and is in no backup, no
  audit, no log and no answer of the API.
- **Each run asks everything again** before it begins, as if it were pressed now: that the person
  may still sign in and do it, their values, the action's policy with today's row, the columns
  under `from_row`, and that nothing it calls is paused. `action.row` keeps the values the person
  confirmed.
- **One set of limits.** `calls` and `timeout_seconds` under `limits` count over all runs
  together, and so do the steps. The time it waits is in `total_seconds` alone. An amount in a
  running total stays held until the send ends.
- **Never the same run twice.** A run that breaks off after it was woken ends as `unknown`, and is
  not begun again from what it kept. After a call that writes and got no answer the run has
  ended, so `action.again` cannot carry on from there.
- `mb check` refuses `action.again` where the file has no `waits`, and an `after` written out
  that it does not allow (`actions.handler_wait_undeclared`).

A send that waits can end without another run, and the person reads why:

| `reason` | What they read |
|---|---|
| `connection_changed` | "The action changed while it waited.": a deployment changed its file, its handler or its connection |
| `paused` | "Shop was paused." |
| `access_changed` | "It is no longer allowed: the access, the sign-in or the row changed.": the person's roles or assigned values are other ones, they ended the sign-in they asked with, or the action's policy says no to the row as it is now |
| `wait_over` | "It was not ready in the time the action gives it." |

Over it stands "Only part of it was done" where an earlier run wrote something, and "Nothing was
done" only where that is sure. In the first case what it held of a running total stays held.

While it waits, `status` is `waiting` and `wakes_at` says when it looks again. The panel and Sent
say "Running", the step, and "Looks again at 14:20". The person can close the panel. There is no
button that stops it: `mb access pause` on the app or a connection it uses ends it at its next
look, and everything else that goes there with it.

**Let the person continue.** A run of several calls may stop halfway: the product is made, and
the shop refuses the pictures. Starting over would make the product twice. So keep what the next
run needs, and the person gets the button Continue:

```python
# handlers/launch_product.py
def run(action, call):
    product = action.state.get("product")
    if product is None:
        action.step("Create the product")
        made = call(
            "create_product",
            json={"title": action.fields["title"], "ref": action.chain_id},
        )
        if not made.ok:
            return action.fail("The shop did not take the product.")
        product = made.json["id"]
    action.step("Add the pictures")
    added = call("add_pictures", path={"id": product}, json={})
    if not added.ok:
        return action.fail(
            "The shop refused the pictures.", resume=True, state={"product": product}
        )
    action.step("Publish")
    if not call("publish", path={"id": product}, json={}).ok:
        return action.fail(
            "The shop did not publish it.", resume=True, state={"product": product}
        )
    return action.done()
```

The person sees which steps are finished and presses Continue, in the panel, on Sent, or in our
panel over an app's page. They see what goes again, confirm, and the handler runs with `action.state`.

- **It is a new send**, with an `action.id` and an audit row of its own. It is asked about like
  any press: roles, the action's policy, the row and the limits as they are now. `action.chain_id`
  stays that of the first send.
- **The same action, row and values.** Nobody can change what was typed. The columns under
  `from_row` are read again: the person sees which changed since, and confirms them.
- **For whoever sent it, once, for 24 hours**, and only while they have every role and value they
  had then. After that, or once a deployment changed what the action may do, its handler or its
  connection, what was kept is gone. Where only `steps` changed it is refused all the same.
- **Not where nothing was done.** When no call that writes went through, starting again is the
  same and simpler. So nothing is kept, and the person gets "Change and try again".
- **Only where every call can be told.** After a lost answer, a 408 or a 5xx, also of a read,
  nobody knows what was done, so nothing is kept and there is no Continue. `mb actions test` says
  why as `not_continued`. A 4xx is fine.
- **`state` is as for `action.again`**: a dict of JSON values, not empty, at most 8 KiB. The next
  run gets it once. It is in no backup, no audit, no log and no answer of the API. No text in it
  may hold the character NUL, which goes for `action.again` too.
- **Calls, steps and time count from zero**, since the run was allowed anew. The steps and the
  calls of the runs before stand with its own. At most 5 times in a row; after that it is a plain
  failure. The record of all their calls has 512 KiB, and nothing is kept once the calls that one
  more run may make could pass it. With long operation names, `calls: 500` can stop it after two continues.
- **Once it is pressed, what was kept belongs to the new send.** Where that one never runs,
  because the sender was down for ten minutes or access went, the chain ends, and the person
  reads that it cannot be continued any more.
- **A running total counts it once.** The amount counts with the last send of the chain, from the
  time of that one.
- `mb check` refuses `resume=True` with no state, in an action with `does: read`, and in a
  handler that never reads `action.state` (`actions.handler_resume_invalid`).

`mb actions status` and `mb actions sent` say with `continue_until` that a send can be continued,
and `mb actions continue <send_id> --dry-run` shows what would go. The person presses Continue under
Sent in their own browser: from `mb` it runs on a development stack alone, and is refused elsewhere
(`assistants.press_required`). The page of an app is told
nothing of it: the button is in our own screens alone.

**It computes and calls, and nothing else.** It has no network, file, environment,
process or secret. It imports only modules that compute, such as `json`, `datetime`, `re`,
`decimal` and `hashlib` (`actions.handler_import` lists them). Secrets and tokens are taken
out of every answer before the handler reads it. It prints nothing: a `print` fails it.

**Not built yet.** `action.save` and `.file` on an answer say so in the handler's test and at a
run, with what to do instead. `mb check` says the same of the keys `saves` and `rows` and a
result of type `file`.

**Another row is not reached by its key.** `{entity_key}` in a path takes only the key of
the action's own row. What goes into other path fields, the query and the body is the
handler's choice, so read it as you would any code that writes.

**How it can end for the person.** Done, failed, or unknown. Unknown means that the service
may have something and nobody can say how the action stands, so the person is told to look
there first. A run that ends without `action.done`, with `action.fail` or because it broke
off, reads as failed only where that is sure: no call that writes was made, or every one was
refused with a 4xx other than 408. A refusal inside a 200 is not sure. After any other write, and
after a call without an answer unless the action has `does: read`, it reads as unknown, with your
sentence: after a 5xx, look with a read and end with `action.done` if it is there. Nothing is
ever sent again by itself. Check with a read before a write, so a second try does no harm.

**What it held is given back only when it failed.** An amount in a running total (`totals`)
comes back where nothing was done, so also after a run that broke off once every write was
refused. After `unknown` it still counts. After `action.done` it counts too, unless every write
was refused and you did not name each: say `action.fail` where nothing came of it.

In an action that does more than read, a `GET` answered with neither a 2xx nor such a 4xx
counts as a call that may have written.

**`limits`** are the action's own, each with bounds:

| `limits` | Left out | At most |
|---|---|---|
| `timeout_seconds` | 600 | 3600 |
| `calls` | 100 | 1000 |
| `call_seconds` | 15 | 120 |
| `request_bytes` | 32768 | 1048576 |

One send or handler runs at a time, for everyone, so keep a handler short. A send behind
it stays pending, and the person sees "Sending". A send that has not run yet and is still
waiting ten minutes after the press ends as `grant_expired`: the person reads "Nothing was done" and "Nothing was sent: it
waited too long for the sender.", what it held of a total is given back, and they may press
again. One that goes on from another send ends there too, and what was kept for it is gone: they
read "It waited too long for the sender. It cannot be continued any more." and what to check. The default `timeout_seconds` of 600 is those same ten minutes, so set it as low as
the work allows. A sync does not wait for a handler, nor a handler for a sync, so both may
reach the same service at once.

An answer is at most 1 MiB, also in a test, where `json:` is measured as `mb` writes it: a
service may write the same answer longer or shorter, so give `text:` where the exact bytes
matter. Longer work belongs in a job, or on the service's side with `action.again` to look for it.

**Read a handler before you run its test.** On Linux the kernel keeps it from files and
the network. On another system `mb actions test` runs it on your computer with only the
interpreter holding it back, which hostile code gets past. It says so on stderr.

**A test is required** (`actions.handler_untested`). It gives the answers and says what
must be sent and come back. `mb actions test add_product` runs it, sends nothing and reads
no secret. `mb check` runs it too when the action, its handler or a connection it calls
changed.

```yaml
# tests/actions/add_product.yml
- name: a new product
  fields: {title: Red mug}
  responses:
    - {operation: shop.find_product, json: {products: []}}
    - {operation: shop.create_product, status: 201, json: {url: "https://shop.example.com/p1"}}
  expect:
    requests:
      - {operation: shop.create_product, json: {title: Red mug}}
    result: {product: "https://shop.example.com/p1"}
- name: the title is taken
  fields: {title: Red mug}
  responses:
    - {operation: shop.find_product, json: {products: [{id: p1}]}}
  expect: {fail: The shop has a product with that title.}
```

`steps: [Create the product, Publish]` under `expect` holds every step the handler names, in its
order, one named in a loop each time. Left out, the test asks nothing of them. The answer of
`mb actions test` lists them as `steps`.

**Where the handler waits, the test says what happens at each wake.** Nobody sleeps: the test has
a clock of its own. `responses` are those of the first run, and `wakes` has one entry for each
`action.again`:

```yaml
# tests/actions/shipping_label.yml
- name: ready at the second look
  entity_key: "1042"
  responses: [{operation: create_label, status: 201, json: {id: j1}}]
  wakes:
    - responses: [{operation: job, json: {status: running}}]
    - responses: [{operation: job, json: {status: ready, tracking: T-1}}]
  expect:
    requests: [{operation: create_label, json: {order: "1042"}}]
    waits: [10, 30]
    # Each run names its steps again, so the step it waits in is listed at each.
    steps: [Ask for the label, Wait for the label, Wait for the label, Wait for the label]
    result: {tracking: T-1}
- name: the carrier is paused while it waits
  entity_key: "1042"
  responses: [{operation: create_label, status: 201, json: {id: j1}}]
  wakes: [{meanwhile: paused}]
  expect: {outcome: unknown}
```

- `meanwhile` is what happened while it waited: `access_lost`, `paused` or `action_changed`. It
  ends the send there, as it would for the person: `unknown` where an earlier run may have
  written, else `failed`.
- `late_seconds: 300` beside `responses` wakes it so much later than it asked, as after a stack
  that was down. Past `total_seconds` it ends as `wait_over`.
- A test names every wake the handler comes to, and none more. `waits` under `expect` holds the
  seconds of each `action.again`. Left out, the test asks nothing of them. The answer of
  `mb actions test` lists them as `waits`.
- `mb check` also makes faults: a lost answer, an error and nonsense. In a test of up to 5 wakes
  every call of every run gets them, as for a handler that never waits. In a longer one only the
  first and the last call of each operation do.

**Where the person may continue, the test says what the next run gets.** `continues` has one entry
for each time they press Continue, after the runs above it. `expect` of the test is for its first
run, and each entry has its own:

```yaml
# tests/actions/launch_product.yml
- name: the pictures are refused, and then taken
  entity_key: P-10
  fields: {title: Red mug}
  responses:
    - {operation: create_product, status: 201, json: {id: p1}}
    - {operation: add_pictures, status: 422, json: {}}
  expect:
    fail: The shop refused the pictures.
    requests:
      - {operation: create_product, json: {title: Red mug, ref: test-1}}
      - {operation: add_pictures, path: {id: p1}, json: {}}
  continues:
    - responses:
        - {operation: add_pictures, status: 201, json: {}}
        - {operation: publish, json: {}}
      expect:
        requests:
          - {operation: add_pictures, path: {id: p1}, json: {}}
          - {operation: publish, path: {id: p1}, json: {}}
        result: {}
```

- `action.id` is `test-1` in the first run, `test-2` in the next, and `action.chain_id` stays
  `test-1`.
- `row: {price: 25}` in an entry gives the columns that hold something else by then. The fields
  are those of the first run, so an entry has none. It may have `wakes`.
- In the answer of `mb actions test` each such run is a test of its own. `can_continue` under
  `ended` says that the person could continue, and `not_continued` why they could not.

`responses` are in the order the handler calls. `requests` may leave out a call that only
reads, and names every one that writes. `entity_key` and `person: {id, email, roles}`
are given beside `fields`. Left out, `roles` are those of the action, and none for
`roles: everyone`. A test with `who:` has its person in `tests/people.yml` and its key in `row`,
and also asks whether they may ("Testing who may run it"). In the answer `status` says how the
run would end for the person: `done`, `failed` or `unknown`, and nothing for a press that is
refused, which is never run. After `action.fail` the sentence is the same for the last two, so
look there: only `failed` gives back what was held. A response with a 3xx ends the run, as it
does when it is sent: the sender follows no redirect.

## What our data says of the row

If the person may change it, it is a field; if it must be what our data says, the api reads it.

```yaml
# actions/list_product.yml
label: List in shop
does: update
entity: products.product_id
fields:
  - {name: note, type: text, max: 200}
from_row: [products.product_name, products.supplier_sku]
target: {connection: shop, handler: list_product}
uses: [update_product]
roles: [buyer]
```

```python
# handlers/list_product.py
def run(action, call):
    made = call(
        "update_product",
        path={"id": action.entity_key},
        json={
            "title": action.row["products.product_name"],
            "sku": action.row["products.supplier_sku"],
        },
    )
    return action.done() if made.ok else action.fail("The shop did not take it.")
```

`from_row` lists up to 20 dimensions of the model of `entity`, each as
`<model>.<dimension>`. No metrics. It is for an action with a handler that starts from a row:
not a `create`, not an app's operation, not a record. The model needs one dimension with
`primary_key: true`. A dimension computed from the current time, such as the minutes since an
order, cannot be used: at the press it reads otherwise than it did when shown, so every press
is `actions.row_changed`.

| In `action.row` | It holds |
|---|---|
| a text | the text |
| a number | its exact decimal text, such as `"120.50"`: write `Decimal(action.row["products.price"])` to compute |
| a date | `"2026-01-31"`; a time as every read gives it |
| a bool | `True` or `False` |
| an empty value | `None` |

**These values leave for an outside service,** so these hold:

- **The api reads them itself, at the press,** as the person: their row rules and masks hold,
  and a row they may not see is not found. No request can give one.
- **The person confirms every value, and the row's name.** `mb actions show NAME --entity-key KEY` and
  `mb actions run --dry-run` print each one, when it was read, and a `digest`. A press without
  the digest is refused (`actions.row_unconfirmed`), and so is one where the api now reads
  something else (`actions.row_changed`). Both print the values as they are now. Send the digest
  back with `--confirm-row`, only when the person says that these values may leave. The action
  panel lists them under "Also sent from this row" and asks to confirm. A press from an app's
  page, an HTML report or a `custom` block shows them in our own dialog, the same one that
  asks about the action. Where a value changed since, both show it as `1,249.5 to 1,399` in its
  row. A number whose dimension has a `format` is written with it, unless that would round what
  is sent. A repeat of
  a press carries the same digest: another one, or none, is `actions.press_reused`.
- **A value with a NUL character cannot be sent.** The read before the press refuses the row
  and names the column (`actions.row_unsendable`).
- **A column the person sees masked refuses the press** and is named (`actions.row_held`). It is
  never sent empty and never as a hash. On a screen the refusal reads "This needs the price, which
  is hidden from you", with the dimension's label; the API gives name and label under `columns`.
- **A column with a policy tag is refused by `mb check`** (`actions.from_row_tagged`) unless the
  action says `unmask: [<tag>]`. Then it leaves for whoever sees it in the clear, and refuses the
  press for everybody else. A tag that is added later refuses it at the press. No app may list
  an action with `unmask` (`actions.unmask_in_app`): its page is told what the handler gives back.

The values are in no audit row, log or backup, and are deleted when the send ends. What the
handler gives back is kept as any result is, for 24 hours, so do not give back what it was
given. An action with `policy`, or a field with `within`, `options_from` or `type: row`, is
asked about again before it leaves: a column that
is now masked, or has a new tag, ends the send. The values are those the person confirmed.

A policy hears nothing of `from_row`: list a column under `decide_on.row` too where a rule needs
it. A column under `from_row` cannot also fill a field of the same action in a table's `fill`
(`actions.from_row_filled`). `unmask` is for `from_row`, the key of a `type: row` field and
the choices of `options_from`: `fill` takes no tagged column of such an action.

A test gives each column under `row`, by its name without the model, and `null` for an empty one:

```yaml
# tests/actions/list_product.yml
- name: it goes with our own title
  row: {key: "1001", product_name: Red mug, supplier_sku: RM-1}
  responses: [{operation: update_product, json: {}}]
  expect:
    requests:
      - {operation: update_product, path: {id: "1001"}, json: {title: Red mug, sku: RM-1}}
    result: {}
```

## What comes back

A handler gives back up to 20 named values: `text` (with `max`), `number`, `bool`, `date`,
`url` and `table`. A `url` is `https` on the origin of a service the action uses. A
`number` comes out as exact text. A value left out is empty, and one that is not declared
or has another type refuses the whole result.

Without a handler `result` declares one table, read from the answer. A column has a `name`, a `type` (`text`, `integer`,
`decimal`, `bool`, `date` or `timestamp`) and, where it holds something a policy tag
covers, `policy_tags`, as declared in `access/policy_tags.yml`.

The service answers with a list of objects, or with an object that holds the list under
the result's name. The whole answer is refused where a row has a column that is not
declared, a value has another type, there are more than 1,000 rows, or the answer is over
64 KiB. A list with many columns reaches 64 KiB first. A test's `json:` is measured as
`mb` writes it, so give `text:` where the exact bytes matter. A missing value is empty. A `decimal` may be a number or exact text. A `timestamp` says its offset. Secrets
and tokens are taken out before anything is kept.

## Deleting

The api refuses a delete that is not confirmed (`actions.unconfirmed`), through every door.
This holds for an action with `does: delete` and for any that has a `DELETE` among `uses`.
The refusal says what goes and gives a `confirm` value for exactly those values: show the
person the text, and only when they say yes send the same request with it
(`mb actions run --confirm`). Where the row has a name, the text says it, and the same request
carries its digest too (`--confirm-row`). `--dry-run` gives both. `mb check` refuses a delete
with `confirm: false` (`actions.delete_unconfirmed`) and a `DELETE` that leaves `confirm`
out (`actions.confirm_required`).
