# Example: refund an order, up to a limit

Support refunds a paid order in its own markets, up to 1,000 EUR. A lead refunds more.
The shop service is made up. Copy these files to learn the shape, or to start from.

The limit is for one press, not for one order: two presses of 1,000 on the same order are
2,000. No rule here knows what was refunded before, so the shop must hold the total and
refuse a refund past what was paid.

| File | What it says |
|---|---|
| `actions/refund_order.yml` | what a person types, who sees the button, and what the rule reads |
| `access/policies/actions/refund_order.yaml` | the rule, and the sentence a person gets when it says no |
| `tests/people.yml` | the people of the tests: their roles and what they were given |
| `tests/actions/refund_order.yml` | who may refund what, at the limit and past it, and what they are told when the shop says no or nothing |
| `access/tests/refund_order_test.yaml` | the rule alone, a case on each side of every condition |
| `connections/shop.yml` | the service, and the one call the action may make |
| `tests/connections/shop.yml` | the request that leaves, with a made-up secret |
| `secrets.yml` | the name of the secret, to add to the project's own `secrets.yml` |

They lie here and not in the project's own folders, because one action that sends turns
on the sending lane: every deployment then needs its login and this secret, or its jobs
container does not start. To use them, copy each to the same path in a project, add the
secret to its `secrets.yml`, list `refund_order` under the `actions:` of a table of
orders, such as `pages/operations/orders.yml`, so that it has a button, then:

```bash
mb connections test shop
mb actions test refund_order
mb actions can refund_order --role support --attr markets=DK --field amount=800 \
  --row financial_status=paid --row shipping_country_code=DK
mb check
```

With the stack running, `mb actions show refund_order --entity-key <order>` prints your own limit
on that order.

`mb check` asks the api's own decision who may refund, from `tests/actions/`. It needs Docker, and
prints the `docker pull` command for an image that is not here. It also prints the command that
writes `compose.yml` again for the lane.
`mb help actions` and `mb help connections` explain every key.
