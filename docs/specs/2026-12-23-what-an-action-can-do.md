# What an action can do, who may do it, and how it signs in, 23 December 2026

An action is how a person changes something from Metrics Book. Whoever builds one, most
often an agent, should be able to build what the users need. Three things stand in the
way today:

- **Creating.** Every action starts from a row that exists, so "Create a product" has
  nowhere to stand. Nothing can be read back either.
- **Fine rights.** A project writes its own Cerbos policies, but the api tells Cerbos only an
  action's name, its roles and whether it writes a record or calls a service. "Up to 1,000
  euro" or "only open orders in my market" cannot be written.
- **Signing in.** A connection knows a fixed header, a name and password, a secret webhook
  address and two signatures. Many services want a token fetched first, a signed request, a
  certificate, or an account somebody allowed once in a browser.

The agents who build this are capable. They need to know where things go, and then room
to work. So this spec follows the rule of [the templates](2026-12-23-parts-and-templates.md):
**the common ways have a name and need only settings, and everything else is a short file
in a known place, with the same guarantees around it.**

It widens D5 and D6 of [Apps and their contracts](2026-12-23-apps-and-their-contracts.md) and
[Calling outside APIs from an action](../decisions/connections.md). [The overview](2026-12-23-apps-actions-parts-overview.md) says what must stay true and in which order
this is built.

Status: written for the maintainer's review, and most of it is built. This is what stands on 25
December 2026.

- **A1 and A2, built:** the action file, every `does`, `from_row`, `within`, results with tables,
  and handlers with several connections, over the API and `mb`
  ([Calling outside APIs from an action](../decisions/connections.md)). So are the sign-ins S1
  calls built.
- **A3, built:** `row`, `list` and `options_from` on a `choice` or a `list`, `steps`, the screens that
  start a create or a read and show what came back, and the page Sent. It lists each person's
  own sends, and everyone's for an administrator, also over the API and in `mb actions sent`.
- **A5, built:** `decide_on`, `policy`, `submit`, the release before sending, Cerbos's decision log
  turned off, numbers as assigned values, units, `totals`, `roles: everyone`,
  `mb access policies new` and `mb actions can`. `mb actions can` asks `run`, `within` and
  `submit`, says that it does not ask who may query the dataset or see the row, and never
  prints a limit. The filter (R6), with what is left of a total, is shown over the API, in
  `mb actions show`, in the row drawer and in Access.
- **An assistant has its tools.** An action with `assistants: look` or `ask` is one, and a change
  waits for the person's press ([What an assistant may
  do](2026-12-23-what-an-assistant-may-do.md)). The tool does not state the person's limit before
  they try.

**Not built:** several rows at once (`rows: 50`), a sign-in script (`auth.script`), a client
certificate (`auth.client_certificate`), passing a file on from one call to the next, a refresh
token that changes at each use, the `check:` of a connection, `mb connections add`, `check` and
`authorize`, passing a prepared action on to a colleague, and `actions.unlimited`. A field's own
`current` was dropped, as C1 says. `mb check` refuses a key that is not built as "not built yet",
with what to use today.

## What is fixed, and what is the maker's

| Fixed | The maker's |
|---|---|
| What the action does, its fields and its result, in `actions/<name>.yml` | which fields, which steps, the words |
| Who may run it: decided by Cerbos at the click, and checked again before sending (R2) | the rule itself, in `access/policies/` |
| Which services and which operations, in `connections/<name>.yml` | the calls, their order, the bodies, the waiting, the errors, in `handlers/<name>.py` |
| Where a secret's name and value live: `secrets.yml` and `mb secrets` | how it is used, by a named method or `connections/<name>.py` |
| The core makes every call: public address, TLS, no redirect | what a request looks like |
| The confirm dialog and the audit row | what it says and gives back |
| It has a test | what the test proves |

The numbers in the decision (15 seconds and 32 KiB for a call, 100 calls, 10 minutes)
become defaults a connection or an action can change within bounds, not walls.

## Create, read, update and delete

### C1. An action says which it does

```yaml
# actions/create_product.yml
label: Create product
does: create
entity: products.product_sku       # what it makes
fields:
  - {name: title, type: text, max: 200, required: true}
  - {name: market, type: choice, options: [DK, SE], within: markets, required: true}
  - {name: category, type: choice, options_from: list_categories, required: true}
  - {name: price, type: number, min: 0, required: true}
target: {connection: shop, handler: create_product}
result: [{name: product, type: url}]
roles: [buyer]
```

