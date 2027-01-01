# Apps with their own backend

An app is a tool with its own page and backend, declared in `apps/<name>.yml`.
The project says which screens it has, what a person can do there and which roles
may. An app opens in the web app, in a frame on its own origin. `mb apps show`
lists each contract below with who may use it.

`mb apps new purchasing --starter ../purchasing` writes the file below and a
working app beside the project: purchase orders with a server that checks the person,
two actions, a feed, a pretend supplier and tests. Change that into the app you need. Its README says how to run it
and where each new route, permission and screen goes. The folder is outside the
project's own ones, such as `apps/`.

`access/apps.yml` is something else: the project's own frontends that sign
people in with OAuth. A file under `semantic/apps/` is an HTML app with no backend.

```yaml
# apps/purchasing.yml
label: Purchasing
description: Order from suppliers and follow what is on its way.
owner: supply@example.com
contract: trial-1
origin: https://purchasing.example.com

permissions:
  see_orders:
    label: See purchase orders
    roles: [viewer]
  edit_orders:
    label: Create and change purchase orders
    roles: [buyer]
    writes: true

screens:
  orders: {label: Purchase orders, path: /orders, icon: shopping-cart, permission: see_orders}
```

These are the required keys, with `description` as the one optional line.

- **Permissions.** A permission is held by the roles it lists and by nobody else, unless a rule
  of yours in `access/policies` says otherwise.
  `admin` is not exempt: a list that should include admins names `admin`. A
  permission without `roles` is held by nobody. `writes: true` marks one that
  changes something, and `sensitive: true` one that shows what most colleagues
  should not see. `viewer`, the role everyone has, may not hold a sensitive one.
  When somebody gains a sensitive one, the audit records it and the person whose
  address is `owner` is told in their inbox, if they can sign in. An administrator
  cannot give one to themselves while another could (`access.sensitive_self`).
  Where only a suspension in the last 24 hours lets it pass, the audit and the
  owner's notice name who was suspended.
  `--preview` on `mb access assignments create` and its like says it all before.
  `guests: true` is for a public demo alone: a visitor without a sign-in gets the
  permission too, as a guest whose id lasts a day, where a Cerbos policy of the
  version `guest` allows it. `mb check` refuses it in a project without
  `access/anonymous.yml` (`apps.guests_closed`). A guest gets no read, record, work,
  view or live column. They can press one kind of action: one on an operation with such a
  permission, without `policy`, `totals`, `entity`, `starts_from` or a field `within`,
  5 a day and one at a time. The app has to say that it takes guests:
  `metricsBook({ stack, origin, guests: true })`, and `operations({ ..., guests: true })`.
- **Origin.** `https`, one exact public host name, with no port, path or user
  name. Two apps never share one, nor an app and a frontend in `access/apps.yml`.
- **Name.** The file's name. It may not be `goals` or `records`, or the name of a
  connection, a pipeline or a frontend in `access/apps.yml`.
- **Contract.** `trial-1` is the only one. A trial may change in a minor version.
- **Owner in CODEOWNERS.** Once `apps/` or `handlers/` has a file, `CODEOWNERS`
  names an owner for the folder: a line there gives a role a right. Merge the
  owner first and add the folder in a second change. `mb check` refuses a new
  folder whose owner the protected branch does not name, when it knows that
  branch: `origin`'s default, or `--protected-base`. When it does not, it warns. A
  submodule in either folder is refused, since its files change unreviewed. A project below the repository's root
  is warned too, since GitHub reads only the repository's own `CODEOWNERS`.

## A finer rule: `policy:`

```yaml
permissions:
  approve_orders:
    label: Approve purchase orders
    roles: [buyer]
    policy: own_desk
```

`policy: own_desk` names `access/policies/actions/own_desk.yaml`, a Cerbos policy of
yours, as `policy:` in an action does (mb help actions):

```yaml
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: own_desk
  rules:
    - actions: [submit]
      effect: EFFECT_ALLOW
      roles: ["*"]
      condition:
        match:
          expr: '"north" in P.attr.desks'
```

A person holds the permission only when a role in `roles` gives it and the policy
allows `submit`. So the file narrows and never widens. It may read `P.id`,
`P.roles`, `P.attr.principal_kind`, the values assigned to the person, `R.attr.app`,
`R.attr.permission`, `R.attr.roles`, `R.attr.writes` and `R.attr.sensitive`. It is
told no typed field, no row, no email and no door. The app's backend decides for each
object, such as whether this buyer may approve this order. A value the person lacks refuses.

