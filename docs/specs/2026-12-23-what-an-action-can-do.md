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
[Calling outside APIs from an action](../decisions/connections.md). Status: written for
the maintainer's review. Nothing here is built, apart from what the text calls built.

## What is fixed, and what is the maker's

| Fixed | The maker's |
|---|---|
| What the action does, its fields and its result, in `actions/<name>.yml` | which fields, which steps, the words |
| Who may run it: decided by Cerbos, at the click and again before sending | the rule itself, in `access/policies/` |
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
| `read` | a row, or nothing | no confirm; shows the answer, which may be a `table` of at most 1,000 rows; kept 24 hours, as every result |
| `update` | a row | a field with `current: products.price` starts with today's value, and the confirm dialog shows "100 to 120" |
| `delete` | a row | always asks first, and names what goes. `confirm: false` is refused |

- **Left out, it is what the action does today:** a record is `create`, a `DELETE` operation
  is `delete`, anything else is `update`. No project changes.
- **`entity` may be left out for a `create` or a `read`** about something the warehouse does
  not hold. Cerbos then decides alone.
- **Two new kinds of field:** `list`, for several choices, and `row`, for picking a row of a
  dimension the person may read. `options_from` fills a choice from a `read` action, so a list
  of categories is the service's own.
- **An update may meet another's change.** The handler gets the value the person saw beside
  the new one, and can stop when the service has a third.
- **Several rows at once:** `rows: 50` lets a person tick up to 50 rows and confirm once.
  Each row has its own check, audit row and result, and one that fails stops no other.

### C2. What is ours has it already

Records are created, changed and hidden through actions today, with their history, and
read by pages and `mb records`. Hiding is the delete: the history stays. An object with a life
of its own is an app's, whose backend has all four in its own database.

## Rights in Cerbos

### R1. Cerbos hears what it needs to decide

| | Today | Added |
|---|---|---|
| The person | id, roles, assigned values such as `markets`, person or service account | `email`, and `via`: browser, command line or assistant |
| The action | `name`, `roles`, `target_kind` | `does`, `entity`, `connection`, `app` |
| What was typed | | the fields listed in `decide_on` |
| The row | | the columns listed in `decide_on`, read as the person, so a masked one is missing |

```yaml
# in the action
roles: [support]
decide_on: {fields: [amount], row: [orders.status, orders.country]}
policy: refund
```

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

- **Two questions.** `run` is asked first, of the shared policy: may this person use the
  action at all? It decides whether the button is there. `submit` is asked of the action's own
  policy, with the values, before anything is queued. Both must say yes.
- **So a policy can only narrow** what `roles:` gives, and a mistake in one file opens no
  other action. `roles: everyone` is added, as a page's audience has it, for an action whose
  policy does all the deciding, such as "only the owner of the row".
- **Nothing changes for an action without `policy:`.** The shared `actions.yaml` stays the
  project's to edit, as today.
- **A missing value refuses.** Cerbos runs with strict evaluation, so a rule about a column
  the person may not see says no.
- **A refusal can say why.** A rule may carry an `output` sentence, "Over 1,000 needs a team
  lead", and the person sees it. Without one they see the standard words.
- **The same key works for an app's permission** (`policy:` under it), with the person, their
  assigned values and the app. The rows inside the app are its backend's to decide.

### R3. An agent can write and prove a rule

- `mb access policies new refund` writes the policy and its test, with one case allowed and
  one refused.
- `mb check` refuses a `policy:` without a test for both answers, a field or column a policy
  reads that `decide_on` does not list, and the reverse.
- `mb actions can refund --role support --field amount=1200 --row status=open` answers yes or
  no and names the rule that decided, in the pinned Cerbos, with no stack running.

Policies change in git with a reviewer, as today. An agent proposes the rule and shows its
tests. A person merges it.

### R4. The usual rights, and where each goes

| The right | Where it is written |
|---|---|
| These roles, this team, this person | `roles:`; roles come from teams, rules and people |
| Only in my markets, stores or brands | the row rules of the action's `entity`; `within` for something new; an app's `attributes` |
| Only my own | a policy: `R.attr.row.owner_email == P.attr.email` |
| Only in this state, or up to this amount | a policy, as in R2 |
| Only people, or never from an assistant | a policy on `principal_kind` or `via`; `assistants: true` is needed for an assistant at all |
| Somebody else must approve | an app; or a record that says "asked", and an action on it whose policy refuses the one who asked |
| Most people should not see that it exists | `roles:`; an app's permission with `sensitive: true` |

The connection's account at the service is the project's own, and can usually do more than
any one person should. So these rules are what stands between the two. A handler gets
`action.person` (id, email and roles) and may refuse on a rule of its own. It can narrow the
right, never widen it.

## Signing in to a service

### S1. The common methods have names