| `does:` | Starts from | What the core does for it |
|---|---|---|
| `create` | nothing; a table shows it above its rows | no row to check, so `within` holds a field to the values the person was given, as row rules do for a read |
| `read` | a row, or nothing | may use only operations that read; shows the answer, which may be a `table` of at most 1,000 rows and 64 KiB; kept 24 hours, as every result. No confirm from our own screens, unless it has `from_row`; from a drawing or an app's frame it asks, since what is typed leaves the stack |
| `update` | a row | a table's `fill` starts a field with a value of the row, for a handler's action too. `from_row` gives the handler what our data says, and the person confirms it (R1) |
| `delete` | a row | always asks first, and names what goes. The api refuses one that does not carry the confirmation of those exact values, so the command line asks too. The same holds for any action that has a `DELETE` among `uses` |

- **Left out, the core works it out.** An action on a record creates, changes or hides,
  and which one is known from each request. A `DELETE` operation is `delete`, anything else
  is `update`. Nothing changes for a project: `mb check` has refused a `DELETE` action
  without `confirm: true` since the first release that had `DELETE`, so `mb upgrade` has no step.
- **`uses: [create_product, add_picture]`** lists the operations the handler may call for
  this action, so a `read` cannot reach one that writes. An operation that reads by another
  method than `GET`, as a GraphQL query does, says `reads: true` in the connection, and a
  `GET` that changes something says `reads: false`.
- **`entity` may be left out for a `create` or a `read`** about something the warehouse does
  not hold. No row rule can then help, so the action needs `within`, a `policy`, or
  `unscoped: <why everyone with the role may>`. A result's columns take `policy_tags`, as a
  feed's do.
- **Two new kinds of field:** `list`, for several choices, and `row`, for picking a row of a
  dimension the person may read. The key of that row leaves with the action, as any typed value
  does. One with a policy tag leaves only where `unmask` names the tag. `options_from` fills a choice from a `read` action, so a list
  of categories is the service's own.
- **An update may meet another's change.** The handler gets what our data says through
  `from_row`, read by the api and never by the browser, and can stop when the service has another
  value. A field's own `current:` was planned for this and is dropped: `fill` shows today's value
  in the field, and `from_row` hands over the one that must not be typed.
- **Several rows at once,** in round 3: `rows: 50` lets a person tick up to 50 rows and confirm once.
  Each row has its own check, audit row and result, and one that fails stops no other.

### C2. What is ours has it already

Records are created, changed and hidden through actions today, with their history, and
read by pages and `mb records`. Hiding is the delete: the history stays. An object with a life
of its own is an app's, whose backend has all four in its own database.

## Rights in Cerbos

### R1. Cerbos hears what it needs to decide

| | Today | Added |
|---|---|---|
| The person | id, roles, assigned values such as `markets`, person or service account | `email`, only where the sign-in verified it, and `via`: browser, command line or assistant |
| The action | `name`, `roles`, `target_kind` | `does`, `entity`, `connection`, `app`. For a record, `does` is what the request does: a hide is `delete`, and a write that may replace what is there, such as a budget, is `update` |
| What was typed | | the fields listed in `decide_on` |
| The row | | the columns listed in `decide_on`, read as the person, so a masked one is missing |

```yaml
# in the action
roles: [support]
decide_on: {fields: [amount], row: [orders.status, orders.country]}
policy: refund
```

**What the handler is given is another list.** If the person may change it, it is a field; if it must be what our data says, the api reads it.
`from_row: [products.product_name]` names columns for the handler, and Cerbos is told nothing of
them. A policy that needs a column says it in `decide_on.row`, also where both name the same one.
Here a masked column is not left out: it refuses the press, since a handler could not tell an empty
value from a hidden one.

### R2. An action may bring a policy of its own

`policy: refund` names `access/policies/actions/refund.yaml`, an ordinary Cerbos policy with
everything Cerbos can say:

```yaml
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
              - any:
                  of:
                    - expr: R.attr.fields.amount <= 1000.0
                    - expr: '"support_lead" in P.roles'
```

- **Two questions.** The row is checked first, and one the person may not see answers as not
  found. `run` is asked, of the shared policy: may this person use the
  action at all? It decides whether the button is there. `submit` is asked of the action's own
  policy, with the values, before anything is queued. Both must say yes.
- **Asked again before it is sent.** A send may wait up to ten minutes, and a handler longer.
  For an action with `policy:`, or a field with `within`, `options_from` or of type `row`, the sender
  waits for a release: the api reads the row again, asks `submit` again, asks whether each column
  under `from_row` and each picked key may still leave, and gives a grant of 30 seconds. So an order that closed
  meanwhile is not refunded. A handler that waits is asked about in the same way each time it is
  woken, whatever its action declares. Every send keeps the database's check of suspension, roles,
  assigned values and the sign-in or key it was asked with.