`mb access policies new own_desk` writes the file and a test to change into your
rule. `mb check` refuses a `policy:` with no file (`apps.unknown_policy`), a file
that cannot decide it (`apps.policy_invalid`) and one without a test in
`access/tests` that allows and one that refuses a person (`apps.policy_untested`).
While the file is missing, or Cerbos cannot be asked, nobody gets the permission.
The token, the sidebar, actions on the app's operations, reads, work, the people an
app reads and the Access tab all follow it.

## The optional contracts

Every name in them must exist, and each entry names the
permission it needs:

| Key | What it declares |
|---|---|
| `service_account` | the account in `access/service_accounts.yml` the backend signs in as, for this app alone |
| `attributes` | the assigned row values the app receives about the person, like `[markets]`. Lists of text alone: a value that is a number arrives as an empty list |
| `opens` | what a page or another app may open here: a `path` with `{key}`, and an `entity` that is a model's unique key |
| `operations` | what the backend accepts from an action: `path`, `object`, and a permission with `writes: true`. With `entity`, a model's unique key, a page's table may offer the action from a row; `unmask` lists the tags that key, and a column that fills a field, may leave with: a filled value is kept with the send and in backups |
| `actions`, `records` | the actions and record types the app's page may ask for |
| `links` | what `mb.open` may open: pages under `pages/`, and `{app: suppliers, opens: supplier}`, another app's entry under `opens` |
| `reads` | governed numbers: `permission`, `rows`, `metrics`, `filters` and `unmask` |
| `provides` | live columns and figures for a page: `path`, `by` and typed `columns`. A table or a `kpi_tiles` block takes one as `{from: <app>.<part>, column: <name>}`; a part without `by` is one figure for a tile (mb help mixing) |
| `views` | a piece of the app as a block on a page: `path`, `entity`, `takes` and `unmask` (Views on a page, below) |
| `feeds` | tables the app gives back: `path`, `key`, `full` and typed `columns`. It needs `SOURCES__<APP>__TOKEN` in `secrets.yml` |
| `work` | what waits for a person, and the `screen` that shows it |

A column's `type` is `text`, `integer`, `decimal`, `bool`, `date` or `timestamp`.
A feed column keeps its type once it is on the base branch: add a new column
instead. A text column named like personal data (`email`, `phone`, `address`,
`name`) says `policy_tags: [pii]`, or `policy_tags: []` when it holds none.
A dimension with a policy tag is no key or filter without `unmask: [<tag>]`.

`shell.yml` lists an app in a group, as it lists a page. `{app: purchasing}` is
the first screen the reader may open, and `{app: purchasing, screen: orders}` is one.
The sidebar shows them to people who hold the permission, and to nobody else.
`mb shell sections off apps` turns all apps off. `pages` off leaves them on.

A screen can also be the front screen of a section, as
`parts: {home: {screen: {app: purchasing, screen: orders}}}` (mb help parts).

What works now: the screens; `mb.token()`, with the person's name, address,
permissions and the listed `attributes`; `mb.read` for the `reads`; `mb.records` for
the listed `records` by key, and `mb.recordList` by filter, refused where the type's key
column carries a policy tag, whoever is signed in; `mb.format`, `mb.change` and `mb.metricName` for the metrics of
the `reads` (below); `mb.open` for the listed `links` that the person may see,
another app's entry only for who holds its permission there and while neither app
is paused;
live columns in a page's table and live figures in its tiles for `provides`, and
views as blocks (`mb help mixing`); and `mb.can`, `mb.missing` (the shell says which
permission to ask for, after your server refused), `mb.title`, `mb.path`,
`mb.unsaved` and `mb.notice`; and `feeds`, from the app to a dataset. The app's server can
set `work`, which the web app lists and counts, and read its people. An action can call the
app's `operations`, the page may ask for the listed `actions` with `mb.action`, without a key
for one that starts from nothing, and a table's
row can offer one (below) or open an entry of `opens` (`open:` on the table). A person can pause
the app ("Stop it at once" below).

## A write that matters

An app may write through its own API. For a write that spends money, cannot be undone or an
auditor will ask about, declare an operation and an action on it. Metrics Book then asks the
person, records it, and sends the app one signed request.

Metrics Book records who opened an app, with which permissions, and every action
that passes through it. What the app does itself is in its own log, not here.

```yaml
# apps/purchasing.yml
operations:
  approve_order:
    path: /metrics-book/operations/approve_order
    object: purchase_order
    permission: edit_orders     # has writes: true
actions: [approve_order]
```

