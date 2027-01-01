---
title: Apps with their own backend
description: Declare a tool that has its own backend, who may use it and what each role can do there.
---

A company also needs tools to act on its numbers, such as one to order stock or approve an invoice. You declare such a tool in one file, `apps/<name>.yml`. The file says which screens the app has, what a person can do there and which roles may.

An app you list in `shell.yml` stands in the sidebar for the people who may use it, and opens in a frame on its own origin. Its backend can ask who the person is and what they may do there.

## What works in this version

- The app's screens in the sidebar and on the home
- An action that writes to the app (`operations`, `actions`), from its own page, with `mb actions run` or [from a table's row](/docs/guides/pages/#act-in-an-app-from-a-table-row)
- A token that says who the person is, what they may do and the `attributes` you list
- Governed numbers under `reads`, for the app's page and its server
- A metric of those reads [written and explained as on a page](#write-and-explain-a-metric)
- [What waits for people](#tell-people-what-waits) (`work`): under Waiting for you on the inbox page and as a number beside the app's entry
- The record types under `records`
- Tables the app gives back (`feeds`), loaded each hour into `raw_<app>`, and [the models and dataset](#make-metrics-of-a-feed) of each
- Opening the pages under `links`, for a person who may see them, and [another app](#open-another-app)
- [Live columns and figures](/docs/guides/pages/#show-live-columns-from-an-app) in a page's table or tiles (`provides`)
- [Views](#put-a-view-on-a-page) of the app as a block on a page (`views`)
- [A table's row that opens the app](/docs/guides/pages/#open-an-app-from-a-table-row) (`opens`)
- Pausing the app for everyone at once, without a deployment: **Apps** in Access, or `mb access pause app purchasing`


## Start from a working app

```bash
mb apps new purchasing --starter ../purchasing \
  --origin https://purchasing.example.com --owner supply@example.com
```

This writes `apps/purchasing.yml`, with each key explained, two actions, and a small working app to a folder of its own. The app is for purchase orders: a list of them, a new order that saves itself as you work, and one order with what has happened to it. Sending and receiving are actions, which the person confirms in Metrics Book. Sending calls a supplier's API, and a pretend supplier in the starter answers it until you put a real one in its place. The server checks the person on every request, and the tests come with it. The app also gives its orders to the warehouse as a feed, and `secrets.yml` gets the name of the token that reads it. Take the `#` away from `reads` in `apps/purchasing.yml`, name metrics your project has, and each product of an order shows what is on hand. It is written in TypeScript and runs on Node 24. The answer lists what is left to do. `--dry-run` shows every file and writes none. Without `--starter` you get the file alone, for an app you have already.

The [starter](https://github.com/enum-studio/metrics-book/tree/main/examples/app-starter) uses the package `@metrics-book/app`. It has the check for your server and the calls for your page. The package is not on npm yet. The app takes it from a file you make once from Metrics Book's repository, as the starter's README says under [Get the package](https://github.com/enum-studio/metrics-book/tree/main/examples/app-starter#get-the-package).

The folder for `--starter` is outside the project's own folders, such as `apps/` and `transform/`: those hold what `mb check` reads.

## Declare an app

```yaml
# apps/purchasing.yml
label: Purchasing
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

`mb help apps` explains every other key: what the app may read, the actions it accepts, the live columns it gives a page and the tables it gives back.

## Decide who can do what

A permission is something a person can do, in words a manager would use.

- Only the roles in `roles` hold it. An administrator does not hold it by being one. Name `admin` where admins should.
- A permission without `roles` is held by nobody, and `mb check` warns.
- `writes: true` marks a permission that changes something.
- `sensitive: true` marks one that shows what most colleagues should not see. `mb check` refuses it for `viewer`, the role everyone has.

When somebody gains a sensitive permission, by an assignment, a team's group, a sign-in rule or a deployment, the audit records it and the app's `owner` is told in their inbox. Give `owner` the address of somebody who signs in here, or nobody is told. An administrator cannot give one to themselves while another administrator could: the refusal names who. If those others were suspended in the last 24 hours, the change passes, and the audit and the owner's notice name them. `--preview` on a change of `mb access` says before it is made what it opens, for whom, and who is told. On Access, a change that gives a sensitive permission shows this and asks first, and one that would give you one says who can make it. Removing and suspending never ask.

A person who holds none of an app's permissions cannot open it. [Access policies](/docs/guides/access-policies/) decide this in Cerbos, with the policies `app.yaml`, `app_permission.yaml` and `app_service.yaml`.

Metrics Book records who opened an app, with which permissions, and every action that passes through it. What the app does itself, and what a person does inside it, is in the app's own log, not in Metrics Book's.

Roles are not always fine enough, such as when only one desk may approve. Give the permission a policy of your own with `policy: own_desk`, in `access/policies/actions/own_desk.yaml`. It is asked on top of the roles, so it can only narrow who holds the permission. It reads the person, the values assigned to them and the app. Your app's backend decides for each object, such as whether this buyer may approve this order. `mb access policies new own_desk` writes a start, and `mb check` asks for a test that allows and one that refuses. While the file is missing, nobody holds the permission. `mb help apps` shows the file.

## Show it in the sidebar

```yaml
# shell.yml
groups:
  - name: Supply
    pages:
      - {app: purchasing, screen: orders}
```

`{app: purchasing}` without a screen opens the first screen the person may use. To turn every app off, run `mb shell sections off apps`. The two go apart: a project with the `pages` section off keeps its apps in the navigation.

A screen of an app can also be the front screen of a section, such as Home: see [Choose each part of the screen](/docs/guides/pages/#choose-each-part-of-the-screen).

## Make the app's page ready

Metrics Book opens the app's page in a frame. The page needs three things:

- **Its server allows the frame:** `Content-Security-Policy: frame-ancestors https://metrics.example.com`, with the address of your Metrics Book and nothing wider.
- **It says hello before its `load` event ends.** `connect` does, when you call it at the top of the page's first module script. A page that says nothing for 10 seconds is shown as not answering.
- **It sends the person's token with each call to its own server.** `mb.fetch` does.

```ts
import { connect } from "@metrics-book/app/browser";

const mb = connect({ stack: "https://metrics.example.com" });

const { theme, language, path, labels } = await mb.ready;
const answer = await mb.fetch("/api/orders");
if (await mb.can("edit_orders")) drawButton();
```

`mb.can` decides whether to draw a button. It protects nothing: the server decides again at the click. The [package's page](https://github.com/enum-studio/metrics-book/tree/main/packages/app) lists every call and every refusal.

The server refuses a permission by its name, `edit_orders`. Pass that name to `mb.missing("edit_orders")` and Metrics Book says it in its own panel: "You can't do this in Purchasing. Ask an administrator for: Create and change purchase orders." The words come from your file, never from the app. It refuses a permission the person holds, and a view on a page has no such call. It also refuses while your page does not have focus or a panel or dialog of Metrics Book's is open, and it says each permission once until your page is opened again. `labels` holds the same words for a page that says it itself.

`mb.records(type, keys)` reads the records of a type listed under `records` on the keys you give. To list records you cannot name by key, such as every open follow-up, call `mb.recordList(type, {where: {status: "open"}})`. It takes [the filters an HTML report takes](/docs/guides/pages/), answers one page and a `next_cursor`, and needs no press. Both read with the person's own access, row rules and masks.

A list hands your app the key of each record. Where the type's key column carries a policy tag, `mb.recordList` is refused, also for a person who may see that column: a tagged column never reaches an app's origin in the clear. `mb check` accepts such a type under `records`, because `mb.records` works on the keys your app already holds, and so does `mb.recordList` with a `key`. What people typed in a record's fields arrives as they typed it, so keep a tagged value out of a note's text.

One person's apps may ask for 120 tokens a minute, and their browser may read records 600 times a minute. The operator can change both, with [`MB_APP_TOKENS_PER_MINUTE`](/docs/deploy/vm/#app-token-allowance) and [`MB_RECORD_READS_PER_MINUTE`](/docs/deploy/vm/#record-read-allowance).

## Show governed numbers

An app shows the same numbers as the rest of Metrics Book, without a query and without a copy of the data. Its file says which:

```yaml
# apps/purchasing.yml
reads:
  stock:
    permission: see_orders
    rows: products.product_sku
    metrics: [stock_on_hand, average_daily_units_sold]
    filters: [products.category]
```

The app's page asks for a read by name:

```ts
const stock = await mb.read("stock", { keys: ["A-1", "A-2"] });
```

The answer is what a table on a page would show this person: their rows and masks, each value as a short and a full text, the metric's name, unit and direction, what is left out and how fresh it is. `mb.read` takes `keys`, `filters` and a `period`. It takes no query, so the app can show only what its file names, and the file is reviewed in git. The answer's `period` names the days it covers. On 1 January `month_to_date` covers December, as on a page, and `period.stepped_back` holds the sentence that says why. Show it beside the numbers. A metric's page lists the apps that read it.

A tagged column is masked, even for a person who may see it, because the values leave for the app's origin. A read that lists the tag under `unmask` leaves it to the person's own right. A tagged `rows` or filter dimension needs that listing, or `mb check` refuses it.

A date stays `YYYY-MM-DD`, and the app words it. A read over two datasets whose rows do not fit its limit is refused: send `keys` or filters, or split the read.

### Write and explain a metric

A read's cells come written. For a figure your page works out, and for the names on your screen, ask Metrics Book, so they read as they do on a page:

```ts
const text = await mb.format(1234, "stock_on_hand");
const moved = await mb.change("stock_on_hand", 1234, 1100); // text, arrow, tone
await mb.metricName(document.querySelector("#on-hand-title")!, "stock_on_hand");
```

`mb.format(value, name, true)` writes a large number short, as a tile does. The metric is one of the app's reads, named as in the file, or `dataset.metric` where two datasets share the name. `mb.change` takes the number and the one it is compared with. A rate changes in points, and `"number"` as a fourth argument gives the difference. `tone` is `better`, `worse` or `neither`, by which way is good for the metric. Draw the text yourself. Take the cells of a table from `mb.read`, which come written.

`mb.metricName` makes the element the metric's name. Pointing at it or reaching it with the keyboard shows what the metric means. A press keeps the card open with the way to the metric's page. Metrics Book draws the card over your page, and your page is told nothing of it. Name a `span`, a link or a button, not a heading or a table cell.

A metric the person may not see, one outside your reads and one that does not exist are refused alike: `mb.format` and `mb.change` with `forbidden`, and `mb.metricName` answers `false` and leaves the element as it was. As in a drawn block, a metric of a dataset with row rules has no words, so it is refused too.

These three calls ask whether the app is paused at most every 10 seconds, so a page may write a hundred numbers in a row. A pause, or a right that is taken away, reaches them within 10 seconds. Every other call that reads, sends or opens something asks each time.

### The app's server

The server asks with the API key of the app's `service_account`, and the person's token beside it:

```ts
import { numbers } from "@metrics-book/app/server";

const figures = numbers({
  stack: "https://metrics.example.com",
  app: "purchasing",
  key: process.env.METRICS_BOOK_KEY!,
});
const stock = await figures.for(who).read("stock", { keys: ["A-1"] });
```

The answer is the person's. Both are needed: the key alone answers with the service account's own numbers, for work no person waits for, and the token alone is refused. Ask again on the server for any number it acts on, since a browser can change what a page sends.

A person may make 30 reads of one app a minute, and a read answers at most 1000 rows for at most 200 keys. A read of two datasets runs two queries and counts twice. Every query of a read also counts against the person's query rate. The app's server sends at most 1200 calls a minute, for all people together, and one person's loop stops at their own limit first. The operator can [change the limits](/docs/deploy/vm/#app-read-allowance).

## Open another app

An app's page may open what another app lists under `opens`, such as a supplier from a purchase order. List it under `links`, beside the pages:

```yaml
links:
  - products/[product]
  - { app: suppliers, opens: supplier }
```

```js
await mb.open("S-204", { app: "suppliers", opens: "supplier" });
```

The key fills `{key}` in the entry's path, as one part of the address. An entry whose path has no `{key}` takes `null`. Metrics Book opens it only on the person's own press, for someone who holds the entry's permission in the other app, and while neither app is paused. A refusal says which of these it was, except that a link to an app the person cannot open is refused as one the file does not list: the screen is not told of that app. `mb check` refuses a link to an app or an entry that is not there (`apps.unknown_app`, `apps.unknown_open`).

## Act from the app's page

List actions of the project under `actions` in the app's file, and the page may ask for one when a person presses a button:

```js
// On one object, by its key:
await mb.action("receive_order", { key: "PO-1042" });
// Starts from nothing (does: create, or does: read without entity), so no key:
const { id } = await mb.action("create_product", {
  fields: { title: "Linen trousers" },
});
const { status, result, masked } = await mb.sent(id);
```

Metrics Book shows the person the values in its own dialog, and sends nothing before they confirm. Where the operation has an `entity` and your pages label its rows, the dialog says what the key is called, such as `For Purchase order 7 (PO-1042)`, read from the warehouse as that person. A key they may not see there is refused before the dialog opens. A key that no row has yet, such as of an order your app made a moment ago, goes on: the api tells the dialog that it is not in our data yet, so the person checks the number. Where a row rule is on the entity's data, or the action needs the row (`from_row`, `decide_on: row`), such a key is refused as one they may not see until the next load brings it. The page is never told the name. One dialog says everything, also that a delete deletes: `mb.action` waits while Metrics Book asks its API first, so keep your own button busy until it answers. The person is asked a second time only where the row changed before they pressed. Where they may not do it on that row, the dialog says so, and the call ends as `cancelled`. A key with an action that starts from nothing, or none with any other, is refused with what to do.

A field of `type: row` or a `choice` with `options_from` is held by the API as for any press: a row the person may see, and a choice from their own last answer of the read. So where your page gives such a choice, run the read first with `mb.action` and wait for `mb.sent` to say done. Run it with no field typed: only such an answer counts. The key of a picked row that has a policy tag goes only where the operation's `unmask` names the tag and the person sees it in the clear (`actions.key_held`). `mb help actions` says how both are declared.

`mb.sent` says where the send stands and what it gave back, for 24 hours. While the app is paused, or once the person may no longer open it, it answers nothing.

In an app's frame every column with a policy tag arrives masked, also for a person who sees it in Metrics Book: the page is another origin. `masked` names those columns. Only a read under `reads` may leave a tag to the person's own right, with `unmask`.

## Put live columns on a page

A page of the project can show a few of the app's facts beside its numbers, such as what is on order now. The app declares them under `provides`:

```yaml
provides:
  on_order:
    path: /metrics-book/provides/on_order
    by: products.product_sku          # the field the rows are matched on
    permission: see_orders            # who may see them
    columns:
      units: {type: integer, label: On order, unit: units}
```

A page's table takes a column after its own. Its `rows` is the part's `by`:

```yaml
- table:
    rows: products.product_sku
    columns:
      - {metric: stock_on_hand}
      - {from: purchasing.on_order, column: units}
```

The page draws its numbers first and never waits for the app. The person's browser then asks the app for the rows on the screen, at most 200 keys in a request, with a token for that one part. A key that is masked or missing is never sent. An app that does not answer in 10 seconds, or answers something else than the file declares, shows "isn't answering" once over its columns, with Try again. Answer `null` where there is nothing, which the page writes as "None"; leave a row or a column out, or answer an empty text, to leave the cell empty. A tile then says "Unknown". A live column has no sort, filter or total, and it is not in a CSV, a PDF, a message or an assistant's answer. A CSV, a PDF and `get_page` say that it is missing. The exception is the CSV link a drawing of a `draw` table reads: where that link is the stored result's own file, the file holds no note. Give the data back as a feed for those. A table with `draw` gets the values in the drawing's data. A table with a list of `rows` takes none.

A tile takes a column too, after the block's own metrics:

```yaml
- kpi_tiles:
    metrics:
      - {metric: sales}
      - {from: purchasing.ad_spend, column: today}
```

A part without `by` is one figure on any page: the browser sends `"keys": [""]` and the app answers `{"rows": {"": {"today": 1250}}}`. A part with `by` stands on the entity page of that field and is asked with the open entity's key.

The app answers its path with `provides` of `@metrics-book/app/server`, which handles the browser's preflight, the headers that let your Metrics Book's origin alone read the answer, and the token:

```ts
const { provides } = metricsBook({ stack, origin });

if (new URL(request.url).pathname === "/metrics-book/provides/on_order")
  return provides(request, "on_order", async ({ person, keys }) => ({
    "A-1": { units: 3 },
  }));
```

A server in another language does the same. It answers `OPTIONS` with `Access-Control-Allow-Origin` set to your Metrics Book's origin, `Access-Control-Allow-Methods: POST`, `Access-Control-Allow-Headers: authorization, content-type`, `Access-Control-Max-Age: 600` and `Vary: Origin`, and never `Access-Control-Allow-Credentials`. The `POST` carries `Authorization: Bearer <token>` and `{"contract": "trial-1", "keys": ["A-1"]}`. It checks the token as below, but for `use`, which is `part:on_order` and nothing else, and answers `{"rows": {"A-1": {"units": 3}}}` in 512 KiB at most, with the same `Allow-Origin` and `Vary`.

## Put a view on a page

A view is a piece of the app's own screen that a page of the project holds as a block, such as the timeline of one product's orders on that product's page:

```yaml
views:
  order_timeline:
    path: /views/timeline?sku={key}
    entity: products.product_sku      # {key} is this entity's key
    permission: see_orders            # who may see it
    takes: [period, category]         # period, or a dimension filter of the page
```

```yaml
- app: {view: purchasing.order_timeline, height: 400}
```

`height` is what the block opens at, from 120 to 800, and the app's page may then ask for 60 to 800. A page holds three views at most. A view with `entity` stands on that entity's page. The address carries the key, and for each name in `takes` the reader's choice: `period_from` and `period_to`, or `<filter>=<value>` once for each chosen value.

The view's page gets a token for that view alone, with `use` set to `part:order_timeline` and the view's one permission. It may ask for its height, show a notice and open what is listed under `links`. It reads no numbers and no records: open the app for those. A tagged entity or filter needs its tag under `unmask`, and then the person's own right decides. A reader without the permission sees one line in the block's place. A PDF, a scheduled message and `get_page` say that the view is not in them. `mb apps verify` checks that each view's page names your Metrics Book in `frame-ancestors`.

## Give tables back

What people do in the app becomes data when the app gives its tables back. Declare each one under `feeds` in `apps/purchasing.yml`:

```yaml
feeds:
  orders:
    path: /feeds/orders
    key: id
    full: weekly
    columns:
      id: {type: text, description: The order's number}
      total: {type: decimal, unit: EUR, description: What we pay}
      changed_at: {type: timestamp, description: When the order last changed}
```

`secrets.yml` needs the name `SOURCES__PURCHASING__TOKEN` with `used_by: [jobs]`, which `mb apps new` writes. A person makes the value, such as with `openssl rand -hex 32`, sets it with `mb secrets set`, and gives the app the same one. The app answers nothing without it.

Each hour the `feeds` job asks the app and loads the rows into `raw_purchasing.orders`. On a development stack, `mb dev run feeds` does it now. The request is `GET /feeds/orders?after=<token>` with `Authorization: Bearer <the value>`, and the answer is:

```json
{"contract": "trial-1", "rows": [{"id": "A-1", "total": "12.50", "changed_at": "2026-12-23T09:30:00Z"}], "after": "42", "more": false}
```

- `after` is your own text, at most 1,024 characters. We store the last one and send it back the next time. Use a number that goes up with every change, not a time: two rows saved in the same moment would be one too few. Without `after` in the request, answer with the whole table.
- `more: true` asks for the next page at once. A page holds at most 5 MiB and must come within 30 seconds. An app gets 5 minutes, 2,000 pages and 1,000,000 rows a run.
- A deleted row is `{"id": "A-1", "_deleted": true}`. The whole table is also read again as often as `full` says, so a deletion you forgot to report does not stay.
- Every declared column is in every row, with `null` where there is no value. A `decimal` and a `text` are strings, an `integer` is a whole number, a `date` is `"2026-12-23"`, and a `timestamp` has an offset.

`feed` of `@metrics-book/app/server` does the token, the pages and the answer. You give it the rows whose change number is above `after`, lowest first:

```ts
import { feed } from "@metrics-book/app/server";

const orders = feed({ token: process.env.METRICS_BOOK_FEED_TOKEN });

if (new URL(request.url).pathname === "/feeds/orders")
  return orders(request, async ({ after, limit }) =>
    (await ordersChangedAfter(after, limit)).map((order) => ({
      change: order.change,
      row: { id: order.id, total: order.total, changed_at: order.changedAt },
      deleted: order.deleted,
    })),
  );
```

Take the change number from one counter row, in the transaction that changes the order. A database sequence is not enough: a transaction that is still open can hold a lower number than one already read, and its row would be missed until the next whole table.

A wrong value, a redirect or an app that does not answer fails that feed. Its last good table stays, the chain builds from it on time, and the run names the feed, the rule and the column, never the value. The job calls only an https address on the internet, so it skips an app on your own machine.

A model reads the table as a dbt source, `raw_purchasing.orders`. The table is there, empty, before the first load. If the warehouse cannot make it, the chain says so in its run and goes on. If `raw_purchasing` belongs to another project, the chain stops before it builds anything from it.

### Make metrics of a feed

```bash
mb apps feed purchasing --domain supply --dry-run
```

This writes the dbt source, a staging model, a mart with a contract, the semantic model and a dataset for each feed, with the descriptions and policy tags of its columns. Without `--dry-run` all of it is written, or nothing. `--domain` is a domain of `access/domains.yml`. It decides who reads the numbers, so the command asks and never guesses.

A true or false column gets `is_` in front, a day ends in `_date`, and a moment ends in `_timestamp` and is in UTC. The key becomes text. The dataset starts with one metric, the number of rows. Which columns add up is something only you know: a total does, a price or a share does not. Add those metrics yourself, or ask your agent to, then run `mb check`.

A feed or a column named after a word of SQL, such as `order`, `group` or `user`, is refused. Rename it in the app and in its file.

The command never changes a file that is there. When the app gets another feed later, `mb apps feed purchasing --domain supply --feed suppliers` writes that one beside the first.

## Tell people what waits

The app's server says what waits for its people, with the API key of its `service_account`. Name the work and what it opens in `apps/purchasing.yml`:

```yaml
opens:
  order: {path: "/orders/{key}", permission: see_orders}
work:
  order_to_approve: {label: Orders to approve, screen: orders}
```

```ts
import { work } from "@metrics-book/app/server";

const waiting = work({
  stack: "https://metrics.example.com",
  app: "purchasing",
  key: process.env.METRICS_BOOK_KEY!,
});
await waiting.set("order_to_approve", "PO-1042", {
  for: { permission: "edit_orders" },
  title: "PO-1042 to Example Supplier",
  open: { name: "order", key: "PO-1042" },
  due: "2027-01-04",
});
await waiting.done("order_to_approve", "PO-1042");
const { people, complete } = await waiting.people("edit_orders");
```

`PO-1042` is your own key: set it again to change it, and end it when nobody has to act. The title is one line of at most 140 characters and holds no web address: `://` and `www.` are refused, since `open` is the way to the piece. `for` is a permission, or up to 50 `people` by id. A person sees a piece only if it is for them and they hold the permission of what it opens and of the screen in the file. `people` gives the id, the name and the permissions of those who hold one, never an address. `complete` is false when more people have access to Metrics Book than were looked at.

## Check who is asking, on every request

The page runs in someone's browser, so nothing it says can be trusted. The server checks the token and then the permission, on every request that reads or changes something:

```ts
import { metricsBook, need, Refused } from "@metrics-book/app/server";

const { person } = metricsBook({
  stack: "https://metrics.example.com",
  origin: "https://purchasing.example.com",
});

export async function handle(request: Request): Promise<Response> {
  try {
    const who = await person(request);
    need(who, "edit_orders");
    return Response.json(await saveOrder(request, who.id));
  } catch (error) {
    if (error instanceof Refused) return error.response();
    throw error;
  }
}
```

A refusal is 401 for the token, 403 for a permission and 503 when the public keys cannot be read. Store `who.id` as the person's key: an address and a name can change.

A token lives one minute, and the check allows 30 seconds for clocks that differ. So a role you take away stops working in the app within 90 seconds, or two minutes where your server's clock is 30 seconds behind.

### When your server draws the pages

A link, a picture or a download cannot carry a token. An app that draws its pages on its server, or that has a sign-in of its own today, keeps the person signed in with a cookie instead. An app whose page asks for everything with `mb.fetch` needs none, and the starter has none.

This is such an app, whole, in two files. The server draws a list of orders and one order, on Node's own server:

```ts
// server.ts: install @metrics-book/app from its file, as above, then node server.ts
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import {
  metricsBook,
  need,
  type Person,
  Refused,
} from "@metrics-book/app/server";

const stack = "https://metrics.example.com"; // your Metrics Book
const origin = "https://purchasing.example.com"; // `origin` in apps/purchasing.yml
const { person, session } = metricsBook({ stack, origin });

const orders = new Map([
  ["PO-1042", "open"],
  ["PO-1043", "open"],
]);

const escaped = (text: string) =>
  text.replace(/[&<>"']/g, (each) => `&#${each.charCodeAt(0)};`);

/** A page, with the id of the person it is drawn for: page.js needs it. */
const page = (who: Person | undefined, content: string) =>
  new Response(
    `<!doctype html>
<meta charset="utf-8">
<title>Purchasing</title>
<script type="module" src="/page.js"></script>
<body hidden data-person="${escaped(who?.id ?? "")}">
${content}
</body>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": `frame-ancestors ${stack}`,
      },
    },
  );

const script = async (address: string | URL) =>
  new Response(await readFile(new URL(address), "utf8"), {
    headers: { "Content-Type": "text/javascript; charset=utf-8" },
  });

function content(id: string | undefined): string {
  if (id === undefined)
    return `<h1>Orders</h1>${[...orders]
      .map(([id, state]) => `<p><a href="/orders/${id}">${id}</a>: ${state}</p>`)
      .join("")}`;
  return `<h1>${escaped(id)}</h1><p>${orders.get(id) ?? "There is no such order"}</p>
<form method="post" action="/orders/${encodeURIComponent(id)}"><button>Receive</button></form>`;
}

async function answer(request: IncomingMessage): Promise<Response> {
  // Node and Express give a path here, not a whole address.
  const { pathname } = new URL(request.url ?? "/", origin);
  if (pathname === "/metrics-book/session") return session(request);
  if (pathname === "/page.js")
    return script(new URL("page.js", import.meta.url));
  if (pathname === "/metrics-book-app.js")
    return script(import.meta.resolve("@metrics-book/app/browser"));

  const [, id] = /^\/orders\/([\w-]+)$/.exec(pathname) ?? [];
  if (request.method === "POST") {
    need(await person(request), "edit_orders");
    if (id !== undefined && orders.has(id)) orders.set(id, "received");
    return Response.json({ id });
  }
  let who: Person | undefined;
  try {
    who = await person(request);
    need(who, "see_orders");
    return page(who, content(id));
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    // Nobody yet, or a person who lacks the permission. A page with the script
    // either way: never JSON, and never a redirect to a sign-in.
    return page(who, `<p>${escaped(error.message)}</p>`);
  }
}

createServer(async (request, response) => {
  const answered = await answer(request).catch((error: unknown) =>
    error instanceof Refused
      ? error.response()
      : new Response("It went wrong.", { status: 500 }),
  );
  response.writeHead(answered.status, Object.fromEntries(answered.headers));
  response.end(await answered.text());
}).listen(Number(process.env.PORT ?? 3000));
```

The script is the same on every page:

```js
// page.js
import { connect } from "/metrics-book-app.js";

// First, before any await.
const mb = connect({ stack: "https://metrics.example.com" });
const here = location.pathname + location.search;

// The address in Metrics Book follows the page, and the page follows its sidebar.
mb.path(here).catch(() => undefined);
mb.on("path", (path) => location.replace(path));

// A form goes with a token, so nothing typed in is lost when the cookie is over.
document.addEventListener("submit", async (event) => {
  // A search or a filter changes nothing: the browser sends it as it is.
  if (event.target.method !== "post") return;
  event.preventDefault();
  const body = new FormData(event.target, event.submitter);
  try {
    const answer = await mb.fetch(event.target.action, { method: "POST", body });
    if (answer.ok) location.reload();
    else await mb.notice((await answer.json()).message);
  } catch {
    await mb.notice("We don't know if that was saved. Look before you send it again.");
  }
});

try {
  const { held } = await mb.session("/metrics-book/session", {
    drawnFor: document.body.dataset.person,
  });
  if (!held) {
    // This browser keeps no cookie here, so the page comes with a token instead.
    const html = await (await mb.fetch(here)).text();
    const drawn = new DOMParser().parseFromString(html, "text/html");
    document.body.replaceChildren(...drawn.body.childNodes);
  }
} catch (error) {
  // The person may not open the app, or something did not answer.
  const again = document.createElement("button");
  again.textContent = "Try again";
  again.onclick = () => location.reload();
  document.body.replaceChildren(error.message, " ", again);
}
document.body.hidden = false;
```

What each part is for:

- **The first page of a visit is drawn for nobody.** The browser asks for it before there is a cookie. `mb.session` then gets one and loads the page again, once. So answer a request without a person with a page that has the script, with status 200, which `mb apps verify` asks for too. A 401 in JSON or a redirect to a sign-in ends the visit there.
- **The page says whom it was drawn for.** `drawnFor` is `who.id` as the server wrote it, or nothing. Another person may have used this browser a minute ago, or be signed in in another tab. The page is shown at once where it was drawn for the person in front of it, and loaded again where it was not. Keep it hidden until then.
- **It rejects when no session started,** and then nothing is shown unless you show it. What may pass, such as your server restarting, is tried again for about 20 seconds first.
- **Your own users.** `who.id` is the person's key: find your own user by it on each request, and make one the first time. Start no session of your own beside this one, and end one that you have: it would keep a right that was taken away, and it may be another person's. Rights come from `who.permissions`.
- **Change nothing on a GET,** and ask for a person's [numbers](#the-apps-server) in a call of `mb.fetch`: Metrics Book reads with a token of the last minute alone.

In Express the session's path is a route, and the answer is written back the same way:

```ts
app.all("/metrics-book/session", async (request, response) => {
  const answered = await session(request);
  response
    .status(answered.status)
    .set(Object.fromEntries(answered.headers))
    .send(await answered.text());
});
```

The cookie is the newest token, and the page trades a new one every 45 seconds while it is in use. What a person can do is always what the newest token says. A role you take away stops working within two minutes, also where your server's clock is 30 seconds off, and signing out of Metrics Book ends the session at once.

**Some browsers keep no cookie in a frame.** Then `held` is false, and the page above asks for itself with a token: links go on working, a picture or a download behind `person` does not. Where your app and Metrics Book are under one domain, such as `purchasing.example.com` and `metrics.example.com`, browsers keep it unless the person blocks all cookies. Under two domains it takes Chrome or Edge 126, Firefox 141 or Safari 26.2, or later.

### In Python

The same check, with [PyJWT](https://pyjwt.readthedocs.io/) 2.15.1 or later (`pip install "pyjwt[crypto]"`):

```python
import jwt

STACK = "https://metrics.example.com"  # your Metrics Book
APP = "https://purchasing.example.com"  # `origin` in apps/purchasing.yml

# Keeps the public keys for ten minutes. A token that names an unknown key makes
# it read them again, at most every 30 seconds. While they cannot be read, each
# request tries once: limit how many requests your server takes at a time.
KEYS = jwt.PyJWKClient(f"{STACK}/api/auth/jwks", lifespan=600, timeout=5)
CLAIMS = ["iss", "aud", "contract", "use", "sub", "email", "name"]
CLAIMS += ["permissions", "attributes", "visit", "iat", "exp", "jti"]


class Refused(Exception):
    """Answer it with `status`, and `body` as JSON."""

    def __init__(self, status, error, message, **more):
        super().__init__(message)
        self.status = status
        self.body = {"error": error, "message": message, **more}


def signing_key(keys, kid):
    """The public key of that name. Without readable keys nobody is let in."""
    try:
        keys.get_signing_keys()  # the ones it has, or a new read
    except (jwt.PyJWTError, ValueError) as error:
        raise Refused(503, "keys_unavailable", "Try again in a moment.") from error
    try:
        return keys.get_signing_key(kid)
    except (jwt.PyJWKClientConnectionError, jwt.PyJWKSetError, ValueError) as error:
        raise Refused(503, "keys_unavailable", "Try again in a moment.") from error


def person(authorization, keys=KEYS):
    """The claims of the person who asks, from the Authorization header."""
    scheme, _, token = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise Refused(401, "invalid_token", "Send Authorization: Bearer <token>.")
    try:
        header = jwt.get_unverified_header(token)
        if header.get("typ") != "mb-app+jwt" or "kid" not in header:
            raise jwt.InvalidTokenError("it is not an app's token")
        claims = jwt.decode(
            token,
            signing_key(keys, header["kid"]),
            algorithms=["EdDSA"],  # never the token's own word for it
            issuer=STACK,
            audience=APP,
            leeway=30,
            options={"require": CLAIMS, "strict_aud": True},
        )
        if claims["use"] != "app" or claims["contract"] != "trial-1":
            raise jwt.InvalidTokenError("it is not for this contract")
        permissions = claims["permissions"]
        if (
            type(claims["exp"]) not in (int, float)
            or not isinstance(claims["email"], str)
            or not isinstance(permissions, list)
            or not all(isinstance(each, str) for each in permissions)
        ):
            raise jwt.InvalidTokenError("a claim is not of its type")
    except jwt.PyJWTError as error:
        message = f"The token was refused: {error}."
        raise Refused(401, "invalid_token", message) from error
    return claims


def need(claims, permission):
    if permission not in claims["permissions"]:
        message = f"You can't do this. Ask an administrator for: {permission}."
        raise Refused(403, "missing_permission", message, permission=permission)
```

### In any other language

[`vectors.json`](https://github.com/enum-studio/metrics-book/blob/main/packages/app/vectors.json) in `@metrics-book/app` holds public test keys and tokens, one for each way a token can be wrong. A token is its three `parts` joined with a dot. Give your check the file's `keys`, `stack` and `origin`, and test that it accepts exactly those marked `valid`. The file needs no clock set. The Python above and the package both pass it.

A server that keeps a session takes the same token from the cookie `__Host-mb_app`, with the same check, for less than 90 seconds after its `iat` whatever its `exp` says. Anything but GET and HEAD needs your own origin in `Origin`, and a token in the header always wins. Split the `Cookie` header at `;`, strip spaces and tabs alone, and refuse two cookies of the name. Python's `str.strip()` strips more, and then takes a cookie that a page of another host under your domain planted. The file's `cookies` hold one request each: set the clock to its `now`, and take it exactly where it is `valid`.

## Say what the app knows

The app serves `/.well-known/metrics-book.json`, without a token:

```json
{
  "contract": "trial-1",
  "permissions": ["see_orders", "edit_orders"],
  "operations": [],
  "feeds": [],
  "protected": "/api/orders"
}
```

`protected` is one address of the app that answers GET and needs a token. The next command uses it.

## Check a running app

```bash
mb apps verify purchasing --stack https://metrics.example.com
```

It calls the app from your machine, holds no secret and changes nothing. It checks five things:

- The manifest names the same permissions, operations and feeds as `apps/purchasing.yml`.
- The page names your Metrics Book in `frame-ancestors`, and no other site.
- `protected` answers 401 without a token, and to four tokens it must refuse: one signed with another key, one not signed, one for another app and an expired one.
- Each part under `provides` answers a browser's preflight for your Metrics Book alone, with no credentials, and 401 to a `POST` with no token or a wrong one.
- Each feed answers 401 to a `GET` with no credential and with a wrong one.

Your Metrics Book signs none of the four tokens, so a pass proves that the app checks the signature. Test the audience and the time of a well signed token with `vectors.json`, as the starter does. An app has one minute for all of its answers.

`--url` checks another address than the file's, such as a staging one or `http://purchasing.localhost:5174`.

## Run an app on your machine

```bash
MB_DEV_PORT=8787 mb dev up --app purchasing=http://purchasing.localhost:5174
```

`--app` tells the development stack where you run the app. The file keeps its `https` origin. Give the option each time you run `mb dev up`: it is not remembered. The host is `<name>.localhost` and not `localhost`, because a browser sends the sign-in cookie of `localhost` to every port of it.

In the starter's folder, once the package's file is in it:

```bash
npm install
METRICS_BOOK_URL=http://localhost:8787 APP_ORIGIN=http://purchasing.localhost:5174 npm run dev
```

Then open `http://localhost:8787`, sign in and choose the app in the sidebar.

## Try an operation on your machine

Metrics Book sends to public `https` addresses only, so a development stack does not reach an app on your machine by itself. Send the operation yourself, signed as an action sends it:

```bash
mb apps try purchasing                      # lists the operations
mb apps try purchasing receive_order --object PO-1042 \
  --app purchasing=http://purchasing.localhost:5174 --json
```

It signs with `CONNECTION__PURCHASING__SIGNING_KEY` from the project's `.env.local`, which is gitignored. A person adds it, and starts the app with the same value as `METRICS_BOOK_SIGNING_KEY`; a refusal prints the command. It never uses a deployment's key, sends to this machine alone and refuses a deployed stack. `--expect refused` checks that the app refuses a wrong key, an old time and another operation, and answers a repeated send as the first. It says nothing about who may run the action: `mb actions test` does.

### From a press to done

To see the whole way, with the real person, object and fields, let the same command deliver what is pressed. Start it beside the stack and the app, with the same `MB_DEV_PORT`:

```bash
MB_DEV_PORT=8787 mb apps try purchasing --queued --watch \
  --app purchasing=http://purchasing.localhost:5174
```

1. Open the app at `http://localhost:8787` and press its action, such as **Receive order** in the starter.
2. Read the panel and confirm. It says Sending.
3. In a moment the command prints the send with `done`, and the panel says so too.
4. Open Sent. The line says that it was delivered on this computer, not by the server.

It delivers only what goes to this app, each send once, and only while the person may still do it: a paused app, a lost role or ten minutes of waiting end a send as they do on a deployed stack. An answer of 4xx ends it as refused. After any other answer nobody can tell, so look in the app before you press again. A send to another service is left waiting. Without `--watch` the command delivers what waits now and ends, and `--json` gives an agent each send's `outcome`. It works on the running `mb dev up` stack of this checkout alone.

## Use your project's look

Link one stylesheet from your Metrics Book:

```html
<link rel="stylesheet" href="https://metrics.example.com/brand/app.css">
```

It holds the project's colours and tokens as `--mb-` names, its fonts, and the design kit's `.mb-` classes. `mb help components` shows each class and its markup. These names are never renamed or removed inside a contract, so the app keeps its look through upgrades. Link it first, before your own stylesheets, so your CSS wins over it without `!important`. Apart from the root's `color-scheme`, which turns native controls light or dark, it styles nothing that does not carry an `mb-` class. So give your page its colours and font yourself: `background: var(--mb-surface)`, the panel around the frame, `color: var(--mb-ink)` and `font-family: var(--mb-font-text)`.

Set `data-theme` on the page's root element to the theme you are told. Until you do, dark follows the system. When the project changes its colours, the app follows. The fonts load because Metrics Book serves them to the origins of declared apps, and to the `origins` of a frontend in `access/apps.yml`.

The frame is as wide as the space beside the sidebar, about 1010 pixels in a window of 1280. A width in the app's CSS is the frame's and never the window's. Show rows from the width at which they fit, 860 pixels in the starter, and a card for each row below it.

## See it at every size

With the app running and the stack started with `--app`, one command takes pictures of it in the shell:

```bash
MB_DEV_PORT=8787 mb apps preview purchasing --json
MB_DEV_PORT=8787 mb apps preview purchasing --role viewer --path /orders/PO-1042
```

It opens `/apps/purchasing` at 1920x1080, 1280x800, 768x1024 and 375x812, light and dark, or in the one theme your project offers, once the app has said hello and settled. The pictures land in `.metrics_book/state/app-preview/purchasing/`, readable by you alone, and each run removes the earlier ones.

`findings` says it in the words and codes of `mb page preview`:

- `kit.render.overflow`: something is wider than the screen, in the shell or inside your app's frame.
- `kit.render.contrast`: text too faint for its ground.
- `apps.not_answering`: your app said no hello within 10 seconds.
- `apps.preview_font_missing`: a font family of your page did not load from any of its sources, with the files that failed and why. A file that is no font counts too. A browser draws another font without a word, so this is where you see it.
- `styles.class_unknown`: a class starting `mb-` that `/brand/app.css` does not promise, with the nearest one. A warning, never a refusal.

What is wrong in your app exits 1. What the shell itself shows is information. `console_errors` lists what the pages logged.

`typed_colours` lists each colour your app's own CSS holds by hand, with the nearest `--mb-` token. These are hints and refuse nothing: the app's look is yours. A colour typed by hand will not follow the project's colours or its dark mode. A token's fallback, `var(--mb-ink, #111111)`, is not listed. Sizes are not listed. The list is `null` where the CSS could not be read in time.

The browser is a Chromium on your machine, started for the run, with nothing of your own browser's profile. It reaches the development stack and your app and nothing else. A font, script or image from anywhere else is missing from the pictures and listed under `blocked`, as scheme, host, port and path. It works on the running `mb dev up` stack of this checkout alone, and only with an app on this machine under a name that is not the stack's own, such as `purchasing.localhost`.

It needs Playwright and its Chromium, a download of about 200 MB. Without them the command refuses and prints the one command that installs both; `mb` downloads nothing itself. The package's `preview` extra pins the Playwright it uses.

It looks as the dev admin. `--role viewer` signs in as a dev person who already holds that role. Where nobody does, the refusal prints the `mb access assignments create` command for the development stack. The preview itself changes no access.

## Give a staging stack its own app

The file names the production origin. Another deployment, such as staging, names its own in `APP_ORIGINS`, beside `PUBLIC_BASE_URL`:

```bash
APP_ORIGINS=purchasing=https://purchasing.staging.example.com
```

Put a comma between two apps. The api refuses to start on an app the project does not declare, on two apps with one origin, and on an app at the host of `PUBLIC_BASE_URL`, whatever the port: a browser would send it the sign-in cookie. An origin is `https` and a public host name. Only a stack at `localhost` also takes `http://purchasing.localhost:5174`.

## See what you declared

```bash
mb apps list
mb apps show purchasing
```

`mb apps show` lists each permission with its roles, then each part of the file.

## Add it to an existing project

A new project from `mb init` has all of this. In an older one:

1. Add an owner for `/apps/`, `/handlers/`, `/actions/` and `/connections/` to your `CODEOWNERS`, and merge that change on its own. Write in the file GitHub reads, the first of `.github/CODEOWNERS`, `CODEOWNERS` and `docs/CODEOWNERS`, and start no second one. The file needs an owner too, such as `/.github/`. `mb upgrade` writes such a line only for a folder your project already has, so add those for `apps/` and `handlers/` yourself before you make the folders. A line it does write goes above your rules, takes the owner of your `/access/` rule or of the rule for the `CODEOWNERS` file itself, and leaves each rule of yours deciding what it did.
2. Add the folder in a second change. `mb check` refuses files in `apps/` or `handlers/` without an owner (`apps.owner_missing`), and a new folder whose owner the protected branch does not name yet (`apps.owner_unreviewed`). Otherwise one change could add an app and name its own author as the reviewer. The change that adds the folder holds the latest commit of the protected branch: `mb check` asks you to merge it in when it does not.
3. Run `mb access policies sync --dry-run`, read the diff, then run it without `--dry-run`. Without the three policies every app is denied, and `mb check` says so (`apps.policies_outdated`).

A project without `apps/` and `handlers/` needs none of this.

`mb check` compares with the default branch of `origin`, or with `--protected-base BRANCH`. A checkout that has neither, such as a shallow one, a first commit or the default branch itself, cannot tell who owned what before. There `mb check` warns, and the order is yours to keep: owner first, folder second.

GitHub reads only the `CODEOWNERS` file of the repository. When your project is a folder inside a larger repository, the file in the project asks nobody for a review, and `mb check` warns. Name the owners in the repository's own file, with the project's folder in front, such as `/analytics/apps/`.

In a project with syncs, both folders are part of the reviewed definitions once they exist. Adding one changes `CODEOWNERS`, so exports pause until a person records a new activation.

## Not the same as

- A [frontend of your own](/docs/guides/build-your-own-frontend/) is a site outside Metrics Book that signs people in with OAuth. It is declared in `access/apps.yml`.
- An HTML app is a file under `semantic/apps/` with no backend.