| `auth:` | For | State |
|---|---|---|
| `headers`, `basic` | an API key, a fixed token, a name and password | built |
| `url` | a secret webhook address | built |
| `sign` | Standard Webhooks, or an HMAC of the body | built |
| `query` | a key that must stand in the address | new |
| `client_credentials` | an id and secret traded for a short token: Shopify, Microsoft, most business systems | new |
| `jwt` | a token signed with a private key, sent as it is or traded for one: a Google service account, a GitHub App | new |
| `session` | sign in with a name and password, and use the token or cookie that comes back | new |
| `refresh_token` | an account somebody allowed once in a browser: accounting, mail, calendars, ad platforms | new, S4 |
| `client_certificate` | banks and public authorities | new |
| `aws` | requests signed for AWS and storage that copies it | new |
| `script` | anything else | new, S2 |

```yaml
# connections/shop.yml
kind: http
origin: https://example-shop.myshopify.com
auth:
  client_credentials:
    url: https://example-shop.myshopify.com/admin/oauth/access_token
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
  token that has run out gets one new token and one more try, and only for a call that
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

- **It runs in a process of its own,** with this connection's secrets and no others. It is
  not the handler's process: a handler still holds no secret.
- **It changes headers, query and body.** Never the host, the method or the path, which
  are what the person was allowed to do.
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
  - It stays out of backups: a restored one would be dead.
  - If the answer is lost on the way, or the service ends the grant, the connection says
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
- **With the real one:** a connection may name one reading operation as its `check:`.
  `mb connections check acme` signs in, makes that call and says what the service answered
  in one line, with no value and no body. It runs under `mb secrets run`, which gives a
  command the names it asks for once the person has approved it, or on the server after a
  deploy.

A refusal says which part failed: the secret is missing, the token was refused, the
signature was refused, or the call was. An agent can act on each.

## Checks

| Code | When | Kind |
|---|---|---|
| `actions.delete_unconfirmed` | a `delete` with `confirm: false` | refused |
| `actions.create_unscoped` | a `create` whose `entity` has row rules, with no `within` and no `policy` | refused, with the attribute |
| `actions.policy_untested`, `actions.policy_missing` | see R3 | refused |
| `actions.decide_on_unused`, `actions.decide_on_missing` | a policy and `decide_on` differ | refused, with the name |
| `connections.auth_unknown` | a method we lack | refused, with the nearest and `script` |
| `connections.auth_incomplete` | a method misses a setting | refused, with an example |
| `connections.secret_undeclared` | a name that is not in `secrets.yml` | refused, with the lines to add |
| `connections.token_url_unsafe` | a token address that is not `https`, or is one of the allowed operations | refused |
| `connections.script_untested` | a script with no test | refused |
| `connections.check_writes` | `check:` names an operation that is not `GET` | refused |
| `connections.key_in_address` | `query` is used | noted: such a key can end up in the service's own logs |

## Security

| Threat | Answer |
|---|---|
| A new thing is made outside what the person was given | `within`, or a policy, and a check that asks for one |
| A rule is written too wide | it can only narrow `roles:`, it has a test for a refusal, and `access/` has an owner |
| A refusal tells what the person may not see | a masked column is missing from the question, and an action the person may not `run` answers as one that does not exist |
| The values reach a log | the audit row names the fields and the rule that decided, not the values |
| A handler learns a secret or a token | it runs in another process and is answered with the values taken out, also in encoded form |
| A script sends its secret elsewhere | review, as for a pipeline; it holds one connection's secrets |
| A token address is used to reach something inside | the guarded sender: a public address, checked as it is dialled, no redirect |
| The database is read by somebody | stored refresh tokens are encrypted, and the key is only in the lane that sends |
| A changed connection sends a waiting action elsewhere | the send is bound to the connection's digest, which takes in the method, the token's address and the script |
| Two runs refresh at once and the account is locked out | one at a time, stored before use |

## Delivery

On Track A of the apps spec, on `feature/apps`. Each gets a security review.

| Step | Needs | What | Proof |
|---|---|---|---|
| **A1** | | with the handlers: `does`, creating without a row, `within`, `read` with a table, `query`, `client_credentials`, `jwt`, `session`, several connections, values with line breaks, `mb connections add`, `test`, `check`, `action.person` | each method against a fake service that checks it; a token on another host; a secret with line breaks through all three providers; no secret or token in an answer, a log or a handler |
| **A3** | A2 | with the screens: `current`, `list`, `row`, `options_from`, several rows at once | one row that fails among many; a value changed since it was shown |
| **A5** | A1 | `decide_on`, `policy`, `submit`, `roles: everyone`, `mb actions can` | a policy that would widen does not; a missing column refuses; an action without `policy:` decides as before |
| **A4** | A1 | `script`, `client_certificate`, `aws`, sending a file on, `authorize`, `refresh_token` and its table | a script sees no other connection's secret and cannot change the host, method or path; two runs refreshing at once; a lost answer; a restore |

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

1. **The stack may store a refresh token that changes, encrypted** (S4). It is a third
   exception to rule 7. Recommended, because without it a whole class of services, most
   accounting systems among them, cannot be used from an action.
2. **A project may write its own sign-in script** (S2). It gives project code one
   connection's secrets, as a pipeline has its source's. Recommended: it is what keeps the
   list in S1 from ever being a limit.