```yaml
# actions/approve_order.yml
label: Approve purchase order
target: {app: purchasing, operation: approve_order}
fields: [{name: comment, type: text, max: 500}]
confirm: true
```

- **Who may run it** is who holds the operation's permission. The action takes no `roles:`.
  Only a person runs it, never a service account.
- **The key** is `CONNECTION__PURCHASING__SIGNING_KEY` in `secrets.yml`, used by `jobs`:
  `whsec_` and then 24 to 64 random bytes in base64, another one in each environment. A person sets
  its value with `mb secrets set`, and gives the app the same one.
- **What the app gets** is a `POST` signed by the Standard Webhooks scheme, with `contract`,
  `stack`, `origin`, `operation`, `permission`, `id`, `person` (`id`, and those of the listed
  `attributes` they have), `key` and `fields`. There is no email in it.
- **What the app does:** check it with `operations` of `@metrics-book/app/server`, decide
  whether this person may touch this object, and handle each `id` once.
- **What it answers:** 2xx is done and 4xx is a refusal. Anything else reads as unknown.
- **Where it runs:** on public `https`. A stack's sender never reaches an app on
  `http://<name>.localhost`. There `mb apps try <name> --queued` delivers what was
  pressed, below.

### Offer it from a table's row

Name what the key is, and list the action on a page's table whose `rows` are that:

```yaml
# apps/purchasing.yml
operations:
  approve_order:
    path: /metrics-book/operations/approve_order
    object: purchase_order
    permission: edit_orders
    entity: purchase_orders.order_id    # a model's unique key
```

```yaml
# a page
- table:
    rows: purchase_orders.order_id
    columns: [purchase_value]
    actions: [approve_order]
```

Each press is then held to the rows the person may see. A row whose key is masked for them,
or whose app is paused, says so in place of the button. Cerbos is asked once for the list and
again at the press, never once a row: the app's backend decides for each object, such as
refusing an order that is already closed.

`mb help actions` says what else such an action takes.

## Numbers in the app

A read is a table written in the app's file. There is no query to send, and no way
to ask for a metric the file does not name.

```yaml
reads:
  stock:
    permission: see_orders          # who may ask for it
    rows: products.product_sku      # one row each; left out, one row of figures
    metrics: [stock_on_hand, average_daily_units_sold]
    filters: [products.category]    # what a call may filter by
```

```ts
// The page: the person's own rows and masks.
const stock = await mb.read("stock", { keys: ["A-1"], period: "last_30_days" });
// The server, for a person: both the account's key and their token are needed.
const figures = numbers({ stack, app: "purchasing", key: process.env.METRICS_BOOK_KEY! });
await figures.for(who).read("stock", { keys: ["A-1"] });
await figures.read("stock"); // the service account's own numbers, at night
```

The page writes and explains a metric of its reads as a drawn block does:

```ts
await mb.format(1234, "stock_on_hand");        // the text
await mb.change("stock_on_hand", 1234, 1100);  // { change, text, arrow, tone, flat }
await mb.metricName(element, "stock_on_hand"); // our card, drawn over the page
```

A metric the person may not see, or outside the reads they hold, is refused like one that
does not exist. So is a metric of a dataset with row rules, which a drawn block is told
nothing of either. A pause of the app reaches these three calls within 10 seconds, and
every other call that reads, sends or opens something at once.

The answer has `columns` (label, unit, direction), `rows` (each value as stored,
`short` and `full`), `period`, `withheld`, `masked`, `complete`, `freshness` and
`for`, which names whose numbers they are. A date stays `YYYY-MM-DD`. `period` is one of
`today`, `yesterday`, `week_to_date`, `month_to_date`, `quarter_to_date`, `year_to_date`,
`last_7_days`, `last_30_days`, `last_month`, `last_quarter` or `last_year`, and the
answer's `period` has its `name`, `from` and `to`. A period to date with no complete day
yet, as on its first day, covers the whole one before it, as on a page, and `stepped_back`
then says why: "January has no complete day yet, so this is December." Show those dates or
that sentence, never the period's name alone. Over HTTP it is
`POST /api/v1/apps/<app>/reads/<read>` with `{}` or `keys`, `filters` and `period`, and
for a person the header `metrics-book-person` with their token.

- A policy tag is masked, also for a person who may see it, unless the read lists it
  under `unmask`. Then the person's own right decides. A tagged `rows` or filter
  dimension needs that listing, or `mb check` refuses it.