- **So a policy can only narrow** what `roles:` gives, and a mistake in one file opens no
  other action. `roles: everyone` is added, for signed-in people
  and never a service account, for an action whose
  policy does all the deciding, such as "only the owner of the row". It is the word and not
  a list, so a role somebody named `everyone` is another thing and opens nothing by it. A
  person is signed in only while an assignment gives them a role, any role, so somebody with
  none runs nothing, as before: that is also how a suspended person looks. It is for an action
  on a connection. The roles of an action on a record also say who may write that record
  type, so there it is refused.
- **Nothing changes for an action without `policy:`.** The shared `actions.yaml` stays the
  project's to edit, as today. One that lacks the line for `everyone` is named by `mb check`,
  with the line.
- **One press sends once.** Each press carries an id the screen made when it showed the action.
  A second request with the same id, from the same person and with the same values, answers with
  the first send and queues nothing. With other values, or another digest of the row's
  values, it is refused. Without this, a browser
  that repeats a request after a lost answer would refund twice. The id is unique in the
  database, and `mb` and assistants send one too. `mb actions run` makes one and prints it, and
  `--press-id` asks again after a lost answer. A send without an id is refused.
- **A missing value refuses.** Cerbos runs with strict evaluation, so a rule about a column
  the person may not see says no. A `!has(...)` guard undoes that: a masked column and an
  untyped field look the same to a policy.
- **Budgets sent together are each asked about,** so `replace: true` is refused for an action
  with `policy`: it hides budgets at another grain that the policy would never hear of.
- **A refusal can say why.** A rule may carry a fixed sentence as its `output`, "Over 1,000
  needs a team lead", and the person sees it. A sentence built from values is refused by
  `mb check`, since it could tell what the person may not see.
- **An action on an app** asks `app_permission: hold` in place of `run`, then `submit` as here.
- **The same key works for an app's permission** (`policy:` under it), with the person, their
  assigned values and the app. The rows inside the app are its backend's to decide. It names
  a file in the same folder, asked `submit` once `app_permission: hold` has said yes.

### R3. An agent can write and prove a rule

How tests are written and what is tested without being written is in [proving what was
built](2026-12-23-proving-what-was-built.md).

- `mb access policies new refund` writes the policy and its test, with one case allowed and
  one refused.
- `mb check` refuses a `policy:` without a test for both answers, a field or column a policy
  reads that `decide_on` does not list, and the reverse. It refuses any other policy that
  could answer `submit` of an action, a principal policy first of all, since Cerbos asks
  that one before the action's own.
- `mb actions can refund --role support --attr markets=DK --field amount=800 --row status=open
  --row country=DK` answers yes or no in the pinned Cerbos, with no stack running. It names the
  policy, and the rule when it has a `name` and an `output`. A value the policy reads and
  nobody gave is said to be missing, on a yes too. `--row country=` says there is none.

Policies change in git with a reviewer, as today. An agent proposes the rule and shows its
tests. A person merges it.

### R4. What the core has to change for this

- **The policy's version** goes with the question, and into the key of the answers the api
  keeps for a few seconds. Today neither carries one.
- **Cerbos writes every question it is asked to its log, values included.** With amounts,
  row columns and an email in the question that is not acceptable. So its decision log goes
  off, and `audit_event`, which holds every decision already, is the record. It names the
  fields and the policy, not the values. [The access decision](../decisions/access.md) changes
  with it.
- **`email`, `via` and `asked_via` are set last,** so no assigned value of the same name can
  replace them.

### R5. The usual rights, and where each goes

| The right | Where it is written |
|---|---|
| These roles, this team, this person | `roles:`; roles come from teams, rules and people |
| Any signed-in person, if the rule says so | `roles: everyone` and a policy |
| Only in my markets, stores or brands | the row rules of the action's `entity`; `within` for something new; an app's `attributes` |
| Only my own | a policy: `R.attr.row.owner_email == P.attr.email` |
| Only in this state, or up to this amount | a policy, as in R2 |
| Only so much in a day | `totals:` and a policy, as in R6 |
| Only people, or never from an assistant | a policy on `principal_kind` or `asked_via`, which stays `assistant` when the person presses for one. `cli` may be a person or their agent, so it proves neither |
| Somebody else must approve | an app; or a record that says "asked", and an action on it whose policy refuses the one who asked |
| Most people should not see that it exists | `roles:`; an app's permission with `sensitive: true` |

The connection's account at the service is the project's own, and can usually do more than
any one person should. So these rules are what stands between the two. A handler gets
`action.person` (id, email and roles) and may refuse on a rule of its own. It can narrow the
right, never widen it.

### R6. A right has a filter, and a size

Nobody simply "may refund". Support may refund, in its own market, open orders, up to 1,000
each and 5,000 a day. That is row-level security for doing things, and it is how every right
here is meant to be written. The question behind it is: when this goes wrong, how much can go
wrong?

