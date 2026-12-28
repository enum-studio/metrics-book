# Apps with their own backend, and the contracts around them, 23 December 2026

A company runs on more than numbers. Someone orders stock, prepares a product
for the shop, approves an invoice. Today each of those tools gets its own
sign-in, its own user list and its own permission screen, far from the numbers
that say what to do.

This spec lets such a tool sit in Metrics Book's side navigation. Its backend
runs wherever its owner runs it. Metrics Book decides who may open it and what
they may do there, and gives it the look, the numbers and a way to tell people
that something waits for them. It also finishes multi-step actions, which were
designed in [Calling outside APIs from an action](../decisions/connections.md)
and never built.

The frame around the pages, and how a project draws its own navigation, are in [Every part of the screen has a contract and a
template](2026-12-23-parts-and-templates.md). Both land on the same branch.
[The overview](2026-12-23-apps-actions-parts-overview.md) says what must stay true and in which order
this is built.

Status: written for the maintainer's review, and changed after a general and a security review
of the design. The [decisions](../decisions/apps.md) say how the built parts were settled. This is
what stands on 25 December 2026.

- **B1, built:** the file, its checks, policies and catalog, `mb apps list` and `show`, the
  permissions in Access, and pausing an app or a connection (D2) in the api, `mb`, Access, the sender
  and the feeds job.
- **B2, built:** the token, the frame and the bridge, `/brand/app.css` (D13), whose names
  `packages/kit/promise.yml` lists, and the table of visits (D3).
- **B3, built:** `@metrics-book/app`, also for an app that draws its pages on its server or has a
  session of its own (D3), the starter, `mb dev up --app`, and `mb apps new`, `verify`, `try` (D15) and
  `preview` (D13), which takes pictures in the themes the project offers, with a browser on the
  developer's machine.
- **Steps 7 to 11, built:** operations and `mb.action`; reads (D7), and asking for a person (D18);
  live columns, figures and views on a page (D17); feeds (D8) with `mb apps feed`; work and people
  (D9, D10) with the messages, the list and the counts; and an app's tools for an assistant (D14).

**Not built:** saved records and files as a result (A2), what [the actions
spec](2026-12-23-what-an-action-can-do.md) lists as not built, a feed page by page and the test
vectors in `mb apps try`, a second signing key, and step 12.

## The design on one page

The rule is the one [drawn blocks](2026-12-20-drawn-blocks-keep-their-block.md)
follow: **the app declares contracts, the core does everything around them, and
the app draws its own screens.** A feature the core adds later reaches every app
without the app changing.

One file, `apps/<name>.yml`, holds an app's contracts:

| Contract | The app declares | The core gives |
|---|---|---|
| **Screens** | name, path, icon, who sees it | the nav entry, address, title, links from pages, and the loading, no-access and not-answering states |
| **Permissions** | what a person can do there, in words, and which roles hold it | who may open it, a signed statement of it to the backend, a place in Access, the preview of what a change gives, an audit row |
| **Actions** | the writes that must be checked and recorded | the check at the click and again before sending, the confirm dialog, the audit row, one signed delivery, a status |
| **Reads** | the metrics it shows | governed answers in the drawn blocks' data contract, with the person's row rules and masks |
| **Live parts** | columns and views it lends to a page | the match by key, the frame, the app's name beside it, and a page that stands without it |
| **Feeds** | the tables it gives back | the load, typed columns, descriptions, policy tags, freshness and lineage |
| **Work** | what can wait for a person | the count in the nav, the inbox entry, email or Slack as each person chose, and its removal when done |
| **Look** | nothing | the project's tokens, fonts and kit classes, in light and dark |

Three ways to act, and when to use each:

| The job | Use | Backend |
|---|---|---|
| Show numbers and decide | a page, or an HTML app | none |
| Decide and send, in one or several steps | an action, with a handler when it takes several calls | none |
| Something that lives on after the click: an order with parts and payments, a product with a status in each shop | an app in this spec | its own |