- A read's metrics are each named once, and every metric's dataset holds its `rows`
  and `filters`, as for a table on a page. `mb check` refuses otherwise.
- A number your server acts on is one it read itself: a browser can change what a page
  hands over.
- Limits: 30 reads a person an app a minute, 200 keys and 1000 rows. The operator sets
  `MB_APP_READS_PER_MINUTE`, `MB_APP_SERVER_READS_PER_MINUTE`,
  `MB_APP_READ_KEYS` and `MB_APP_READ_ROWS`. Every query
  of a read also counts against the person's query rate. A read of two datasets counts
  twice. The app's server sends at most 1200 calls a minute, for all people together.
  `complete: false` says the answer reached the row limit, so there may be more.
- A read over two datasets whose rows do not fit is refused with `invalid_query`: send
  `keys` or filters, or split it.
- Over HTTP, `app_token_refused` means the token is old or of another app. Read with
  the one that came with the page's call, within its minute.

## Work that waits, and people

The app's server says what waits for its people, with the key of its `service_account`:

```http
PUT /api/v1/apps/purchasing/work/order_to_approve/PO-1042
{"for": {"permission": "edit_orders", "where": {"markets": ["DK"]}},
 "title": "PO-1042 to Example Supplier",
 "open": {"name": "order", "key": "PO-1042"}, "due": "2027-01-04"}
```

`DELETE` on the same address ends it, and may be repeated. A second `PUT` of an open key
updates it. The path holds a name under `work` and the app's own key.

- `for` is `{"people": [ids]}`, at most 50, or a `permission` with an optional `where` over
  names in the file's `attributes`, all together at most 2 KiB. `open` names an entry of
  `opens`.
- `title` is one line of at most 140 characters with no web address: `://` and `www.` are
  refused.
- A person sees the title and is counted only if it is for them and they hold the
  permission of what it opens and of the `work` entry's `screen`.
- `GET /api/v1/apps/purchasing/people?permission=edit_orders` answers the `id`, `name` and
  `permissions` of those who hold it, up to a minute old. It never holds an address; a
  person without a name of their own is `Unnamed person`.
- A new piece is sent once, by email or Slack, to those it is for who have that channel on. An
  update sends nothing, and ends what still waits for people it is no longer for. A piece that
  ended before its message left sends nothing either. A person chooses for each kind: `mb notifications set --rule work:purchasing/order_to_approve=email`.
- Limits: 10,000 open pieces an app, or `app_work_limit`, 600 sets and ends a minute, and in
  a day 20 messages from one app to one person and 2,000 to everyone together, also when a
  piece is ended and set again. Past them the work is still listed. The operator sets
  `MB_APP_OPEN_WORK`, `MB_APP_WORK_PER_MINUTE`, `MB_APP_MESSAGES_PER_DAY` and
  `MB_APP_MESSAGES_PER_DAY_TOTAL`. Send calls one after another: a burst answers 503.

`work()` of `@metrics-book/app/server` makes the calls. A refused one throws `WorkRefused`:

```ts
const waiting = work({ stack, app: "purchasing", key: process.env.METRICS_BOOK_KEY! });
await waiting.set("order_to_approve", "PO-1042", {
  for: { permission: "edit_orders" },
  title: "PO-1042 to Example Supplier",
  open: { name: "order", key: "PO-1042" },
});
await waiting.done("order_to_approve", "PO-1042");
const { people, complete } = await waiting.people("edit_orders");
```

`complete` is false when more people have access to Metrics Book than were looked at.

## From nothing to a metric: feeds

A feed is a table the app gives to the warehouse, so that what happens in the app can be
sorted, added up and compared as every other number is.

1. Declare it:

   ```yaml
   feeds:
     purchase_orders:
       path: /metrics-book/feeds/purchase_orders
       key: order_id
       full: weekly                  # how often the whole table is read again
       columns:
         order_id: {type: text, description: The order's number.}
         order_total_excl_vat_eur: {type: decimal, description: What we pay., unit: EUR}
         buyer_email: {type: text, description: Who placed it., policy_tags: [pii]}
         received: {type: bool, description: Whether it has arrived.}
         expected: {type: date, description: The day it should arrive.}
   ```

2. Name its secret, `SOURCES__PURCHASING__TOKEN`, in `secrets.yml` with
   `used_by: [jobs]`. `mb apps new` does. A person sets the value with `mb secrets set`
   and gives the app the same one.