| Part of the right | Example | Where it is written |
|---|---|---|
| who | support | `roles:` |
| on what | orders in Denmark that are open | the row rules of the `entity`, and the policy |
| how much at once | up to 1,000 | the policy |
| how much in all | up to 5,000 a day | `totals:` and the policy, below |
| through which door | an assistant only up to 200 | the policy, on `asked_via` |
| and beyond it | a sentence that says why, or a colleague who may | the rule's `output`, and "pass it on" below |

**One source for seeing and doing.** A person's markets are assigned once. The same value
narrows the rows in every figure, page, export and answer of the connector, the rows an action
may start from, and what a new thing may hold. So nobody can act on a row they may not see. The
rule is asked by the one service every door goes through: the screen, an app, `mb` and the
connector cannot have rules that differ by mistake, only where the policy says so.

**A limit may belong to the person.** An assigned value can be a number, so one rule serves
everyone: `R.attr.fields.amount <= P.attr.refund_limit`, with 1,000 for support and 5,000 for a
lead. The field has `min: 0`, or any negative amount passes. An assigned value is a list of text
or one number. An assigned number is always a ceiling, the most a person may: of several the
largest counts, and a minimum belongs in the policy.
`mb check` warns where an action's policy asks for at least an assigned number. Somebody without
the number is refused by the rule that needs it; it is never read as no limit or as 0. The access
screen and `mb access` show the number that holds and which assignment gives it
([An assigned value may be a number](../decisions/access.md#an-assigned-value-may-be-a-number)).

**How much in all.** Fifty refunds of 1,000 are 50,000, and an assistant that repeats itself
does them in a minute. An action may name a running total:

```yaml
totals:
  refunded: {sum: amount, per: person, within: 1d}   # or per: everyone; count: true for how many
decide_on: {fields: [amount], row: [orders.status, orders.country], totals: [refunded]}
```

The policy reads it, this one included: `R.attr.totals.refunded <= 5000.0`. Postgres counts it,
over all doors together, so nobody gets the amount once in the browser and once more through an
assistant. What waits and what may have gone through counts. What was refused or surely failed
does not. Each press puts its amount on the total under a lock before the policy is asked, and
takes it off again if it is refused, so two presses at the same moment cannot both take the last
1,000. No lock is held while Cerbos answers. What the send or the record was queued or written with
stays, in the same transaction
([Running totals](../decisions/connections.md#running-totals)).

**The filter is shown, not guessed.** Cerbos can be asked with the values left open, and
answers with the condition that is left for this person. The api already uses that call for
admin rights. `GET /api/v1/actions/{name}` gives what it says, for a row too with
`entity_key`. From it, and from nothing written a second time:

- the screen says "Up to 1,000 in Denmark" beside the field, before anything is typed, and the
  field stops there;
- a list draws the button only on the rows where this person may press it;
- the tool an assistant gets states the same limit, so it does not try what will be refused (not
  built);
- `mb actions show refund` prints it for whoever is signed in. `mb actions can` does not: it
  runs tests in Cerbos from the project's files, and a test needs values, so it says yes or no.

A number is stated only where it can be read exactly: a plain comparison that must hold, or the
loosest of upper bounds on one field alone. A field that also stands in a `not`, a function or
an `or` with a column gets none, and the answer says "more rules apply". A total is read by the same
rules, and one that is not read leaves the field it sums without a number too.
What is left of it is the cap less what counts now, for this person or for everyone, in the unit
of the row: "800 of 5,000 EUR left in 1 day". The sentence, and the no of a press, names the action by
its label, a field by its name in words and a total by its amount and span. The answer says for each number what one press
may take, what is left and which is lower, and how many presses are left where a total counts them.
What is left for everyone is said only beside a named row, where the action starts from one.
Nothing left is a no. It is not held: another press may take it first. Before a number is given,
Cerbos is asked for a yes at it and a no one step past it. Where more rules apply, a no at the
number may be theirs, so there only the no past it is proven. What a policy makes of a record
action may hang on whether the press creates, changes or hides (`does`). That is not known yet, so
a policy that reads it gives no number. Where nothing could pass, that is said before
anything is typed. It is a help and never the decision: `submit` is asked with the real values
each time.

**Who may do what is read, not written.** Whoever manages access gets the same reading for
others. `GET /api/v1/admin/access/actions` and `mb access actions` list the actions with a line
for each role: on which rows ("Own markets, status is open"), how much each time ("1,000 DKK")
and how much in total ("5,000 DKK" "in 7 days"). `GET /api/v1/admin/people/{id}/actions` and
`mb access people actions ADDRESS` say it for one person, with their own values and what is
left: "Up to 1,000 DKK each time, 640 of 5,000 DKK left in 7 days. Only where status is open
and country is DK." That is the computation behind `GET /api/v1/actions/{name}`, run for that person in the
browser with no row named, beside the values their row rules hold them to. Access shows both:
a tab Actions, where the project has actions, and "Actions" in a person's panel.

- **A role's line has no person, so Cerbos is asked about stand-ins.** They hold the role alone
  and were given values nobody has, one the least numbers and one the most, with nothing alike
  between them. Where such a value comes back whole in the plan, it reads as its name: "own refund
  limit". One that was worked with, and a condition that differs between the two or between doors,
  says "more rules apply".
- **Then everyone who holds the role is asked about,** at most 500, with the action's other roles
  left out, since those have lines of their own. A rule that names one market or one person
  does not show for a stand-in. So a figure that is not true of somebody who holds the role is
  not stated, and the line says that more rules apply. Where nobody holds the role such a rule
  cannot show at all, so the line always says it.
- **Whoever holds several of the action's roles is asked about with all of them too.** Where that
  is not just what each role gives, as in a rule that nobody may both ask and approve, the lines
  of those roles say that more rules apply. So does a line where the shared policy lets somebody
  who holds the role not run the action.
- **A table asks about 2,000 questions about real people,** and about nobody else once no answer
  can change a line. Lines it did not get to say that more rules apply. A finished table answers
  for 30 seconds, so a change to access may show that much later.
- **"No limit" is said only where the whole policy was read** and nothing limits it.
- **The role that may do the most stands first,** where each of its conditions is no tighter
  than the other's. Otherwise the order is by name.
- **A policy that reads the clock says "more rules apply",** also in a person's own answer, since
  Cerbos works the clock out while it plans and the plan does not show it. `mb build` lists each
  policy file that reads more than the question, and of those the ones that call `now()` or
  `timeSince()` count. An action's own file counts for that action, and any other file for all
  of them, since it may be shared.
- **Everyone's total is said by its cap.** What is left of it is not in another person's reading.
  Where that is too little for a press, the reading says that nothing is left, as they may not
  press then.
- **What it cannot say:** why more rules apply, a limit that differs by door, a policy that
  hangs on `does`, or an action on a metric, whose rows depend on the metric. A line is about
  the role alone: `reads_data: false` says that another role has to give the data. It is read
  from a stand-in, so a dataset policy that names one person or value does not show in it. Those who
  hold the role are asked about in the browser only, so a rule that names one person or value and
  a door as well does not show. Nor does a rule on a value that nobody who holds the role has now:
  the line is true of all of them, and may not be of the next.

**A number has a unit.** A `number` under `decide_on` says `unit:`, a word of a metric's `unit:`
tag, a currency, or `{column: currency_code}` where each row says it. 1,000 is then 1,000 of
each, and a total counts each on its own (`action_total.unit`): 1,000 a day is 1,000 in each
currency. The unit is read from the row and never typed. A row
without one refuses. A send whose number counts something else by the release, because its row or
a deployed action says so, is not sent.

**Beyond the limit: pass it on.** Instead of a dead end, the person can hand the prepared
action to somebody who may do it. That person sees exactly what will happen and presses, under
their own right and their own total, and the audit row names both. It is the same prepared
press an assistant makes, with a colleague as the one who presses. One step, one press, a day to do it. A
chain of approvals belongs in an app.

**`mb check` says the worst that can happen.** For each action that writes, one line: "One
person can refund at most 1,000 at once and 5,000 a day". Where it finds no limit it says so:
"nothing limits `amount`". An action that writes, with a number that neither its field nor its
policy limits, is `actions.unlimited`: a warning, and a refusal when an assistant may ask for it.

## Signing in to a service

### S1. The common methods have names

| `auth:` | For | State |
|---|---|---|
| `headers`, `basic` | an API key, a fixed token, a name and password | built |
| `url` | a secret webhook address | built |
| `sign` | Standard Webhooks, or an HMAC of the body | built |
| `query` | a key that must stand in the address | built |
| `client_credentials` | an id and secret traded for a short token: Shopify, Microsoft, most business systems | built |
| `jwt` | a token signed with a private key, sent as it is or traded for one: a Google service account, a GitHub App | built |
| `refresh_token` | an account somebody allowed once in a browser: accounting, mail, calendars, ad platforms | built where the refresh token stays the same, which the connection says with `changes: false`; the rest is S4 |
| `client_certificate` | banks and public authorities. A script cannot do this, since the certificate is part of the connection itself | when a service needs it |
| `script` | anything else, such as a session from a name and password, or a request signed for AWS | new, S2 |

```yaml
# connections/shop.yml
kind: http
origin: https://shop.example.com
auth:
  client_credentials:
    url: https://shop.example.com/admin/oauth/access_token
    client_id: CONNECTION__SHOP__CLIENT_ID
    client_secret: CONNECTION__SHOP__CLIENT_SECRET
    header: X-Shopify-Access-Token     # Authorization: Bearer when left out
```

- **Methods combine** where a service asks for it: a certificate and
  `client_credentials`, a token and a signature.
- **The token's address may be on another host.** Google and Microsoft give tokens from
  one host and answer on another. The address is declared, reviewed and dialled under the
  same rules, and no handler can call it.
- **What services vary is a setting:** scope, audience, extra fields, the id and secret in
  the body or as Basic, and the name of the token and its lifetime in the answer.
- **A token is kept in memory for one run,** and never stored, apart from S4. A 401 to a
  token that has run out gets one new token and one more try, and only for an operation that
  reads. A call that writes is never repeated by the core.

### S2. Anything else is a script beside the connection

`auth: {script: true}` runs `connections/<name>.py`:

```python
# connections/acme.py
def token(secrets, call):          # leave out when there is nothing to fetch
    answer = call("POST", "/login", json={"key": secrets["KEY"]})
    return answer.json["session"], 1800

def sign(request, secrets, token):
    request.headers["X-Acme-Session"] = token
    request.headers["X-Acme-Signature"] = my_signature(request.body, secrets["SECRET"])
```

- **It runs as a user of its own, one script at a time,** with this connection's secrets and
  no others, and no folder it can write that another reads. The sender and the handler run
  as other users. A handler still holds no secret.
- **It changes headers, query and body.** Never the host, the method or the path, which are
  what the person was allowed to do. The headers a connection may not set today, and those
  that change the method, are refused after the script too.
- **`call` reaches the connection's origin and the addresses in its `auth_origins`,**
  through the same guarded sender.
- **It is trusted as a pipeline is.** A pipeline is project code that holds its source's
  secret, and so is this. The container has a network, so review is what stops a script
  that sends a secret away. `/connections/` gets an owner in `CODEOWNERS` with the apps
  spec's D1.
- It may import what the jobs image has and what the project adds for its pipelines, so
  a vendor's signing library can be used.

### S3. An action may use several services

`target: {connections: [shop, books], handler: new_product}`, and the handler calls
`call("shop.create_product", ...)` and `call("books.create_item", ...)`. At most four.
Each keeps its own secrets, operations and tokens.

A file that came from one call can go into the next, as an upload of at most 5 MiB:
fetch a label from the carrier and attach it to the order. A file the person picks
themselves belongs to an app.

### S4. An account somebody allowed once

`mb connections authorize books` is for a person at their own machine. It opens the
service's page in the browser, takes the answer on `127.0.0.1` with PKCE where the service
has it, and hands the refresh token to the project's secret provider as `mb secrets set`
does. Nobody sees or copies it. A service that refuses `127.0.0.1` as a return address
is told so in the command's help, with the way round: `mb secrets set`.

Services then differ in one thing:

- **The refresh token stays the same** (Google and others). It is an ordinary secret, and
  nothing more is needed.
- **Each use gives a new one, and the old one dies** (many accounting systems). The new
  one must be kept, and a container cannot write to the secret provider, on purpose. So
  the sender keeps it in the table `connection_token`, encrypted with
  `CONNECTION_TOKEN_KEY`, which `mb secrets generate` makes and only the lane that sends
  holds.
  - One run refreshes at a time, under a lock, and the new token is stored before it is
    used.
  - It stays out of backups: a restored one would be dead. A digest of the first token is
    backed up, so a restored stack does not use that one again and make the service end
    the grant. It asks for `authorize`.
  - Each environment has a grant of its own, and the stored token is bound to its
    connection's name.
  - If the answer is lost on the way, the lock's database session drops, or the service ends
    the grant, the connection says
    "Sign in again" in `mb connections list` and on the Operations screen, and its
    actions say so before the click.
  - A new value from `authorize` always replaces the stored one.

This stores a credential, which rule 7 of `AGENTS.md` allows for two today. It is the
first decision below.

### S5. It works with `mb secrets` as it is, and three things change

Names, values and age work as for every other secret. The name is
`CONNECTION__<NAME>__<SOMETHING>`, listed in `secrets.yml` for `jobs`. A person or a pipe
sets it with `mb secrets set`, and `mb secrets check` names one older than its
`rotate_days`. No agent sees a value. What has to change:

- **Values with line breaks.** `mb secrets set NAME < key.pem` takes a private key or a
  service account's whole JSON file today, up to 64 KiB. The sender then refuses it, since
  it takes one line of at most 8 KiB. It will take those where the method expects a key, a
  certificate or a file, and still refuse a line break in a header. Each provider, env,
  sops and Infisical, is tested with one.
- **Eight secrets for a connection,** not four. A certificate, its key, an id and a secret
  already use four.
- **`mb connections add acme --auth client_credentials`** writes the connection, the names
  in `secrets.yml` and the test, and ends with the commands a person runs to set the
  values.

### S6. Two ways to know it works

- **Without a secret:** `tests/connections/acme.yml` gives made-up secrets and a fixed time,
  and says which request must leave. `mb connections test acme` runs it, and `mb check` does
  too. A script without a test fails, as a handler does.
- **With the real one:** a connection may name one operation that reads as its
  `check:`.
  `mb connections check acme` signs in, makes that call and says what the service answered
  in one line, with no value and no body. It
  runs on the server after a deploy. On a person's machine it runs under `mb secrets run`, and
  only when the connection and its script are the ones on the reviewed base branch:
  otherwise an agent could run code of its own with a live secret (rule 14). `check` and
  `authorize` join the commands an agent asks the person about.

A refusal says which part failed: the secret is missing, the token was refused, the
signature was refused, or the call was. An agent can act on each.

## Checks

| Code | When | Kind |
|---|---|---|
| `actions.no_button` | no screen has a button for an action | warned, with the line to add |
| `actions.label_long` | an action's `label` is over 28 characters, so its button cuts it | warned |
| `actions.row_unnamed`, `actions.row_names_differ` | nothing names the rows an action starts from, or two tables name them differently, so whoever confirms it reads the key alone | warned, with the `label:` to write on the entity's page |
| `actions.delete_unconfirmed` | a `delete` with `confirm: false` | refused. No `mb upgrade` step: `mb check` refused it before, under `actions.confirm_required` |
| `actions.unscoped` | a `create` or a `read` with no `entity`, or a `create` whose `entity` has row rules, and no `within`, `policy` or `unscoped` | refused, with the attribute |
| `actions.invalid` | a field with `within` that is not `required: true`, since leaving it out would get past the limit | refused. The api refuses a press without the field too, as `actions.field_required` |
| `scenarios.missing`, `actions.policy_missing` | see R3 | refused |
| `actions.decide_on_unused`, `actions.decide_on_missing` | a policy and `decide_on` differ | refused, with the name |
| `actions.total_invalid` | a total sums a field that is not a required number with `min: 0` or more, or `decide_on.totals` names one that is not declared | refused |
| `actions.total_restarts` | against the branch it merges into, a total has another name, action or unit | warned |
| `actions.everyone_total` | `roles: everyone` with a total that is `per: everyone` | warned |
| `actions.batch_unlimited` | a policy limits a number of each budget, and no total sums it | warned |
| `actions.assigned_minimum` | an action's policy asks for at least an assigned number | warned |
| `actions.unit_missing`, `actions.unit_unknown` | a number the policy decides on, or a total sums, has no unit, or one we do not know; or the policy compares a unit column with text that is not trimmed and in capitals | refused, with one that would pass |
| `actions.unit_editable` | a role of the action may write the column that says the unit | warned |
| `actions.policy_placeholder` | a policy still has the sentence `mb access policies new` wrote | warned; refused where an action with `roles: everyone` names it |
| `actions.unlimited` | a writing action has a number that nothing limits | warned; refused when an assistant may ask for it |
| `actions.unknown_app`, `actions.unknown_operation` | the target names an app or an operation that no file has | refused, with the nearest |
| `actions.from_row_tagged` | a column under `from_row` has a policy tag that `unmask` does not name | refused, also by `mb build` |
| `actions.row_of_tagged` | the key of a `row` field has a policy tag that `unmask` does not name | refused, also by `mb build` |
| `actions.options_from_tagged` | the column a choice is taken from has a policy tag that `unmask` does not name | refused, also by `mb build` |
| `actions.unmask_in_app` | an app lists an action with `unmask` | refused, also by `mb build` and by the api's start |
| `actions.from_row_filled` | the same column is under `from_row` and in a table's `fill` for the action | refused |
| `actions.app_unlisted` | the app's file has `actions:` and leaves this one out | refused |
| `actions.secret_undeclared` | an action targets an app whose signing key is not in `secrets.yml` | refused, with the lines to add |
| `connections.auth_unknown` | a method we lack | refused, with the nearest and `script` |
| `connections.auth_incomplete` | a method misses a setting | refused, with an example |
| `connections.secret_undeclared` | a name that is not in `secrets.yml` | refused, with the lines to add |
| `connections.token_url_unsafe` | a token address that is not `https`, or is one of the allowed operations | refused |
| `connections.script_untested` | a script with no test | refused |
| `connections.check_writes`, `actions.read_writes` | `check:` or a `read` uses an operation that does not read: not a `GET` or a `POST` with `reads: true`, or a `GET` with `reads: false` | refused |
| `actions.write_reads` | An action creates, updates or deletes, and uses no operation that writes: the one in `target`, or with a handler any under `uses` | refused |
| `connections.key_in_address` | `query` is used | noted: such a key can end up in the service's own logs |

## Security

| Threat | Answer |
|---|---|
| A new thing is made outside what the person was given | `within`, or a policy, and a check that asks for one |
| A rule is written too wide | it can only narrow `roles:`, it has a test for a refusal, and `access/` has an owner |
| A refusal tells what the person may not see | a masked column is missing from the question, and an action the person may not `run` answers as one that does not exist |
| The values reach a log | Cerbos's decision log is off (R4); the audit row names the fields and the policy, not the values |
| A `read` is used to send data out | it asks when a frame starts it, and uses only operations that read |
| Warehouse data is sent to a service unseen | the api reads the row as the person, a masked column refuses, a tagged one needs `unmask` in a reviewed file, and the press carries the digest of the values the person was shown |
| The rule was true at the click and is not now | a fresh decision before the send (R2) |
| A handler learns a secret or a token | it runs in another process and is answered with the values taken out, also in encoded form |
| A script sends its secret elsewhere | review, as for a pipeline; it holds one connection's secrets; an unreviewed one never meets a live secret on an agent's machine (S6) |
| A token address is used to reach something inside | the guarded sender: a public address, checked as it is dialled, no redirect |
| The database is read by somebody | stored refresh tokens are encrypted, and the key is only in the lane that sends |
| A changed connection sends a waiting action elsewhere | the send is bound to the connection's digest, which takes in the method, the token's address and the script |
| Two runs refresh at once and the account is locked out | one at a time, stored before use |

## Delivery

On Track A of the apps spec, on `feature/apps`. Each gets a security review.

| Step | Needs | What | Proof |
|---|---|---|---|
| **A1** | | with the handlers: `uses`, `reads: true` on an operation, `query`, `client_credentials`, `jwt`, several connections, values with line breaks, `mb connections add`, `test`, `check`, `authorize` and a `refresh_token` that stays the same, `action.person` | each method against a fake service that checks it; a token on another host; a secret with line breaks through all three providers; no secret or token in an answer, a log or a handler, in any encoding |
| **A2** | A1 | with the results: `does`, creating and reading without a row, `within`, `table` results, the api's check of a delete's confirmation | a migration, since a send needs a row's key today; a `read` cannot reach an operation that writes; an unscoped one is refused |
| **A3** | A2 | with the screens: `list`, `row`, `options_from` | a value under `from_row` changed since it was shown |
| **A4** | A1 | `script`, and sending a file on | a script sees no other connection's secret and cannot change the host, method or path |
| **A5** | A2 | `decide_on`, `policy`, `submit`, the release before sending, `roles: everyone`, `mb actions can`, the decision log; numbers as assigned values, `totals`, the filter shown (R6) | no typed value, column or email in any container's log; a row, a role or a market changed between click and send; a missing column refuses; an action without `policy:` decides as before; two presses at once for the last of a total, one from the browser and one from an assistant; the filter shown and the answer to `submit` agree on both sides of the limit |
| **A6** | A1 | a `refresh_token` that changes, and its table | two runs refreshing at once; a lost answer; a dropped session; a restore; a second environment; no token in a real dump |

The outbound calls of A1, A4 and A6 are named in `docs/security/agents.md` rule 4 as each
lands.

## Acceptance

1. An agent that reads only `mb help actions` builds the four actions of a product against a
   fake shop: create, look up, change the price and delete. The price change is limited to
   one market and one amount by a policy with its test, and nothing in the core changes.
2. An agent that reads only `mb help connections` connects a service for each named method,
   and one that needs a script, against the fake services, with no change to the core.
3. A person allows an accounting system in the browser once, and its actions still work
   after the refresh token has changed a hundred times.
4. No value of a secret appears in a chat, a file in git, a log or an answer.

## Later

- **Acting as the person's own account** at the service, such as sending mail as them. It
  needs a token stored for each person, with their consent and a way to end it. Until then
  an action uses the project's account and can name the person who asked.
- **The same methods for pipelines.** A pipeline is Python on dlt, which has most of them.
  A refresh token that changes is the one worth sharing.

## Decisions for the maintainer

1. **The stack may store a refresh token that changes, encrypted** (S4, step A6). It is a third
   exception to rule 7. Recommended, because without it a whole class of services, most
   accounting systems among them, cannot be used from an action.
2. **A project may write its own sign-in script** (S2). It gives project code one
   connection's secrets, as a pipeline has its source's. Recommended: it is what keeps the
   list in S1 from ever being a limit.
3. **A prepared action can be passed to a colleague who may do it** (R6), with assistants, in
   round 2. Recommended: a limit is only kept low when there is a way past it.