**The test of the whole design:** could a mid-size online shop rebuild its back
office here, from products and purchasing to accounting and people, with every
signed-in screen inside Metrics Book and only the heavy backends outside? [The
back office test](#the-back-office-test) goes through it.

## What we do not become

- **Not a host.** An app's backend, database, queues and webhooks run where its
  owner runs them. No app container joins our Compose file.
- **Not an app builder.** Records stay what they are: notes, targets and
  follow-ups on something the semantic layer knows. Objects with a life of their
  own belong to an app's database.
- **Not a workflow engine.** Rights that depend on a state (a locked period, a
  published version), approvals and who wins between two systems are the app's
  rules, in the app's backend.
- **Not a marketplace.** A project declares its own apps in git. Nobody installs
  one from a screen.

## Words

- **App**: a tool with its own backend, declared in `apps/<name>.yml`.
- **HTML app**: the file under `semantic/apps/` that exists today, with no
  backend. It keeps its sandbox and its place.
- **Project's own frontend**: a site outside Metrics Book that signs people in
  with OAuth, declared in `access/apps.yml`. It stays as it is. A name is used in
  one of the two places only.
- **My connected apps**, in Settings, keeps its meaning: the assistants and
  frontends a person allowed.

## The app file

```yaml
# apps/purchasing.yml
label: Purchasing
description: Order from suppliers and follow what is on its way.
owner: supply@example.com
contract: trial-1
origin: https://purchasing.example.com     # a deployment may name another (D1)
service_account: purchasing          # in access/service_accounts.yml, for this app alone

permissions:
  see_orders:
    label: See purchase orders
    roles: [viewer]
  edit_orders:
    label: Create and change purchase orders
    roles: [buyer]
    writes: true
  see_cost:
    label: See what suppliers charge
    roles: [buyer, finance_lead]
    sensitive: true
attributes: [markets]                # the assigned row values the app receives

screens:
  orders: {label: Purchase orders, path: /orders, icon: shopping-cart, permission: see_orders}
  suppliers: {label: Suppliers, path: /suppliers, icon: factory, permission: see_orders}
opens:                               # what a page or another app may open here
  order: {path: "/orders/{key}", permission: see_orders}
  new_order: {path: "/orders/new?sku={key}", entity: products.product_sku, permission: edit_orders}

operations:                          # what the backend accepts from an action
  approve_order: {path: /metrics-book/operations/approve_order, object: purchase_order, permission: edit_orders}

# What the app's page may ask the shell for. Nothing is allowed that is not listed.
actions: [approve_order]
records: [product_note]
links: ["products/[product]"]
reads:
    stock:
    permission: see_orders
    rows: products.product_sku
    metrics: [stock_on_hand, average_daily_units_sold]
    filters: [products.category]

# What a page of the project may show live from this app (D17).
provides:
  on_order:
    path: /metrics-book/provides/on_order
    by: products.product_sku
    permission: see_orders
    columns:
      units: {type: integer, label: On order, unit: units}
      expected: {type: date, label: Expected}
views:
  order_timeline: {path: "/views/timeline?sku={key}", entity: products.product_sku, permission: see_orders}

feeds:
  purchase_orders:
    path: /metrics-book/feeds/purchase_orders
    key: order_id
    columns:
      order_id: {type: text, description: The order's number.}
      status: {type: text, description: Where the order is., options: [draft, sent, received]}
      total_excl_vat: {type: decimal, description: The order's total., unit: EUR}
      buyer_email: {type: text, description: Who placed it., policy_tags: [pii]}
      updated_at: {type: timestamp, description: When it last changed.}

work:
  order_to_approve: {label: Orders to approve, screen: orders}
```

`shell.yml` places it, as it places a page. `{app: purchasing}` brings every
screen the reader may open; `{app: purchasing, screen: orders}` brings one.
`goals` is taken by the core's own screen, so no app may have that name. Nor may an
app share a name with a connection, a pipeline or a frontend: they would share the
names of secrets, and a pipeline and a feed would load over each other.

```yaml
groups:
  - name: Supply
    pages:
      - products/stock
      - {app: purchasing}
```

`label`, `owner`, `contract`, `origin`, one permission and one screen are
required. The rest is optional, so the smallest app is a dozen lines.

### D1. `apps/` is reviewed like `access/`

A line in this folder can give a role a right, or send a person's token to a new
address. So:

- `mb init` adds owners for `/apps/`, `/handlers/`, `/actions/` and `/connections/` to the
  project's `CODEOWNERS`. `mb upgrade` adds them only for the folders that hold a file, above
  the rules of the `CODEOWNERS` file GitHub reads ([decision](../decisions/apps.md)).
- `mb check` refuses a project with files in `apps/` or `handlers/` and no owner for
  the folder. The owner of a new folder is one the protected branch already names.
- Both folders join the definition digest, so a deploy knows they changed.

**One file, several deployments.** The file names the production origin. A staging stack
must not frame, sign for or load from that app, so a deployment names its own in
`APP_ORIGINS`, such as `purchasing=https://purchasing.staging.example.com`, and in
`CONNECTION_ORIGINS` for a connection. The api checks them at start by the same rules and
refuses to start on a bad one. The operator sets them beside `PUBLIC_BASE_URL`; no
project file or screen does.

## The permission contract

### D2. Named permissions, in git, held by roles

A permission is something a person can do, in words a manager would use. The
project says which roles hold it. The app never sees a role name, so a project
renames its roles without touching the app, and an app moves to another project
without knowing its roles.

- **Denied unless given.** A permission no role holds is held by nobody. `admin`
  is not exempt, as with actions: a list that should include admins names
  `admin`.
- **A private area stays private by default, not by force.** An administrator does
  not see pay because they are one. Whenever anyone gains a `sensitive`
  permission, the change is recorded and the app's owner is told. Giving one to
  yourself is refused while another administrator could do it ("A sensitive permission",
  below).
- **A screen needs a permission,** and so does each `opens` entry. A person who
  holds none of an app's permissions does not see it: it is absent from the
  navigation, not greyed out, and its address answers like an unknown one.
- **`writes: true`** marks a permission that changes something, and
  **`sensitive: true`** one that shows what most colleagues should not see.
  Access shows both words, and the change preview names them first.
- **A finer rule is a Cerbos policy of the project's own,** named with `policy:`
  ([what an action can do](2026-12-23-what-an-action-can-do.md), R2). It lies with the
  actions' policies, `access/policies/actions/<name>.yaml`, and is asked `submit` after
  `hold`. Both must say yes, so it only narrows the roles. It hears the person, their
  assigned values and the permission: `app`, `permission`, `roles`, `writes` and
  `sensitive`. No field, row, email or door. A missing file or a missing value refuses.
- **Teams and single people** need nothing new. Roles already come from teams,
  sign-in rules and direct assignments, and Access shows where each came from.

**A sensitive permission.** The database decides, in the transaction of the change, on what
each person can do before and after it. So a team's group, a sign-in rule, an edited rule and an
invitation are caught as a direct assignment is.

- **What the database goes by.** It cannot ask Cerbos, so the api tells it which roles give each
  sensitive permission: at start, and again with every access change but a suspension and a revoke,
  before the change is made. Every role under the permission's `roles:` is one of them.
  That reading is the one Access shows, with the roles of the change and the values of every live
  rule asked as well. A role that gives the permission to some of its holders, or only with another
  role, counts as giving it, and any other change of such a person's roles or values counts as a
  gain. So the owner can hear of somebody whom a rule still refuses, which is better than not
  hearing of somebody it allows ([what it can miss](../decisions/apps.md)).
- **What a gain is.** The person did not have it at the last change, and has it now. Each gain has
  one audit row, `access_sensitive_gain`, with the person, the permission, the roles, the cause and
  who was told. The cause is an access change, a sign-in, or a deployed file or policy. Taking it
  away and giving it again is a new gain, and so is ending a suspension.
- **Who is told.** The person whose account has the address under `owner`, with one inbox notice
  for each permission and change, however many people gained it. It names up to 20 people by display
  name, and who made the change. It goes to the inbox alone: no email and no Slack message.
  Where nobody with that address can sign in, nobody is told: the audit row says so, the
  change answers with a warning, and the preview says it before.
- **Giving it to yourself** is refused with `access.sensitive_self`, which names who could do it.
  It is what a change gives the person who makes it, in the browser or with `mb` under
  `access:write`. A rule for one's own address or domain through another sign-in provider is
  refused too, since it is one sign-in away. Here Cerbos decides: the api asks what the person really
  holds before and after the change, and the database refuses what is new. So who holds one
  may change, narrow and revoke the rule it comes from. A change that only takes away passes also
  where every other administrator would gain one by it as well, since nobody else could then make it.
- **Another administrator could do it** means another person who, before the change, holds `admin`
  through a live assignment, is not suspended, and has an account, which only a sign-in makes. One
  who signs in with a password must have one set. Whether they are signed in now does not matter,
  and neither does the way they would do it. An open invitation, a service account and a local claim
  are no such person. Somebody viewing as another person changes no access, so it counts for
  neither. An account whose sign-in provider was taken out of the project still counts until it is
  suspended or loses `admin`.
- **After a suspension** a change passes that would have been refused had an administrator not been
  suspended in the last 24 hours, so that nobody who is left alone is locked out. It is not
  quiet: the audit rows of its gains hold who was suspended, the owner's notice ends "X and Y were
  suspended shortly before.", with at most 20 display names, and the preview says it beforehand.
  Only who could otherwise have done it counts, as below. The database reads the time of the
  suspension from the audit, its only record, through one function that answers nothing else. A rule that
  waits for a sign-in gives nothing yet: the preview says it, the notice after the sign-in does not.
- **What it does not stop.** An administrator can suspend the others and then give it to
  themselves, take `admin` from them first, or join a group at the identity provider that a rule
  already names. Where a
  project's rules can take a role's permission away, they can also hold everyone back with a
  rule, give themselves and another administrator the role, and revoke the rule: that revoke
  gives to every administrator, so it passes. None of these is silent: all are recorded and
  the owner is told.
- **Before the change,** `POST /api/v1/admin/access/changes/preview` and `--preview` on the commands of
  `mb access` say who gains and loses which roles, what each person can then do in the apps,
  sensitive ones first, who is told, whether it would be refused and who could do it, and whether
  only a suspension lets it pass.
  Access asks it when a change is confirmed. One that gives a sensitive permission is shown
  and asked about first, and a refused one says who can make it. Removing
  a rule and suspending never ask. Unticking a role is an edit of its rule, so it is asked about
  like any other. The question is a second step of the form's own dialog, with the way back to
  what was typed. Where the preview fails in a project with a sensitive permission, Access says so
  and changes nothing.

**Pausing.** A person who manages access can pause an app or a connection at once, in
Access or with `mb` under an `access:write` login, with an audit row. Resuming is the same
kind of change, and an agent does neither unless a person tells it to (rule 14). The table
`paused` holds it by name, since apps and connections share one set of names, and the token
route, live parts, work, reads, feeds and the sender all read it. It is in the backups, so a
restore keeps the pauses of the backup; one made later has to be made again. Git
still says what exists: pausing changes no definition.

A pause takes an optional reason: one line of plain text, at most 200 characters, which the
table refuses otherwise. It is in the audit row, and only those who can read Access or the audit log see it.
They also read who paused it, by name and address, how many sends still pending a pause ends
as not sent, and for a connection the host its file points at and the actions that go through
it. Access shows this on a tab Apps, where the project has an app or a connection: who owns
each app, what people can do in it and which roles may, with how many people hold each. Cerbos is
asked about every role the workspace knows, as when a token is signed, so a rule of the project's
own that refuses or allows a role shows. Where only some holders of a role may, Access says so
instead of a number ([what it can miss](../decisions/apps.md)). A person who only reads access sees the tab without its buttons. The web app asks
before a pause and says what stops; to resume takes one press.
Whoever else may open the app reads in the navigation who made the pause, by display name
or as an administrator, and since when, and a refused action tells a person the name: never
an address and never the reason. `apps.paused` names nobody, and no name reaches the app, a
service account or a script in a frame.

- **A paused app** gives nobody a token (`apps.paused`), which stops its live parts and views
  too. Who may not open it still gets the answer of an unknown app. The navigation says
  `paused: {by, at}`: the entry stays with the word Paused, and its place says who paused it and
  when, with no frame. That place asks each minute whether the app was resumed. Its service account is refused at the work, people and read routes, its work
  is neither listed, counted nor mailed, and the feeds job does not call it and keeps the last
  good load. An action on it takes no new press, dry run or release (`actions.paused`, which
  names the app by its label), and a send already queued for it ends as not sent with the
  reason `paused`, as for a connection. Nothing is deleted.
- **A paused connection** takes no new press, dry run or release (`actions.paused`), also where
  it is only one of several a handler may call. A send already queued ends as not sent with the
  reason `paused` when the database is asked to hand it over, so a sender that does not look
  cannot send it, and what it held of a running total is given back. It can be pressed again
  once the connection is resumed. One already on its way is followed to its end.

Cerbos decides. Three resource kinds join the shipped policies: `app` (`open`),
`app_permission` (`hold`) and `app_service` (`set_work`,
`list_people`, `read`), the last for the app's own service account. A project without the new policy files denies
every app, and `mb check` says to run `mb access policies sync`.

### D3. The app gets a short, signed statement of the person

The app's page asks the shell for a token each time it calls its backend. The
shell asks `POST /api/v1/apps/{name}/token` with the person's session. The api
decides through Cerbos and signs:

```json
{
  "iss": "https://metrics.example.com",
  "aud": "https://purchasing.example.com",
  "contract": "trial-1",
  "use": "app",
  "sub": "the person's stable id",
  "email": "buyer@example.com",
  "name": "Example Buyer",
  "permissions": ["see_orders", "edit_orders"],
  "attributes": {"markets": ["DK", "SE"]},
  "visit": "one id for this opening of the app",
  "iat": 1798012800, "exp": 1798012860, "jti": "one id for this token"
}
```

- **It lives 60 seconds,** as Shopify's embedded apps' tokens do. Taking a role
  away reaches the app within that minute, plus a clock leeway of at most 30
  seconds. That is what the app's own code reads from the claims.
- **What Metrics Book answers follows at once.** Every read looks the person's
  roles, values and ban up again and asks Cerbos, so a token made before a role
  was taken away reads nothing that role gave. Signing out does not end a token
  already made: a server holding it can read with it for at most 65 seconds
  from when it was made, what the person may see at that moment. A role from an
  identity provider's group is as fresh as the person's last sign-in, as it is
  for their session.
- **It is not one of our access tokens.** Its header type is `mb-app+jwt` and its
  audience is the app's origin. `/api/v1` and `/api/mcp` take only `at+jwt` tokens
  made for them, so they refuse it, and an app refuses another app's.
- **Signed with the token issuer's EdDSA key** and checked with the public keys
  at `/api/auth/jwks`, which are served today. No new secret, and no shared one.
- **Bound to what is on the screen.** The request names the person and the origin
  the shell is showing, or the live part a page is asking for (D17). The api refuses when either has changed, so a tab left open
  cannot hand a new person's token to the last person's frame, or a token to an
  origin the project has left.
- **Only a person's own browser session gets one.** A service account, an
  assistant, a visitor on an open demo and an administrator viewing as someone
  else get no token. The last three are refused on every `/api/v1/apps/` route; the
  app's own service account has the read, work and people routes alone. While viewing as someone the
  frame is not loaded at all, since it would open that person's private data. The one
  exception is an open demo with an app whose permission says `guests: true`: a visitor
  gets a statement of a guest, with `use` as `guest`, an id for a day and no email. An app
  refuses it unless it says that it takes guests. A guest can also press an action on an operation
  with such a permission, within caps, and the signed call says `guest: true` of its person
  (`docs/decisions/auth.md`, "Give a visitor of the demo an id of their own in an app").
- **No cookies needed.** Safari blocks and Firefox isolates another site's
  cookies in a frame, so the contract does not rest on them.
- **An existing app may trade the token for its own session.** The cookie of the app's own
  host is the newest token itself: `__Host-`, `HttpOnly`, `Secure`, `SameSite=None` and
  `Partitioned`. Each trade replaces it, so what a person may do comes from the newest token
  alone, never from rights the app kept from before. The session ends when none has arrived for
  2 minutes, which is how long taking a role away can take in such an app. The SDK does this,
  with no secret and no store in the app, no route of ours and nothing new signed.
  - **The page trades a new token every 45 seconds** while it is open and somebody looks at it
    or uses it. The cookie is taken for 90 seconds after its token was made, by the app server's
    clock, as the token in a header is. With a clock that is 30 seconds behind that is the 2
    minutes. The browser drops it then at the latest.
  - **We sign one only while the person's session is live,** they are not suspended and they hold
    `open`. The first refusal makes the page drop the cookie. A fault, such as the api not
    answering, does not, and changes nothing of the 2 minutes.
  - **Signing out tells the open apps first,** in every tab, and so does an app that is paused or
    taken away before its frame goes. The session then ends at once.
  - **What Metrics Book answers a server still takes a token of the last minute alone,** 65 seconds
    at most. A backend asks for a person's numbers in a call that brought a new token.
  - **A change by cookie is taken with the app's own `Origin` alone,** since a page of a sibling
    host can make a browser send the cookie. Everything but GET and HEAD is a change, an upgrade to a
    web socket too, and one without an `Origin` is refused.
  - **A cookie is taken only where the token would be:** the same audience, stack and `use: app`.
    The token of a part never becomes one. A token in the header always wins, and a request with the
    two of different people is refused.
  - **Some browsers keep no cookie in a frame.** The page finds out by asking its server, and then
    goes on sending the token.
  - **Someone else may sign in while the last person's cookie lives.** The server writes into the
    page whom it drew it for. The page compares that with whom the shell's token names, and is
    loaded again once where they differ, before it shows anything. A page drawn for nobody is
    loaded again the same way, since its server knows the person only from then on.
  - **A view of an app on a page starts none.** Its token is for that one part.

The api writes one `audit_event` when a person opens an app and another when their
permissions change during the visit. The table `app_visit` holds the visit, its session and a
digest of its permissions for a day, so it is not one row a minute. The same visit from another
session, or a day after it was opened, is another opening. A part or a view of an
app counts as an opening of its own. The visit and its audit row are written in one
transaction before the token is signed, and nothing is signed when that fails.

### D4. The app's backend enforces, and we make that easy to get right

A framed page cannot be trusted to enforce anything, so the backend checks the
token on every request. We cannot see inside that backend. We can remove the
reasons it goes wrong:

- **`@metrics-book/app`**, on npm beside the client once a maintainer has published it:
  `person(request)` verifies the token and returns the person, and `need(person, "edit_orders")` refuses with one
  standard answer that the shell shows as "You can't do this in Purchasing. Ask an
  administrator for: Create and change purchase orders." The page passes the refused
  permission's name to `mb.missing`, and the shell takes every word from the app's file.
- **Test vectors** in the package: valid, expired, wrong audience, wrong type,
  wrong key, `alg: none`, a missing claim. A backend in another language runs the
  same file. The docs show Python in full.
- **A manifest.** The app serves `/.well-known/metrics-book.json` with the contract
  version, the permissions, operations and feeds it knows, and one `protected` address
  that needs a token. `mb apps verify`
  compares it with git, so a permission the app checks and nobody was given, or
  one the project gives and the app ignores, is found before a person finds it.
- **Rows are the backend's to filter.** The token carries the attributes the file
  asks for. "Only my own", "my direct reports" and "only this project's members"
  come from the app's own data.

**What the audit shows.** Metrics Book records who opened the app, with which
permissions, and every action that passes through it. What a person does inside
the app is in the app's own log. The docs and the app's page in Settings say so.

## The action contract

### D5. A write that matters goes through an action

An app may write through its own API with a token. For a write that spends money,
cannot be undone or an auditor will ask about, it declares an operation, and the
project an action on it:

```yaml
# actions/approve_order.yml
label: Approve purchase order
target: {app: purchasing, operation: approve_order}
fields: [{name: comment, type: text, max: 500}]
confirm: true
```

- **The object is the app's.** Its operation names an `object`, not an `entity` of
  the semantic layer: an order made a minute ago is not in the warehouse yet. Cerbos
  decides the permission. The backend decides whether this person may touch this
  order, with the attributes it is given. This is its own path through the api and the
  database, chosen by the `app` target. An action with any other target
  keeps its `entity` and row check, or says why it has none
  ([what an action can do](2026-12-23-what-an-action-can-do.md), C1). The file of one with an app
  target has no `entity`, `from_row:`, `uses:`, handler or `decide_on.row`. The object's key is always asked for.
- **A table's row may offer it** where the object is also a row of ours. The operation then says
  so in the app's file, with an optional `entity`, a model's unique key, and `unmask`, as an
  `opens` entry does. Without `entity` the operation is for the app's own page and `mb actions run`,
  as before. With it:
  - **Only a table whose `rows` are that entity** may list the action. `mb check` and `mb build`
    refuse the rest with both names (`pages.app_action`): another entity, a list of rows, a drawn
    table, a `custom` block and an HTML report. The refusal says where it does work.
  - **Every press is held to the person's rows,** as an entity action of a connection is, whoever
    asks: the api cannot tell where a key came from, so this holds on the app's own page too.
  - **The key leaves only in the clear.** Each tag its column carries now stands under `unmask`
    and the person may see it, asked before the row so that the answer tells nothing of one.
    Otherwise the row says why it has no button, and the press is refused (`actions.key_held`),
    also when a send that waited is asked about again. An empty key has no button.
  - **No right for each row.** The permission and its `policy:` decide, asked once for the list
    and again at the press. The app's backend decides for each object, such as refusing an order
    that is already closed.
  - **Bound to what was shown.** The press carries the app's `version` from the menu it was drawn
    with, and the api refuses one that is no longer that person's (`actions.app_changed`), with a
    sentence that says to reload. A caller with no menu sends none. The app's own page sends none
    yet: its frame ends when the version changes, and the shell reads the menu before each send.
  - **A paused app** has words in place of the button, and a panel that stood open sends nothing.
  - It uses the panel every action has, which says "Goes to Purchasing" and always asks once more.
  - **Fields may start from the row.** A table says which column each field starts from, `fill:
    {approve_order: {comment: owner}}`, by action, field and a column as `columns` names it.
    Nothing is matched by name. The person sees each value and may change it. The api takes what
    was posted, as for a typed field, and is not told that a value came from a row.
    - An action with a handler that a row offers takes `fill` too, with the same rules for
      columns and values, but no tagged column, whatever the action's `unmask` says
      (`fill_tags` in `row_fill.py`, `fillTags` in `part-keys.ts`). A filled value is kept
      with the send and in backups for good, where a value under `from_row` (D6) is deleted
      when the send ends, so a tagged column is listed there. An action that sends one
      operation or writes a record has no `fill`.
    - Where the person changes a filled value, the panel says so under the field, from what it
      started as to what stands there, `100 to 120`, with numbers compared as numbers and
      written unrounded: as the table writes a column with a number format, and by their
      digits where that format would round them. It says nothing once the value is changed
      back.
    - `mb check` and `mb build` refuse, with the fix (`pages.app_action`): an action not in
      `actions`, neither on an app's operation nor with a handler, or one no row can offer
      (`does: create`, `does: read` without `entity`, an app's operation without `entity`);
      a field the action does not declare, or a `bool`;
      a column that is not one plain metric or dimension column of the table (a live, change or
      record column, one limited by `where`, the row's key, or a name that stands twice); a
      column that segments give several values for one row; and a `number` field fed by a
      column that is not numeric. A table with a breakdown offers no action at all.
    - A column masked or withheld for this person, or empty on the row, leaves its field empty,
      never with the masked value. So does a value a `choice` field does not list, or a `date`
      field's value that is not a plain date. A number stands as the row holds it, so a
      percentage fills as its ratio, and a `number` field stays empty where `Number()` would
      round the value.
    - For an app's operation a tagged column, dimension or metric, needs `unmask`: every tag
      it carries under the operation's list, as for the key. The value is then kept with the
      send and in backups. `mb check` and `mb build` refuse the column
      otherwise. The page's answer asks again with the tags the column carries now and whether
      this person sees them in the clear, and leaves the field out of `fill` where not, or
      where it cannot tell. In a project with policy tags a metric cannot be told between a
      served run and the catalog's sync of it, so it is left out for that time.
    - The values are taken when the panel opens. A later read of the table changes nothing.
    - The panel does not say when the row was read. The page cannot learn of every load or
      rebuild after it: a publish is recorded under the time it began, and an open page does
      not ask again.
    - Without `fill`, the row gives its key alone. Assistants follow with D14.
- **A connection's action sends the row's key,** which the api reads as a value of the primary
  key of the entity's model (`actionKeyDimension`), whichever dimension `entity` names. A table
  lists one that has an `entity` only where its key is that primary key: `rows` is one
  dimension of the model, and the primary key itself where the table is keyed by `rows` (a
  link by another name, a breakdown, a name without its model). A model with no primary key
  needs `rows` that are the `entity`. The table draws no button where the key is masked or
  withheld; a direct api call is not refused for that.
- **The permission is the operation's own,** named in the app's file. The action has no
  `roles:`, so a second action cannot open the same operation to more people. Cerbos is
  asked `app_permission: hold` where it is asked `run` for another action, in every place
  that decides or lists one, so a policy that lets everyone `run` opens none. The
  permission's own `policy:` is asked there too. `decide_on` with
  typed fields and a `policy:` then work as for any action, so "approve up to 1,000" is a
  rule here too.
- **Only a person runs one.** The api refuses a service account in code, a dry run too,
  whatever the policies say, and the sender refuses such a send again.
- **Checked twice.** At the click, through Cerbos. Again when the send is taken:
  the
  database refuses it if the person is suspended, no longer holds a role they asked
  with, has other assigned values by then, or has ended the sign-in they asked with. The send also names a digest of what git declares of the
  operation: app, name, path, permission, contract, origin, attributes, `entity` and `unmask`, and the
  permission's roles, `writes`, `sensitive` and `policy`. When a deployment
  has changed one of them, nothing is sent. A send that waits longer than ten minutes expires.
- **The request is signed** by the Standard Webhooks scheme, which connections
  support today, with `CONNECTION__PURCHASING__SIGNING_KEY`. Each environment has
  its own key. The signed body carries the contract version, our address, the app's
  origin, the operation, its permission, the send's id, the person's id, the
  object's key, the fields, and the assigned values the app's file lists. It carries no
  email: the id says who it is, and the app has the address from the token of D3. The SDK checks every one, so a request taken from one
  operation or environment is refused at another.
- **A repeat changes nothing.** The SDK takes a store for the ids it has handled and
  writes the id in the same transaction as the change. A repeat gets the first
  answer back. The starter shows it on SQLite.
- The app's screen, `mb actions run` and an assistant (D14) all use the same
  action, and so does a table's row, above. A table's row can also open the app (D8),
  which runs nothing.

A deployed backend must be reachable over public `https`: the sender refuses
private addresses, and that rule stays.

### D6. Actions that take several calls

[Calling outside APIs from an action](../decisions/connections.md) is built as
decided there: a handler in Python, `GET`, typed results and files, saved
records, action tests, and two processes so that the handler never holds a
secret. This spec adds what trying real integrations showed was missing.

- **Any service can be signed in to.** Shopify has allowed no new admin-made apps with a
  permanent token since January 2026, and many services never had one. [What an action can
  do](2026-12-23-what-an-action-can-do.md) gives the common methods a
  name, leaves the rest to a short script, and lets one action use several services.
- **Named steps.** Built. An action lists `steps: [Create the product, Add the pictures,
  Publish]` and the handler says which one it is on, with `action.step("Add the pictures")`.
  The person sees what is finished and what is running, in the panel and on Sent, and a run
  that did not do all of it says the last step that finished. The names come from git: only
  a step's place in the list leaves the handler, so no word of a destination
  reaches the screen by this route. [How it is built](../decisions/connections.md).
- **Look again later.** Built. `return action.again(after=30, state={...})` ends the run, and the
  handler is run again after so many seconds with `action.state`. The action's file allows it
  with `waits`: the shortest pause, how often, and how long in all, an hour at most. The person
  sees the step, "Looks again at 14:20" and that they can close the panel. No process waits. A wake is
  taken once: a run that dies after it reads as unknown and is not repeated. A deployment that
  changes the action, a pause and lost access each end it at its next look, with the reason under
  "Only part of it was done" or "Nothing was done". The limits and what a send holds of a total are
  those of the whole job. [How it is built](../decisions/connections.md).
- **Continue after a failure.** Built. `action.fail(message, resume=True, state={...})` keeps the
  handler's state for 24 hours and gives the person a Continue button, in the panel and on Sent,
  unless nothing was done: starting again is then the same.
  It says what is done already, in the words of the steps. Continuing
  is a new send with its own check, audit row and grant. It works once, for the same
  person, on the same version of the handler, with the same values, and reads the row again: what
  changed since is shown and confirmed. Over an app's page the button is in our panel, and the page
  is told nothing of it.
  [How it is built](../decisions/connections.md).
- **One id for the whole chain.** Built. `action.chain_id` stays the same through waiting and
  continuing, so it is the key to send to a service that supports one. A run that dies in the middle of a call, or in which a call that writes got no
  answer, offers no Continue: nobody knows whether the call landed, so the core
  refuses `resume` there whatever the handler asks. The person sees the last step that finished, and a handler should
  look before it creates.
- **The row's own columns.** Built. `from_row: [products.product_name]` gives the handler
  those columns of the row, read at the click through the person's own governed
  query. If the person may change it, it is a field; if it must be what our data says, the api reads it.
  The person is shown every value and confirms them, since they leave the stack: in the panel
  under "Also sent from this row", with the time they were read. The panel swaps no value by
  itself. Where the row changed, the press sends nothing, and the panel shows each old value beside
  the new one and asks again. A press from an app's frame, an HTML report or a `custom` block shows
  them in the shell's own dialog, the one that asks about the action, and the page that asked is
  told none. One they see
  masked refuses the press, and a tagged one needs `unmask: [<tag>]`, which no action an app
  lists may have. [How it is built](../decisions/connections.md).
- **The row by its name.** Built. Every dialog that asks for an action says what it is for, the
  name first and the key beside it, so a person can tell that it is what the app's page showed.
  The panel heads with the name alone and puts the key on the line below, after the label of
  the key's own column (`SKU LT-9482`), or `Number` where the column has none.
  The api reads the name as the person, from the `label:` the project's pages already have for
  those rows, also for an app's operation with an `entity`. The press is bound to it as to the
  row's values, by the same digest. The page that asked is told no name. An object the app made
  since the last load has no row yet: the action goes on with the key, and says that it is not in
  our data yet, so the person checks the number. Where a row rule is on the entity's data, or the
  action needs the row, the key is not found, in the words for a row that is not theirs.
  [How it is built](../decisions/connections.md).
- **Access is read again** each time a waiting run wakes, as when a send is taken. Built: also the
  sign-in, the pauses, the action's policy with the row of that moment, and whether each column of
  the row may still leave.
- **A body that says no.** A GraphQL API answers 200 to a request it refused. The
  handler reads the body and decides. An action without a handler has no way to,
  so the docs say to write one for GraphQL.
- **What is kept, and where.** Row columns, state, results and files live in a table
  of their own that no backup holds. Row columns and state go when the send ends, results
  and files after 24 hours. Of a send that can be continued the row columns and the state stay
  until it is, for 24 hours at most.

A handler can pass on a picture's public address, or a file that came from another call.
A file the person picks themselves is an app's job.

## The data contract

### D7. Reads: the app shows governed numbers without holding a key

`mb.read("stock", {keys: ["A-1", "A-2"]})` in the app's page returns the declared
read as a drawn table holds it: values with their short and full
text, the metric's name, unit and direction, what is withheld and masked, and how fresh it
is. `for` says whose numbers these are. The shell asks `POST /api/v1/apps/{name}/reads/{read}` with the person's
session, so row rules, masks, the audit row and the cache are the page read's own.

- The app sends keys, values for the filters the read declares, and a period. It
  never sends AQL.
- **`unmask:` never shows more than the person may see.** These numbers reach the
  app's origin, so a tagged column arrives masked even for a person who may see it.
  With `unmask: [tag]` in the file, which is reviewed, the person's own right
  decides. The same holds for the columns an action reads, and for the service
  account. A masked column cannot be a key, a filter or a sort either, since the rows
  that come back would tell its value. `mb.records` follows the same rules and limits.
- **A read has limits:** 200 keys, 1,000 rows and 30 queries a person an app a minute,
  one a dataset a read, beside the person's query rate, so an app that is taken over cannot copy the warehouse through the one
  person who may see most. The numbers are settings with those defaults.
- `mb check` holds each read to a table's rules: its metrics, dimensions and tags exist,
  each metric is named once and each metric's dataset holds the rows and filters. So a
  renamed metric fails the project's check and not the app's screen. Lineage gains the app,
  so a metric's page says "Used by Purchasing" to who may open it.
- The backend may ask the same route, as its own service account or for the person (D18). A
  backend must do this for a number it acts on, since what the browser hands it can be
  changed.

### D8. Feeds: what happens in the app becomes data

An app that keeps its data to itself cannot answer whether the decision was right.
A feed is a table the app gives back:

- **One small protocol.** `GET <path>?after=<token>` answers `{"contract": "trial-1",
  "rows": [...], "after": "<token>", "more": false}`. The token is the app's own, we store the
  last one and never read it. A time would lose rows: two saved in the same moment, or one
  that commits late. A deleted row comes with `"_deleted": true`. A decimal is a string, so
  money never passes through a float. The SDK has a helper for it on a change number.
- **The whole table again.** Without `after`, the app sends everything, and rows that did not
  come are removed. The project says how often (`full: weekly` when left out), so a deletion
  an app forgot to report does not stay.
- **Always with a credential.** The request carries `SOURCES__PURCHASING__TOKEN` as a
  Bearer token, apart from the signing key. `mb check` refuses a feed whose secret is
  not in `secrets.yml`, and the SDK's helper answers nothing without it.
- **An app never holds up the numbers.** Feeds are a job of their own, `feeds`, each hour and
  never part of the chain, with 5 minutes for each app. Reading an app holds no build lock;
  only the load of rows already read does. The chain does not wait for one: it
  builds from the last good load, and freshness says how old that is. A feed that never
  loaded has an empty table, so a model on it builds.
- **No pipeline to write.** Our guarded reader asks the app and hands dlt the rows; dlt makes
  no request. It calls the declared origin alone, over `https`, at a public
  address, with no redirect, a cap on pages and bytes, and no answer in the logs. dlt loads
  every declared feed into `raw_<app>`, merged on `key`.
- **Types are held.** Our reader compares every value with the declared type before dlt
  sees the row, since dlt would make it fit. A value of another type, or a declared column
  that a row leaves out, fails that feed and keeps the last good table: an empty value is
  `null`. A column nobody declared is left out and named in the run.
- **It starts over when it must.** The whole table is read again when the feed's path, key or
  columns changed, when the app's origin changed, and when the warehouse is not where the
  last load left it, as after a restore.
- **From a feed to a metric.** `mb apps feed purchasing --domain supply` writes the staging
  model, a mart and a dataset from the declaration, with descriptions and tags. The domain
  decides who reads the numbers, so it is asked for and never guessed. The one metric counts
  the rows, since a declaration does not say which column adds up. An agent
  shapes them from there. Once the dataset exists, its key can be an `entity` in
  `opens`, and a table's row opens the order: `open: {app: purchasing, name: order}`
  on the table, whose `rows` are the entry's `entity`. The row's name is a link for who
  holds the entry's `permission`, with the key as one segment of its path. A masked or
  empty key, a paused app, a drawing and a printed, PDF or preview view have none. A
  tagged key column needs `unmask:` on the entry (D7), and the page's answer holds the
  column to the tags it carries now, as for a part's `by` (D17). `mb check` refuses an
  entry that does not exist or opens another entity, a path without `{key}`, `open`
  beside `link`, `filter`, `draw` or a list of rows, and an HTML report that writes it.
- **Secrecy is declared with the column.** `policy_tags` follow it into the
  warehouse. `mb check` asks for a tag, or `policy_tags: []`, on a text column
  whose name reads like personal data (`email`, `phone`, `address`, `name`).

The app's screen shows its own live state. The warehouse is one chain run behind,
as published records are.

### D9. Work: tell the app's people that something waits

Half of what makes a back office useful is that it tells you what is yours to do. An
app should not build counts, notifications and preferences again.

The backend, as its service account, sets a piece of work by its own key:

```http
PUT /api/v1/apps/purchasing/work/order_to_approve/PO-1042
{"for": {"permission": "edit_orders", "where": {"markets": ["DK"]}},
 "title": "PO-1042 to Example Supplier",
 "open": {"name": "order", "key": "PO-1042"}, "due": "2027-01-04"}
```

`DELETE` on the same address ends it, and answers the same for a key that is not open.
The app's own account alone may call either. The list and the counts are worked out when a
person looks (`GET /api/v1/me/work`), so no row is kept for each person. From that the core draws the count beside
the screen, an inbox entry that opens the right place, the email or Slack message
in each person's own settings, and its removal everywhere when it is done.

- **`for`** is up to 50 people by id, or everyone who holds a permission. `where`
  narrows that to people whose assigned values match, so a title about one market
  does not reach another. A person with no value for it does not match, and `where`
  takes only attributes the app's file lists, all together at most 2 KiB. The core works it out when it shows it: someone who joins
  the team sees what waits, and someone who left does not.
- **`open`** names one of the app's own entries, never an address.
- **The title** is plain text, at most 140 characters, without `://` or `www.`, written into a
  mail so that no client links a domain in it (and into Slack with linking off), always beside
  the app's name,
  and is shown, counted and sent only to a person who holds the permission
  of the entry it opens and the permission of the screen its `work` entry names.
- **Limits:** 10,000 open pieces of work for an app, and 20 messages a day to one
  person from one app and 2,000 to all its people together, counted across pieces that were
  ended and set again. Past that the count still moves and no message goes out. All three
  are settings.
- **A message** goes out once, when a piece is new, to the people it is for at that moment who
  have email or Slack on for it, under the rule `work:<app>/<work>` in their settings. An update sends none,
  and ends what still waits for a person the piece is no longer for. In a digest work stands
  after alerts and questions, so it takes no place from them.
  It is decided again when it leaves: a piece that ended or is no longer theirs is not sent. It is
  not an inbox entry of its own, since the list holds the work. One piece is one message of the
  20, on the UTC day it was set, also when it goes by both email and Slack.
- The answer does not say whether a named person exists.
- A piece that ended is kept for 30 days, then removed.

### D10. People: who can this be given to

An app that assigns work needs names, some of people who never opened it. `GET
/api/v1/apps/{name}/people?permission=edit_orders`, asked by the app's service
account, answers the id, name and permissions of those who hold that
permission in this app, and nobody else. It lists people who have signed in to
Metrics Book at least once, since an invited person has no id yet. A person who
loses access is gone within a minute, which is how long an answer is kept. There
is no user list to copy or keep in step.

**No address is in it, not even when asked for.** An app needs a name to show and an id to
name in a piece of work, and Metrics Book sends the messages itself. A list of
addresses would leave with an app that is taken over, for people who never opened
it. A person with no name of their own, or whose sign-in gave their address as the
name, is `Unnamed person`. An address reaches an app only in the token of the
person who opened it (D3).

`complete: false` says that more than 1,000 people have access to this deployment, so
some were not looked at. Those with a role the app's file names are looked at first.

Only the account named in the app's file may call this and the work routes, and an account serves one app. These
routes and the token's have request limits of their own.

## Pages that need both

### D17. A page can combine the semantic layer and an outside backend

A buyer looks at stock and sales, which are metrics, beside what is on order right now,
which only the purchasing system knows. One screen should hold both, whichever side it
starts from:

| Start from | Outside data or numbers come in as | Use it when |
|---|---|---|
| An app's screen | `mb.read` (D7): governed numbers in the app's own page | the work is the app's, and numbers help |
| A page of the project | **columns** in a table, a tile or a drawing | the numbers lead, and a few live facts belong beside them |
| A page of the project | **a view**: a piece of the app's own screen as a block | the app's part has its own form or drawing |
| Either | a feed (D8): the app's data as a dataset | it needs history, filters, totals or alerts, and one run behind is fine |

```yaml
# pages/purchasing/reorder.yml, in a section's blocks
- table:
    rows: products.product_sku
    columns:
      - {metric: stock_on_hand}
      - {metric: average_daily_units_sold}
      - {from: purchasing.on_order, column: units}
      - {from: purchasing.on_order, column: expected}
- app: {view: purchasing.order_timeline, height: 400}
```

- **Served: a table's columns, a tile and views.** A drawn table takes columns as any
  table does. A `from` in a chart or a header, in drawn tiles and in a table that splits
  its rows is refused as not served yet. A table also keeps a metric column of its own,
  and a tile block a metric tile.
- **How columns arrive.** The table is read first, as today. The page then asks the app's
  backend for the keys of the rows it shows, at most 200 at a time, and puts the answer beside
  each row. The numbers never wait for the app. The browser asks, so the api still calls
  nobody.
- **With a token for that one thing.** Opening an app gives its page all the person's
  permissions there. Looking at a page does not: the token holds the permission of that
  live part alone, and its `use` is `part:on_order` and not `app`. A backend cannot ask for
  numbers with it (D18).
- **The app's backend must allow our address** to ask from a browser: our exact origin, the
  check a browser makes first, and the `Authorization` header, never a cookie. The SDK does
  it, and `mb apps verify` tests it.
- **Matched by the row's key,** which `by` names. `mb check` refuses a column on a table whose
  rows are something else. Without `by`, it is one figure for a tile. On an entity's page a
  tile can take the open entity's key.
- **Not for sorting, searching or filtering.** Only the rows on the screen have been asked
  about, so the order would be wrong. A feed does that.
- **A drawing gets both in one object.** With `draw:`, the live columns stand in the block's
  data beside the metrics, for the rows it was given, up to 200, with the same text, names and
  units, and a mark that says where they came from. A script fetches nothing itself.
- **The two are never mistaken for each other.** An app's columns stand together at the right
  of the table in one tinted band, with a row of its own over their headings: a dot, the
  app's name, "live" and the time it answered, and Refresh at the far end. Two apps are two
  bands. A tile has that line where a metric has its comparison, and a view has the app's
  name beside its title. A live value has no metric card, no total and no comparison, since
  nobody has defined those. To get them, give it back as a feed.
- **What the cells say.** While the app is asked they hold grey bars of the value's own
  width, so nothing moves. "None" stands only where the app answered that there is nothing
  (a `null`). Where it said nothing of the row, left the column out of it or answered an empty
  text, the cell is empty. A date is written as words, `29 Dec`, with its year when it is
  far off, and a timestamp in the reader's own time.
- **Parts a project can restyle.** `[data-mb-live]` is `source` (the app's line), `band`,
  `cell` or `tile` (`mb help styles`).
- **A view is the app's page in a block,** in the frame of D11 with the bridge of D12. It gets
  the open entity's key, and the page's period and filters when it lists them in `takes`.
  `height` on the block is what it opens at, 120 to 800 and 400 when left out, and the app
  may then ask for 60 to 800. It loads when the person scrolls near it. A page holds at most
  three.
- **A view's page gets less of the bridge.** Its token is for one part, so it gets no
  `mb.read`, `mb.records` or action: those are refused as `not_available`. It gets the
  token, `mb.can` for the view's permission, `mb.height`, `mb.notice` and `mb.open` for the
  app's listed links.
- **One name, one part.** A name stands under `provides` or under `views` of an app, not
  both, since both sign `use: part:<name>`.
- **Each side keeps its own access.** The metrics follow the person's rows and masks. The app
  decides on the token. Who lacks the app's permission sees the page without that part, and
  one line that says what is left out. What is tagged does not leave without `unmask:`, as in
  D7: not as a key, in a view's address, in `takes` or in `opens`. Where the api cannot check
  what names a part or a view, it is left out too and the line says so: the page itself
  still comes.
- **One side failing leaves the other.** After 10 seconds "Purchasing isn't answering"
  stands once in the band, with Try again, and its cells are empty. A tile says "Unknown". A
  view shrinks to one line with Try again. Try again anywhere asks again for every part of
  that app on the page that did not answer, and Refresh for all of them. A press while a
  call runs sends no second one.
- **One line for what is left out.** A person without access sees no column, tile or view of
  the app, and one line under the first block that lost something: "What comes from
  Purchasing is left out here: you don't have access to it." Where the page still shows
  something of that app, it starts "Some of what comes from Purchasing".
- **Files, Present and assistants.** A PDF, a CSV, a scheduled message and `get_page` hold the
  governed part and say what is missing. A live answer has no place in a file that is read
  next week. Present shows it, since a person is there.
- **A service with no app of ours,** such as the shop itself, has no live column. A `read`
  action ([what an action can do](2026-12-23-what-an-action-can-do.md), C1) looks one thing up
  when the person asks. For a column, its data comes in with a pipeline, or a small app
  from the starter serves it. A second way to fill the same column was considered and left
  out.

### D18. Where the two meet, by scenario

The two sides can meet in three places. Each is right for some jobs and wrong for others,
and choosing the wrong one is the usual mistake:

| They meet | Good for | Not for |
|---|---|---|
| **In the warehouse,** through a feed | sorting, filtering, totals, history, comparisons, alerts, files, assistants | what happened a minute ago |
| **On the screen,** row by row or side by side | a live fact to look at beside a number | anything calculated over all rows |
| **In the app's backend** | a decision that is saved, or a heavy calculation | a figure other pages should also show |

Four questions choose, in this order:

1. Will anybody sort, filter, total, compare, alert on or export it? **A feed.**
2. Does something that is saved or sent rest on both? **The backend asks for the numbers.**
3. Is it only to look at beside a number? **A live column or figure.**
4. Does the outside part have a form or a drawing of its own? **A view; or the app's own screen
   if that part leads.**

| Scenario | Example | Best way | Why |
|---|---|---|---|
| A live fact beside a number | stock and sales, with what is on order now | live columns | nobody calculates with it, and the page works without it |
| A list ranked by both | products that sell out before the next delivery | a feed and a metric; a live column may stand beside it | ranking needs every row, not the 50 on the screen |
| A tool that suggests, and a person decides | a reorder screen | the app's screen with `mb.read`; its backend asks again when it saves | the screen can be changed in a browser, a saved order must not rest on it |
| A heavy calculation | tonight's plan for 20,000 products | the backend reads as its service account, and gives the result back as a feed | no person waits, and the result becomes a metric |
| Everything about one thing | one supplier: figures, open orders, messages | a page for the entity, with live columns and views of one or more apps | each part loads and fails alone |
| Something started here | "approve", then its status | an action, and the live column asks again when the send ends | the person sees what became of the click |
| Our number against theirs | sales here and in accounting | a feed, both sides on the same date | live against last night always differs, and the difference means nothing |
| One outside figure | today's ad spend in the platform | `provides` without `by`: one figure in a tile | there is no row to match |
| A choice that lives outside | the shop's categories in a form | `options_from` ([actions](2026-12-23-what-an-action-can-do.md), C1) | it is part of a form, not of a table |
| A list that lives outside, with our numbers | open tickets, with each customer's sales | the app's screen or view, with `mb.read` by key | the app owns the rows; we add the figures |
| An alert, a weekly message or an assistant | "tell me when an order is late" | a feed | nobody is there to ask a live backend |

**Who asks whom.** No path makes the api call an outside backend.

| Path | Asks | As |
|---|---|---|
| Live column, figure or view | the browser asks the app | the person, by the token of D3 |
| `mb.read` in an app's page | the shell asks the api | the person |
| The backend, when it saves for a person | the backend asks the api | **the person, through the backend** |
| The backend, at night | the backend asks the api | its service account |
| Feed | the jobs lane asks the app | the stack, by the feed's token |

**Asking for a person.** Without the third line a backend has a poor choice: trust numbers
that came through the browser, or read them as its service account and forget the person's
row rules. So `POST /api/v1/apps/{name}/reads/{read}` also takes the service account's own
credential with the person's token beside it. The answer is the person's, with their rows and
masks, for a declared read alone. Both are needed. The token must be this
app's, live, and one with `use: app`, the read has a `permission:` the person holds, and
the audit row names the person and the app. The SDK has it as
`numbers.for(person).read("stock", {keys})`. The person's token travels in the header
`metrics-book-person`.

**What the person sees, whichever way it is:**

- **Two times.** Governed numbers say through when, and a live part says when it was asked:
  "Sales through yesterday", "Purchasing live 10:42".
- **Numbers first.** The governed part never waits. A live column keeps its width while it
  loads, so nothing moves. Screen readers hear the app's line change once, never each cell.
- **No false tools.** A live column has no sort arrow and no filter. The help and `mb check` say
  to use a feed when an author asks for one.
- **Asked again** when the person changes a filter or page, presses Refresh, or an action on
  that row ends. An answer is kept for a minute, in that tab alone.
- **Below 1024** a table is one card per row. The app's line and Refresh are a strip over the
  cards, its values a tinted part at the foot of each card, and a view takes the full width.

`mb help mixing` holds the four questions and the scenarios, so an agent picks the right one
before it writes anything.

The page's `connect-src` gains the origins of the apps that this person may open, as its
`frame-src` does in D11. An answer is held to the declared columns and types, and its text is
drawn as text.

## The frame

### D11. An app runs on its own origin

The app's page loads in a frame from its declared origin:

```html
<iframe src="https://purchasing.example.com/orders" title="Purchasing"
  sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-modals allow-popups allow-popups-to-escape-sandbox"
  allow="clipboard-write" referrerpolicy="strict-origin"></iframe>
```

- **Another host name than ours, on any port.** Browsers send a cookie to every port
  of its host, so an app at `metrics.example.com:8443` would be handed our session.
  The api refuses such an app when it starts, since only the deployment knows its own
  address. `mb check` refuses two apps on one origin.
- **`allow-same-origin` gives the app its own origin,** not ours, because the two
  differ. Without it an ordinary web app does not run.
- **It cannot take over the window.** `allow-top-navigation` and `fullscreen` stay
  out, so an app cannot cover the shell and draw something that looks like our
  sign-in or our confirm dialog. The app's declared name stays in the top bar beside
  whatever title it sets. The shell sends `Cross-Origin-Opener-Policy: same-origin`, so
  a window the app opens has no hold on ours.
- **Only declared origins load,** and the list is private. The page sent to a
  signed-in person has a `frame-src` with the apps that person may open. Signed-out
  answers name none, since a policy that lists every app tells everyone they exist.
  A document keeps the policy it came with, so when that one blocks an app the menu
  has, the shell loads the document again: once in a tab for an app's origin and version,
  and then it says that the page may not show the app.
- **The app names the stack** in its own `frame-ancestors`. The starter does, and
  `mb apps verify` checks.
- **PDFs open in a new tab,** since browsers do not show one in a sandboxed frame
  reliably.
- **HTML apps and drawn blocks do not change.** They keep their sandbox without
  `allow-same-origin`.

An app's address is `/apps/{app}/{path}`. The path cannot leave the app: dots, double
slashes, backslashes and their encoded forms are refused, and a `{key}` is encoded.
The shell keeps one frame while a person moves between an app's screens, so nothing
reloads. It removes the frame when the person, their access or the declaration
changes. `apps` joins the sections a project can turn off: then there is no entry, no
card, no token and `/apps/...` answers like an unknown path. `pages` and `apps`
go off apart from each other, so a project can have its own apps and none of our pages.

**On a developer's machine** the stack is at `localhost` and the app at
`purchasing.localhost`, which browsers send no `localhost` cookie. `mb dev up --app
purchasing=http://purchasing.localhost:5174` sets that for the development stack
alone; the project file keeps the `https` origin, and a deployed stack has no such
option. `mb apps try` calls the app's operations and feeds from the developer's
machine with throwaway keys, and with `--queued` delivers what was pressed there, so the
sender's rule on private addresses is untouched.

### D12. One bridge, and the same words in every app

The page and the shell talk over a private channel. The app's page says hello, the
shell checks the message's origin and window against the declaration, and answers
with one port to that exact origin. A new hello replaces the port. A page that loads
and says nothing closes it.

**A page says hello before its `load` event ends.** From outside, a hello that comes
later looks the same as the early hello of the next page.

**A page says that it leaves.** Somebody who clicks on before a page has loaded leaves it
without a `load` event, so the next page's event looks like its own. The page therefore
posts `{event: "leaving"}` over its port on `pagehide`, unless the browser keeps the page
to bring it back. `connect` does. The next load without a new hello then closes the port.
Of a page that is late or was left early, and did not say so, the port still closes with
it in a browser that reports a closed port (`MessagePort`'s `close` event). In any other
browser its title and its unsaved mark stay until the next hello or the load after.

The names are the ones an HTML app's `mb` has today, so an agent learns one
vocabulary:

| Call | What it does | In an HTML app today |
|---|---|---|
| `mb.action`, `mb.actions`, `mb.sent` | run a listed action, list those allowed, follow one this app started and read what it gave back | yes, except `mb.sent`, which D6 brings |
| `mb.records`, `mb.recordList` | read the listed record types, by key or by filter. A list is refused where the type's key is tagged (below) | yes |
| `mb.open` | open a listed page, or another app's `opens` entry, by name and key | pages |
| `mb.format`, `mb.change`, `mb.metricName` | the words, colours and card of a metric in one of its reads | in a drawn block |
| `mb.read` | a declared read (D7) | no |
| `mb.can("edit_orders")` | whether to draw a button | no |
| `mb.missing("edit_orders")` | after the app's server refused: the shell says what to ask for (D4) | no |
| `mb.title`, `mb.path` | the title after the app's name, and the address as a person moves | no |
| `mb.unsaved(true)` | the shell asks before leaving | no |
| `mb.notice` | a short message, drawn by the shell under the app's name | no |
| `mb.token()` | the token of D3 | no |

The shell checks each call against the app's file. An action, record type or page
that is not listed is refused.

**A record's key.** The shell names the app to the api with both record calls. The api
answers only while the person may open that app, it is not paused and its file lists the
type. A list hands over keys the app did not bring, so it is refused where the type's key
column carries a policy tag now, also for a person who may see it (D7). A read by key goes
on: the app holds the key. No refusal names a column or a tag. A field of a record holds
what a person typed, or what a script of a page put there when the person confirmed an
action, or what a service account wrote. Nothing is masked there. The audit of a record
read for an app names the app.

**A metric's words.** `GET /api/v1/apps/{name}/metrics` names the metrics of the reads the
person holds that they may see, as a drawn block is told of them: name, label,
format, unit, which way is good and the card's sentence. It answers a person's own
browser session alone, and refuses an app as the reads route does. The shell asks it at
the page's first of these calls and keeps the answer for the frame's visit, at most 10
minutes. It reads the menu before the first answer and again once 10 seconds have passed, so a
page may write a hundred numbers in a row, and a pause stops these three calls within 10
seconds. Every other call that reads, sends or opens something asks each time. A metric the person may not see
is not there, and nothing says so. `mb.format(value, name)` answers the text, and
`mb.change(name, value, base)` the text and the tone, by a drawn block's own functions. A
name outside the list gets one refusal, whether the metric exists or not.
`mb.metricName(element, name)` marks the element in the app's page. The page reports
pointing, focus, a press and leaving, with the element's box. The shell holds the box
within the frame and draws its own card there, one at a time. The app is told nothing of
the card. The card that only shows words opens without a press. The one that takes the
focus and holds the link to the metric's page takes the person's press. It closes on
Escape, on a scroll, when the frame moves, changes its size or loads another document, when
the frame or the tab is hidden and when a dialog or panel of the shell's opens. A card that
only shows words gives way to an open hint of the shell's.

- `mb.open` and `mb.action` need the person's recent press.
- `mb.action` takes the key of an object, and none for a listed action that starts from
  nothing. A key where there is no use for one, or none where one is needed, is refused
  with what to do.
- `mb.sent` answers only while the person may open the app and it is not paused. The api
  decides both at each ask.
- **Every action from an app asks in the shell's own dialog,** `confirm` or not. An
  HTML app's script is reviewed in the project's git. An app's page is not, and may
  change any day, so the person reads the values before they are sent. The dialog
  has today's rules: Cancel has the focus, Confirm waits half a second, and one press
  opens one dialog. The shell asks the api before it opens, so that dialog has the row's name,
  what else is sent and that a delete deletes. A second comes only where the row changed.
- `mb.can` hides buttons. It protects nothing, and the SDK says so beside it.

**States the shell draws, so no app does:** loading after 300 ms; "Purchasing isn't
answering" with Try again when there is no hello in 10 seconds; no access, with
what to ask for; a new version of the app; and leaving with unsaved changes.

### D13. The look, and every screen size

`GET /brand/app.css` serves the running version's tokens, fonts and kit classes in
the project's colours, for light and dark. An app links that one file. The hello
carries the theme, the language and the file's label of each permission, and the shell says when the theme changes. A
project that changes its colours changes its apps with it.

`/brand/app.css` and its fonts are public, as `/brand/*` is. The fonts answer
the origin of a declared app or frontend, so another site's ordinary pages cannot
load them; the files themselves are public. How the kit and an app's own CSS live
together, and what is never renamed, is in [the parts
spec](2026-12-23-parts-and-templates.md) (D6).

The frame fills the space beside the navigation. Below 1024 it takes the full
width and the app's title sits in the top bar. `mb apps preview` takes pictures at
1920, 1280, 768 and 375, in both themes, on a development stack.

## Agents

### D14. An assistant gets the app's tools, with rights of its own

An action that names a level under `assistants:` becomes a tool of the MCP connector, for a
person who may use it and has switched the app on. An assistant never has more rights than the
person and may have less, and a change waits for the person's own press. The whole design,
with the levels, the ceiling and the command line, is in [what an assistant may
do](2026-12-23-what-an-assistant-may-do.md).

It amends "MCP has no write tool" in [the pages decision](../decisions/pages.md), and
`docs/security/agents.md` gains the rule. Definitions still change in git alone. An app's
history reaches an assistant as governed metrics through its feed.

### D15. Everything from the command line

| Command | What it does |
|---|---|
| `mb apps new purchasing` | writes `apps/purchasing.yml` with every key explained; `--starter DIR` also writes a working backend and page to a folder of their own |
| `mb apps list`, `mb apps show purchasing` | who can do what, in words, and what the app reads, feeds and accepts |
| `mb apps try purchasing` | on a developer's machine: lists the operations, and sends one to the app on this machine, signed with the development stack's local key; `--expect refused` sends what the app must refuse and the same one twice. `--queued` delivers what was pressed on the running development stack and waits for this app, with the sender's rights, checks and signature, once each; `--watch` goes on until stopped. Not built: a feed page by page and the test vectors |
| `mb apps verify purchasing` | on a deployed app, changing nothing and holding no secret: the manifest against git, `frame-ancestors`, and that it refuses no token, a token with another key and a feed without a credential. It sends an unsigned request to an operation name no app may declare, so a backend that forgot the check is found and nothing is written |
| `mb apps preview purchasing` | pictures at four sizes, light and dark, on a development stack |
| `mb apps feed purchasing` | writes the models and dataset of each feed |

The starter is one small app of purchase orders: a page of three screens, one SQLite file with
nothing to install, a list to see and a draft to send and receive, two operations, a feed, and a
pretend supplier that it calls over HTTP, with tests
that run the vectors. It uses the kit and the SDK. Most apps are written by an
agent, and a working example with its tests teaches one better than a page of rules.

## Thinking ahead for whoever builds

`mb check` refuses what is wrong and warns about what is probably a mistake. Each
refusal has a code, the value, the rule and a suggestion.

| Code | When | Kind |
|---|---|---|
| `apps.owner_missing` | `apps/` or `handlers/` has no owner in `CODEOWNERS` | refused |
| `apps.owner_unreviewed` | a new `apps/` or `handlers/` has an owner the protected branch does not name, or that branch does not own its `CODEOWNERS` file | refused, where the base is known |
| `apps.origin_not_https`, `apps.origin_shared` | the origin cannot be framed safely | refused |
| `apps.name_taken` | a connection, pipeline, frontend or core screen has the name, compared as secrets are named | refused |
| `apps.unknown_permission`, `apps.unknown_action`, `apps.unknown_record_type`, `apps.unknown_page` | a name the project lacks | refused, with the nearest |
| `apps.unknown_role` | a role no person, team, page or policy uses, close to one that is | warned, with the nearest |
| `apps.unknown_policy` | a permission's `policy:` names no file in `access/policies/actions/` | refused, with a likely typo's name |
| `apps.policy_invalid` | that file is not a policy of `submit`, or reads what Cerbos is not told of a permission | refused |
| `apps.policy_untested` | no test in `access/tests` allows it, or none refuses a person | refused |
| `apps.permission_unheld` | no role holds a permission | warned |
| `apps.screen_unreachable` | nobody who may open the app can see a screen | warned |
| `apps.sensitive_for_everyone` | a `sensitive` permission is held by the role everyone has | refused |
| `apps.write_without_mark` | an operation's permission lacks `writes: true` | refused |
| `apps.open_not_entity_key` | the `entity` of an `opens` entry, a view or an operation is not a model's unique key | refused, with the key |
| `apps.unknown_open` | a table's `open` names no entry of the app's `opens` | refused, with the nearest |
| `apps.open_entity` | that entry's `entity` is not what the table's rows are, or it has none | refused, with the rows to set |
| `apps.open_key` | that entry's path has no `{key}` | refused |
| `apps.open_conflict` | a table's `open` beside `link`, `filter`, `draw` or a list of rows | refused |
| `pages.app_open` | an HTML report writes `open` | refused |
| `pages.app_action` | an action on an app's operation stands anywhere but on a table whose rows are the operation's `entity`, or a table lists a connection's action and its key is not the primary key of the `entity`'s model, or a table's `fill` cannot give an action's field or names an action no row offers | refused, with where it works or the fix |
| `apps.secret_missing` | the secret of a feed, or the signing key of an operation, is not in `secrets.yml` | refused |
| `apps.masked_filter` | a read has a tagged column as key, filter or sort without `unmask` | refused |
| `apps.feed_untagged_personal` | a column that reads like personal data has no tag | refused |
| `apps.feed_type_changed` | a feed column changes type against the branch's base | refused, with how to add a new one |
| `apps.provides_key` | a table takes a column by another key than its rows | refused, with the rows it needs |
| `apps.contract_newer` | the app needs a contract this core lacks | refused |

`mb verify` lists, for a change to `apps/`, which roles gain and lose which permission, so a
reviewer sees "buyer gains: Create and change purchase orders" and not a diff of YAML. A gain
says what the permission covers and unmasks, and every other key of the app's file that changed,
such as `origin` or `attributes`, is listed before and after. For a pull request,
`--permissions-from` compares two local commits from git alone. After a deploy it compares the
baseline's commit and `--sha`. No policy is evaluated, so a change to a policy alone shows as a
changed file and not as "a role gains" ([decision](../decisions/apps.md)).

### D16. The contract only grows

- **A contract is a trial first, and says so:** `trial-1` in the app's file, the token and
  every answer. A trial may change in a minor version, with an `mb upgrade` step, as any
  format does before 1.0 (rule 16). It becomes `1` in a named release, once the maintainers
  have seen two different apps use it. The rules below hold from then on.
- `contract` is a whole number. A key, claim or call is never renamed, removed or
  given another meaning inside one. The hello, the token, the operation, the feed and
  the manifest all carry it.
- An app ignores what it does not know, and the shell answers an unknown call with
  a named refusal and never breaks the frame.
- The core's tests run one pinned copy of each released SDK against the current
  shell and api.
- Until 1.0 a new contract may replace the old one in a minor version, with an upgrade
  note, as the rest of the project format does. From 1.0 a contract is served for as
  long as the major version it came with.

## The back office test

The design was checked against the jobs a retail back office does. This is where
each lands.

| Job | Where it lands |
|---|---|
| Sales, stock and partner figures, meetings around them | pages |
| Notes, targets and follow-ups on a product, a partner or a number | records |
| Create a product in a shop, publish it, tag it, book one invoice | an action with a handler |
| Purchase orders, shipments, product editing for several shops, orders by file exchange, booking to accounting | apps, each with its own backend |
| Tasks, leave, a content calendar, supplier lists | one shared app with one database; many screens, one file |
| A count beside "Orders to approve", a message when one arrives | work (D9) |
| From a partner's page to that partner's orders | `opens` (D11) |
| Give a task to a colleague | people (D10) |
| Spreadsheet in and out, large pictures, drag and drop, progress of a long job | the app's own page and backend; the frame allows it |
| Pay and contracts of employees | an app with a `sensitive` permission |
| An assistant that looks things up, and one that changes something | metrics through feeds; D14 |

What that check changed in the design: one app has many screens, because small lists
share a backend; D9 and D10 exist; `admin` is not exempt; and an assistant's rights
are their own decision. It was made from descriptions of the screens, so step 12
builds three of the flows before anyone calls it proved.

What does not move in, in any design:

| Stays outside | Why | How it meets Metrics Book |
|---|---|---|
| Pages without sign-in, such as a form for a candidate or a supplier | they are in nobody's navigation | on the app's origin, managed from its screens |
| Outside partners with a few screens of their own | a person here sees every page open to all signed-in people | the app signs them in on its own origin |
| Webhook receivers, file bridges, pollers, booking engines | they are the backend | their state shows on the app's screen |
| Pay, contracts, booked accounts as data | one record of truth, kept by the app | totals only, through a feed |

## Security

This moves trust boundary B1 and adds one, between the shell and an app's origin.
It needs a security review for each phase, and a section in
[the threat model](../security/threat_model.md).

| Threat | Answer |
|---|---|
| An app's page tries to act as the person here | another host, no session cookie, a token our api refuses, and every action asked in the shell's dialog |
| A token leaks | 60 seconds, one audience, one purpose |
| An app is taken over | it can do what its people may do in that app, read its listed reads and records as whoever has it open, within limits, and set work. It cannot run an unlisted action, read unlisted data or open an unlisted page. Removing its file ends all of that at the next deploy, and a session it made for itself within 2 minutes if it uses the SDK |
| A page of a sibling host acts with an app's own session | a change by cookie needs the app's own `Origin`, and a missing one is refused |
| A sibling subdomain plants a cookie | browsers treat `purchasing.example.com` and `metrics.example.com` as one site, so `SameSite` does not help. The exact `Origin` check stays, and the session cookie's prefix goes from `__Secure-` to `__Host-`, which no other host can set. Everyone signs in again once. Plain `http` on localhost keeps its name |
| An app imitates our sign-in or our dialog | no full screen, no moving the window, the app's name always in view, and sign-in never happens in a frame |
| A forged, moved or repeated operation | a signature over the operation, the audience, the body, the id and the time, and a store of handled ids |
| An assistant is talked into an action | a level in git, the company's ceiling, the person's choice, and their own press on the exact values |
| A backend asks for a person who is not there | the person's token, at most 60 seconds old and made for that app, beside the service account's credential; declared reads only; both named in the audit row |
| A page sends keys to an app | only to a declared origin, for a person who holds its permission, the keys on the screen, masked ones left out |
| An app puts a false number beside a true one | the column names the app, has no metric card and enters no total; keys nobody asked for are dropped |
| A feed sends something unexpected | declared columns and types only, a guarded session, text never drawn as markup |

New outbound paths: none from the api. The jobs lane reads feeds through the guarded
session, which `docs/security/agents.md` rule 4 gains as a named exception, and the
isolated sender delivers operations and exchanges tokens. `mb apps verify` and `try`
call the app from the machine that runs them.

New tables: `app_visit`, `app_work`, one for an assistant's waiting actions, and one
for a send's row columns, state, results and files. `app_work` and `paused` join the
backup and restore lists. The others are short-lived and stay out.

Texts to change with it: "MCP has no write tool" in the pages decision, and the
session cookie's name in the auth decision and the threat model.

## Delivery

Everything lands on one branch, `feature/apps`. Each step is a pull request into
that branch, reviewed and tested there. `main` is merged into it often. A stack that ran the
branch is thrown away and made again after each merge: a database that has run the branch's
migrations would skip an older one that comes from `main`. The branch's migrations get new
numbers and times when it lands. It reaches
`main` once, after round 2 of [the overview](2026-12-23-apps-actions-parts-overview.md), when
the maintainer says so.

Two tracks run side by side. Each step's bridge calls are the ones it can prove.

| Step | Needs | What | Mostly in | Proof |
|---|---|---|---|---|
| **A1** | | Handlers that finish in one run, `GET`, action tests, and the actions spec's first part | `stack/runner` sender and action lane, `project/connection_operations.py`, `mb actions test` | the two-process security tests; a handler run against a fake API that answers 200 with an error; the token never reaches a handler, a log or an answer, in any encoding |
| **A2** | A1 | Create and read without a row, waiting with `again`, results, files, steps, continue, the chain id, saved records, the row's columns | a migration, `services/actions.ts` | database constraint tests; masks on `from_row`; continue takes a new grant and is refused after a call with no answer; nothing of it in a backup |
| **A3** | A2 | The screens and `mb.sent`; an actions lane of its own | `apps/web` table drawer and HTML app bridge, `sync_worker.py` | web tests; an action is not queued behind a sync |
| **A4**, **A6** | A1 | The rest of the actions spec's sign-in: own scripts, then refresh tokens that change | the sender, `mb connections`, a migration | in that spec |
| **A5** | A2 | Fine rights: values and row columns to Cerbos, a policy for one action, a fresh decision before sending | `services/actions.ts`, `access/`, `mb actions can` | in the actions spec |
| **B1** | | `apps/`, its checks, owners and policies; pausing; permissions in Access, `policy:` on one once A5 is in; the rule on `sensitive` ones | `schemas`, `checks`, `upgrade`, `access-roles.ts` | one case per refusal; an older project denies and does not fail; a `sensitive` right gained through a role, a team or a sign-in rule |
| **B2** | B1, P1 of the parts spec | The token, the frame, the bridge with `can`, `title`, `path`, `unsaved`, `notice`, `open`, `records` and `token`; `__Host-`; `/brand/app.css`; the development address; the api refuses at start an app on the origin of `PUBLIC_BASE_URL`, also one named in `APP_ORIGINS` | `auth`, `spa`, `http`, `apps/web/src/apps` | token vectors; an undeclared origin, a changed person, a moved frame and viewing as someone get nothing; no cookie of ours reaches the app, on another port either; a deployed stack refuses `--app`; a popup cannot move the shell in Chrome, Firefox and Safari |
| **B3** | B2 | `@metrics-book/app`, the starter with a screen and a permission, `mb apps new`, `list`, `show`, `try`, `verify`, `preview` | `packages/app`, `examples/app-starter`, `commands/apps.py` | the starter passes `verify`; pictures at four sizes, light and dark |
| **7** | A3, B3 | Operations and `mb.action`, with their own path to queue, take and follow a send; the starter gains one | a migration, both tracks | a forged, moved or repeated operation is refused, also after a restart; a role or attribute changed between click and send stops it |
| **8** | B3 | Reads, `mb.read`, asking for a person, and lineage to the app | page planner, catalog | the same answer as a drawn table; masked unless declared; limits hold; either credential alone, an old token and another app's are refused |
| **8b** | 8 | Pages with both: `provides` in tables, tiles and drawings, `views` as blocks, `mb help mixing` | page schema and blocks, the frame | the page draws while the app hangs; a wrong type, key or size; a tagged key is not sent; a token of one live part opens nothing else; what a PDF, a CSV and `get_page` say |
| **9** | B3 | Feeds; the starter gains one | `jobs/feeds.py`, the guarded reader in `sync_sender.py`, and dlt | the chain publishes while every feed hangs; two rows saved at once, a late one and a forgotten deletion all arrive right; a changed type keeps the last good load; a redirect, a private address and an address that changed after the check are refused; no answer in a log or a dlt table |
| **10** | B3 | Work, people, counts in the navigation | a migration, inbox and delivery services | someone who left sees nothing and is sent nothing; the limits hold across delete and set; one app's account is refused on another |
| **11** | 7, 10 | Assistants: steps M1 to M3 of [their spec](2026-12-23-what-an-assistant-may-do.md) | `apps/api/src/mcp`, `access/`, `mb assistants` | in that spec |
| **12** | all of round 2 | One existing app moved in, the three flows of the acceptance, the docs | a project | the acceptance below |

Every step except B3 gets a security review. The screens of A3 alone would need none, but its
actions lane changes lane isolation, which always gets one (`AGENTS.md`, rule 3).

## Acceptance

1. **The back office test.** Three flows are built as proof: a product created and
   published in a shop by an action, continued after a failure, with no backend;
   purchase orders as an app, with an approval, a feed and a count; and an area with a
   `sensitive` permission that an administrator does not see by being one.
2. A person opens an app from the navigation and works in it without signing in
   again, at 1920, 1280, 768 and 375, in light and dark.
3. A project's page shows a metric and a live column from an app in one table, and a view of
   the app under it. With the app stopped, the metrics are all there.
4. Taking a role away ends what it gave in the app within 90 seconds, or within 2
   minutes in an app with a session of its own. A click after it is refused, and a
   send still waiting is stopped.
5. An agent that reads only `mb help apps` and the starter adds a screen, a
   permission, an operation and a feed to it, and `mb check` and `mb apps try`
   pass.
6. A working app that already has its own sign-in moves in without losing it.
7. A project with no `apps/` folder behaves as before.

## Later: our own signing key

The token issuer has one key, and the plan for a second, with a period when both work, is
owed ([auth](../decisions/auth.md)). Apps check tokens with that key, so it should come
before many apps exist. The SDK reads the published key set and asks again on an unknown
key id, so no app changes. Refresh tokens and other credentials that change are in [the
actions spec](2026-12-23-what-an-action-can-do.md) (S4), and `rotate_days` in `secrets.yml`
already says when a secret is due.

## Decisions for the maintainer

Each has a recommendation, and the spec is written as if it were taken.

1. **Records do not grow into an app database.** Small lists with a life of their
   own go to an app's backend, which the starter makes cheap. Recommended.
   Reconsider when three apps' backends exist only to hold one such list.
2. **Assistants may ask for actions that allow it** (D14), and the person's press runs them.
   Recommended. The maintainer asked for assistants on 23 December 2026, so they move from
   round 3 to round 2.