3. Answer it in the app's server. `feed()` does the token, the pages and the envelope:

   ```ts
   const orders = feed({ token: process.env.METRICS_BOOK_FEED_TOKEN });
   return orders(request, async ({ after, limit }) =>
     (await changedAfter(after, limit)).map((order) => ({
       change: order.change, // a number that grows with every change of any order
       row: { order_id: order.id, order_total_excl_vat_eur: order.total,
         buyer_email: order.email, received: order.received, expected: order.expected },
       deleted: order.deleted,
     })),
   );
   ```

   Every declared column is in every row, `null` where it is empty, or the feed fails. A
   decimal is text, `"12.50"`. Take the change number from one counter row in the
   transaction that changes the order: a sequence or a time can lose a row.
4. `mb apps feed purchasing --domain supply` writes the dbt source, the staging model,
   the mart, the semantic model and a dataset, with the descriptions and policy tags. The
   domain is one of `access/domains.yml` and decides who reads the numbers: ask a person.
   `received` becomes `is_received`, `expected` becomes `expected_date`, and a timestamp
   ends in `_timestamp`, in UTC. `--dry-run` shows it. It never changes a file that is
   there; for a feed declared later add `--feed <name>`. A feed or column named after a
   word of SQL, such as `order` or `user`, is refused: rename it in the app and its file.
5. The dataset has one metric, the number of rows. Add what else the business asks for in
   the dataset, as for any other mart, then run `mb check`.

Each hour the `feeds` job asks the app over https at a public address for what changed, so
it skips an app on this machine. Until the first load the tables are there and empty. An
app that does not answer, or answers wrongly, keeps its last good table and holds up no
build. Without the package, the answer to `GET <path>?after=<your own text>` is
`{"contract": "trial-1", "rows": [...], "after": "42", "more": false}`, a deleted row is
its key and `"_deleted": true`, and no `after` asks for the whole table.

## Live columns on a page

A part under `provides` gives a table of a page columns the app answers live:

```yaml
provides:
  on_order:
    path: /metrics-book/provides/on_order
    by: products.product_sku        # the table's `rows`
    permission: see_orders
    columns:
      units: {type: integer, label: On order, unit: units}
```

```yaml
# A page's table, after its own columns:
      - {from: purchasing.on_order, column: units}
```

The page draws first. The person's browser then sends `POST <origin><path>` with
`{"contract": "trial-1", "keys": [...]}`, the rows on the screen, 200 at most, and a
token for that part alone, whose `use` is `part:on_order`. A masked or empty key is
never sent. The app answers `{"rows": {"A-1": {"units": 3}}}` within 10 seconds, in
512 KiB at most, each value `null` or of its column's type. `provides()` of
`@metrics-book/app/server` does the preflight, the headers, the token and the keys:

```ts
const { provides } = metricsBook({ stack, origin });
return provides(request, "on_order", async ({ person, keys }) => ({ "A-1": { units: 3 } }));
```

A live column or figure has no sort, filter or total, and no file holds it: give the data
to the warehouse with a feed for those. See mb help mixing for when to use which.

## Views on a page

A view is a piece of the app's own screen that a page of the project holds as a block:

```yaml
views:
  order_timeline:
    path: /views/timeline?sku={key}
    entity: products.product_sku    # {key} is this entity's key
    permission: see_orders
    takes: [period, category]       # period, or a dimension filter of the page
```

```yaml
# A block of pages/.../[product_sku].yml
- app: {view: purchasing.order_timeline, height: 400}
```

- `height` is what the block opens at, 120 to 800 and 400 when left out. The view's page
  may then ask for 60 to 800 with `mb.height(px)`. A page holds three views at most.
- `entity` puts the view on that entity's page alone. A `path` with `{key}` names one.
- `takes` adds the page's choices to the address: `period_from` and `period_to`
  (YYYY-MM-DD, both days included) for `period`, else `<filter>=<value>` once for each
  chosen value. `compare` and `currency` are not taken.
- A tagged `entity` or taken filter needs its tag under `unmask`, and then the person's
  own right decides. A name is under `provides` or under `views`, not both.
- The view's page has a token for that view alone: `use` is `part:order_timeline` and
  `permissions` the view's one. It gets `mb.token()`, `mb.can`, `mb.height`, `mb.notice`
  and `mb.open` for the listed `links`. It gets no `mb.read`, `mb.records` or actions:
  those are refused with `not_available`, and a person opens the app for them.
- A PDF, a message and `get_page` say "A view from Purchasing is not in this file."
- The view's answers name Metrics Book in `frame-ancestors`, as a screen's do.
- The app's server takes the view's token with `part(request, "order_timeline")` of
  `@metrics-book/app/server`; `person()` refuses it.
