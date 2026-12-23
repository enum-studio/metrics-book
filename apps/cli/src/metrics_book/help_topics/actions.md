# What an action does, and what it may call

`actions/<name>.yml` is one thing a person can do from Metrics Book. Its target is a
record kept here (`target: {records: customer_note}`) or one operation of an outside
service (`target: {connection: shop, operation: change_price}`). This topic is about
the second. `mb help connections` explains the service's own file.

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

**Creates, reads, results and `within` are checked and built, and not run yet.** The api
answers such an action as one that does not exist. Updates and deletes run.

## Who may do it to what

An update, a delete and a read with an `entity` start from a row, so the person's row
rules hold them to rows they may see. A create has no row yet, and neither has a read
without an `entity`. So such an action says one of two things:

- **`within: markets`** on a field: what is typed must be one of the person's own values of
  `markets`. The field is `text` or `choice` and `required: true`. The name is one that a row
  rule or a policy in `access/policies/` reads (`actions.within_unknown`). A person without
  such a value can type nothing.
- **`unscoped: <why>`**: a sentence that says why everyone with a role in `roles` may.

The core holds what may be typed, and the service must apply the value: a service that
ignores the market it is sent lists every market. So a `within` counts only where its value
is sent. A `GET` and a `DELETE` send no body, so there the field stands in the
operation's path, as in `path: /markets/{market}/products`.

`mb check` refuses one with neither (`actions.unscoped`). Where the rows of a create's
`entity` are narrowed by several values, each needs its `within`.

`entity` may be left out only for a create or a read. Then no path of its operation has
`{entity_key}`, and the service gets `"entity_key": null`.

## What it may call

`uses: [list_categories]` lists the operations the action may call, the one in `target`
included. Left out, it is that one. The sender asks this list right before each call.

A `read` may use only operations that read: a `GET`, or a `POST` with `reads: true` in
the connection, as a GraphQL query needs. `mb check` refuses another
(`actions.read_writes`), and the sender does too.

## What comes back

`result` declares one table. A column has a `name`, a `type` (`text`, `integer`,
`decimal`, `bool`, `date` or `timestamp`) and, where it holds something a policy tag
covers, `policy_tags`, as declared in `access/policy_tags.yml`.

The service answers with a list of objects, or with an object that holds the list under
the result's name. The whole answer is refused where a row has a column that is not
declared, a value has another type, there are more than 1,000 rows, or the answer is over
64 KiB. A list with many columns reaches 64 KiB first. A missing value is empty. A `decimal` may be a number or exact text. A `timestamp` says its offset. Secrets
and tokens are taken out before anything is kept.

## Deleting

The screens ask before every delete. `mb actions run` does not, and the api does not refuse a
delete nobody confirmed yet: that check comes with the api's half. `mb check` refuses one with `confirm: false`
(`actions.delete_unconfirmed`) and a `DELETE` that leaves `confirm` out
(`actions.confirm_required`).