- The view's height can change five times at once and then every ten seconds, and
  `mb.open` works on a press inside the view, with the focus there, and not within five
  seconds of a press on the page around it.

## Build the app

The package `@metrics-book/app` holds both halves, in TypeScript. npm does not have it
yet, so never install that name from npm: the starter's `package.json` names a file, and
"Get the package" in its README says how to make it.

On the server, on every request that reads or changes something:

```ts
import { metricsBook, need, Refused } from "@metrics-book/app/server";
// Once, at start. origin is the one in apps/<name>.yml, or in APP_ORIGINS.
const { person } = metricsBook({ stack: "https://metrics.example.com", origin: "https://purchasing.example.com" });
const who = await person(request); // 401 or 503 when it throws Refused
need(who, "edit_orders");          // 403
```

`who` has `id`, `email`, `name`, `permissions`, `attributes` and `visit`. Answer a
`Refused` with `error.response()`, or with its `status` and `body`. The permission is
checked here and not in the page: `mb.can` only hides a button.

On the page, at the top of its first module script and before any `await`:

```ts
import { connect } from "@metrics-book/app/browser";
const mb = connect({ stack: "https://metrics.example.com" });
const { theme, language, path, labels } = await mb.ready;
const answer = await mb.fetch("/api/orders"); // with a fresh token, own origin only
```

`labels` has the file's words for each permission: say `labels[name]` to a person the
server refuses, not the name. `mb.on("theme" | "path" | "permissions", listener)` says what changes later, and `mb.on("ended", listener)` that the person signs out or may no longer
open the app. The page must say hello before its `load` event ends, and
`connect` does. Without the package it posts `{type: "mb.hello", contract: "trial-1"}` to its parent window and gets one
port back. On `pagehide` it then posts `{event: "leaving"}` over that port, unless the
event's `persisted` is true. Otherwise its title can stay over the next page.

An app whose server draws its pages, or that has a sign-in of its own today, may keep the
person signed in with a cookie. The page of any other app sends its token with `mb.fetch`
and needs none:

```ts
const { person, session } = metricsBook({ stack, origin });
if (path === "/metrics-book/session") return session(request); // on the server
const { held } = await mb.session("/metrics-book/session", { drawnFor }); // in the page
```

`person` then takes the token or the cookie, with nothing else changed. The page trades a
new token every 45 seconds while it is in use, and the session is over within two minutes of
the last one: at once when the person signs out, and at the next trade when they lose the
app.

- `drawnFor` is the person's `id` as the server wrote it into the page, or nothing where
  `person` refused. A page drawn for nobody or for someone else is loaded again once, so
  answer a request without a person with a page that has the script, status 200, never with
  JSON or a redirect. Show nothing before the call resolves.
- It rejects after about 20 seconds when something does not answer, and at once when the
  person may not open the app: draw that, or the page stays blank.
- `held` is false where the browser keeps no cookie in a frame: use `mb.fetch` there.
- A change by cookie needs the app's own `Origin`, so change nothing on a GET. Send a form
  that people type in with `mb.fetch`. A person's numbers need `mb.fetch` too.
- A view on a page has no session (`not_available`).

The guide below has such an app whole, in two files.

Three more things the app needs:

- `Content-Security-Policy: frame-ancestors <the address of Metrics Book>` on its page,
  and nothing wider.
- `/.well-known/metrics-book.json`, public: `contract`, the `permissions`,
  `operations` and `feeds` its code knows, and `protected`, one GET address that
  needs a token.
- A card for each row where a row does not fit, below about 920 pixels. A CSS width is
  the frame's and not the window's: beside the sidebar, 1280 leaves about 1010.

For the project's look, link one file of Metrics Book in the page:
`<link rel="stylesheet" href="https://metrics.example.com/brand/app.css">`. It holds the
project's colours and tokens as `--mb-` names, its fonts, and the kit's `.mb-` classes,
those `mb help components` shows. Those names are never renamed or removed inside a
contract. Some tokens are there only when the look chooses them (`tokens_when_chosen`
in the kit's promise): give those a fallback. Link it first: your own CSS wins without
`!important`. Apart from the root's `color-scheme` it styles nothing that does not carry
an `mb-` class, so give your page `background: var(--mb-surface)`, `color:
var(--mb-ink)` and `font-family: var(--mb-font-text)` yourself. Set
`document.documentElement.dataset.theme = theme` when you learn the theme and when it
changes; until you do, dark follows the system.

A server in another language checks the token itself: EdDSA alone, the header type
`mb-app+jwt`, the key by `kid` from `<Metrics Book>/api/auth/jwks`, `iss` your Metrics
Book, `aud` the app's origin, `use` `app` (`part:<name>` alone for a part under
`provides` or a view), `contract` `trial-1`, and `exp` with at most
30 seconds of leeway. `@metrics-book/app/vectors.json` has tokens to accept and to
refuse, to test that with, and under `cookies` the requests of an app with a session. The
guide at
[Apps with their own backend](https://metricsbook.io/docs/guides/apps-with-a-backend/)
has the check in Python.

## Stop it at once

`mb access pause app purchasing` stops the app for everyone without a deployment, and
`mb access resume app purchasing` starts it again. Both are access changes: a person's
`access:write` login, and an agent runs them only when a person tells it to.
`mb access pauses` lists what is paused, by whom, since when and why. `--reason "..."` says
why, in one line of at most 200 characters, only to those who can read Access or the audit log. Who may open the
app reads in the navigation who paused it, by display name, and never an address or the
reason. The app itself is told no name. Access has the same under Apps, with what people can do
in each app and which roles may, as the policies decide now: how many people hold each, or
"some of them" where a rule allows only some or there are too many to ask about.

While an app is paused it opens for nobody and its columns and views on our pages show
nothing. Its server gets 409 `apps.paused` from the work, people and read routes, its work is
not listed, counted or sent, and its feeds keep the last load. A press or a dry run of an
action on the app is refused (`actions.paused`), and a send that waits ends as failed with the
reason `paused`, with nothing sent. It ends when the sender or the api next reaches it, so
until then it can still show as pending. Nothing is deleted: open work
is listed again when the app is resumed. A message that was due meanwhile is not sent later.
A page that was open loses its frame at its next token or `mb.read`, or its next call of
`records`, `open` or `action`. The shell then says that the app is paused and that what was not
saved in it is lost. Until then it can stay on screen and talk to its own server.
A token given before the pause works for the rest of its minute, and what the app does in
sessions of its own goes on. The metrics its service account may query as any account are not
stopped: revoke its key for that.

## Run and check it

- `mb dev up --app purchasing=http://purchasing.localhost:5174` opens the app from
  this machine in the development stack. Start the app yourself, with the stack's
  address and that origin. The option is for that start alone.
- `mb apps verify purchasing --stack https://metrics.example.com` asks a running app
  for its manifest, its `frame-ancestors` and a 401 to no token and to four wrong ones.
  Each view's path, with `{key}` as `verify`, is held to the same `frame-ancestors`.
  Each part under `provides` gets a browser's preflight and the same: a 401 to no
  token and to four wrong ones. Each feed must answer 401 to no credential and to a
  wrong one.
  With `--stack`, `frame-ancestors` names that address and no other site.
  Add `--url http://purchasing.localhost:5174` for the one on this machine. A pass
  shows that the app checks the signature. The audience and the time of a well signed
  token are proven by the app's own tests on `vectors.json`.

### See it at every size

`mb apps preview purchasing --json` takes pictures of the app in the shell of this
checkout's own development stack, at 1920x1080, 1280x800, 768x1024 and 375x812, light
and dark, or in the one theme the project offers. Read the PNGs it lists and:

- `findings`, in the words of `mb page preview`: `kit.render.overflow` (wider than the
  screen or the app's frame), `kit.render.contrast`, `apps.not_answering`,
  `apps.preview_font_missing` (a font family of the page loaded from none of its
  sources, which a browser hides by drawing another) and `styles.class_unknown` (an
  `mb-` class that `/brand/app.css` does not promise, a warning). What is wrong in the
  app exits 1.
- `typed_colours`: each colour the app's own CSS holds by hand, with the nearest token.
  Hints only: they refuse nothing, but such a colour does not follow the project's.
  `null` where the CSS could not be read in time.
- `blocked`: its browser reaches the stack and the app alone, and lists what else was
  asked for. `console_errors` lists what the pages logged.

It needs the stack started with `mb dev up --app`, and Playwright with its Chromium,
about 200 MB: without them it refuses and prints the one command that installs both.
`--role viewer` looks as a dev person who holds the role, `--path` opens another of the
app's addresses. It changes no access.

### Try an operation on your machine

`mb apps try purchasing` lists the operations. This sends one, signed as an action sends it,
to the app running on your machine:

```sh
mb apps try purchasing receive_order --object PO-1042 \
  --app purchasing=http://purchasing.localhost:5174 --json
```

- It signs with `CONNECTION__PURCHASING__SIGNING_KEY` from the project's `.env.local`, which
  is gitignored, and never with a deployment's. A person adds it, and starts the app with the
  same value as `METRICS_BOOK_SIGNING_KEY`. A refusal prints the command.
- It sends to `localhost`, `127.0.0.1`, `[::1]` or a name under `.localhost`, which is never
  looked up, follows no redirect and uses no proxy. A deployed stack is refused.
- The person is invented, with the id `mb-apps-try`. Add values with `--field name=value`
  and `--attribute name=a,b`.
- `--expect done`, the default, fails unless the app answers 2xx. `--expect refused` sends a
  wrong key, a time outside the five minutes and another operation, each to be answered 4xx,
  then one good send twice with the same id, to be answered 2xx and the same both times.
- It decides nothing about who may do it: `mb actions test` does.

### Deliver a press to an app on your machine

A development stack starts no sender for actions, since it has no sender login, and a
sender would not reach your machine. This delivers what was pressed there, until you stop
it:

```sh
mb apps try purchasing --queued --watch \
  --app purchasing=http://purchasing.localhost:5174 --json
```

Press an action of the app in the panel, and it ends as done in a moment, there and under
Sent.

- Without `--watch` it delivers what waits now and ends. It fails unless each send is done.
  With `--watch --json` it prints one result document a line, for each send, with `ok`
  false and its refusal where the send is not done. A watch that cannot ask what waits
  asks again a few times, and then ends.
- It works on the running `mb dev up` stack of this checkout alone, on a local Docker
  engine, with the same key and to the same addresses as above.
- The person, the object and the fields are the real ones, and so are the checks. The
  database lets a send go once, as it does for the sender. A pause, a lost role or value,
  or ten minutes of waiting end it unsent, as `not_sent`, and Sent says why.
- `outcome` is `done` for a 2xx and `refused` for a 4xx. `unknown` is any other answer, or
  none after the request left: look in the app before you press again. `not_reached` is an
  app that does not run. None of them is sent again.
- A send to a connection is never delivered by it. It says `left_waiting`, and the send
  stays in the queue.
- Sent says for a day that such a send was delivered on this computer and not by the
  server.

Cerbos decides with three policies: `app` (`open`), `app_permission` (`hold`) and
`app_service` (`set_work`, `list_people`, `read`). A project from before them
runs `mb access policies sync`; without them every app is denied.

A person's assistant is asked about once more, with a fourth, `assistant`
(`access/policies/assistant.yaml`): `look` for what reads, `ask` for what changes
something. An assistant is a connector, `mb` and a frontend of `access/apps.yml` that
does not say `used_directly: true`. Both answers must be yes, so a rule there only takes
away. A rule that denies says `roles: ["*"]` and names a role in its condition
(`"support" in P.roles`), because Cerbos decides each role of a person by itself and
takes the first that allows (`assistants.deny_by_role`). To keep an app from every
assistant, under the shipped rule:

    - {actions: [look, ask], effect: EFFECT_DENY, roles: ["*"],
       condition: {match: {expr: R.attr.app == "payroll"}}}

A rule about one action reads `R.attr.action == "remove_order"` and holds on every
question of it: who may run it, the app permission it takes, the record it writes and
its own policy. `R.attr.kind` and `R.attr.name` are always those of the thing asked
about, so a rule on a record type or a permission holds also where an action asks. An
action on an app's operation is asked about as the `app_permission` it takes, never as
the kind `action`: use `R.attr.action`.

`mb check` refuses a rule that withholds a metric by its name
(`assistants.metric_by_name`: tag its columns), one about a client nobody declared
(`assistants.client_unproven`), a deny for a named role, a deny about something the api
never asks (`assistants.never_asked`) and a project without the file
(`assistants.policies_outdated`: `mb upgrade` adds it). It warns about a second
`EFFECT_ALLOW`, which narrows nothing (`assistants.allow_without_effect`).

`assistants: look` on a read gives it to a person's assistant as a tool, where the person
switches the app on for it: `mb help assistants`.

`mb verify` lists which roles gain or lose a permission, what a permission
covers and unmasks, and each other key of the file that changed, such as
`origin` or `attributes`: for a pull request with `--permissions-from`, and after
a deploy from the baseline's commit. It evaluates no policy (`mb help verify`).

`mb apps list` and `mb apps show <name>` read the files, and `mb check` refuses a
wrong one, naming what is nearest.
