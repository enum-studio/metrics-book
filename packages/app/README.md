# @metrics-book/app

For an app with its own backend that opens inside Metrics Book. It has two parts: the check of who is asking, for the app's server, and the calls to the Metrics Book page around it, for the app's page. The [starter](https://github.com/enum-studio/metrics-book/tree/main/examples/app-starter) uses both, and [the guide](https://metricsbook.io/docs/guides/apps-with-a-backend/) explains the app's file.

It is not on npm yet. [The starter's README](https://github.com/enum-studio/metrics-book/tree/main/examples/app-starter#get-the-package) says how to take it from a file until it is.

## On the server

```ts
import { metricsBook, need, Refused } from "@metrics-book/app/server";

// Once, when the server starts.
const { person } = metricsBook({
  stack: "https://metrics.example.com", // your Metrics Book
  origin: "https://purchasing.example.com", // `origin` in apps/purchasing.yml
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

Call both on every request that reads or changes something. `person` takes a web `Request` or a Node `IncomingMessage`. It returns `id`, `email`, `name`, `permissions`, `attributes` and `visit`.

A refusal is JSON with one shape: `{"error", "message", "permission"}`, the last one only for `missing_permission`.

| `error` | Status | When |
| --- | --- | --- |
| `invalid_token` | 401 | No token, or one that is wrong or old |
| `missing_permission` | 403 | The person does not hold `permission` |
| `keys_unavailable` | 503 | The public keys of Metrics Book cannot be read. Nobody is let in, and the keys are asked for again after 5 seconds |

### Columns on a page of the project

A part under `provides` in the app's file is a few live columns that a table of a page shows beside its numbers. The person's browser asks your app for them, from your Metrics Book's origin, with a token for that one part. `provides` answers the whole request: the browser's preflight, the headers, the token, at most 200 keys. A part without `by` is one figure for a tile: `keys` is `[""]`, and the answer is `{"": {today: 1250}}` under `rows`.

```ts
const { provides } = metricsBook({ stack, origin });

if (new URL(request.url).pathname === "/metrics-book/provides/on_order")
  return provides(request, "on_order", async ({ person, keys }) => {
    const orders = await openOrders(person.attributes, keys);
    return Object.fromEntries(
      orders.map((order) => [order.sku, { units: order.units }]),
    );
  });
```

Return rows by key, each column of the type the file declares: `text` and `decimal` as strings, `integer` and `bool` as they are, `date` as `"2027-01-08"`, `timestamp` as `"2027-01-08T10:42:00Z"`, or `null`. A key you were not asked about is dropped. The token's `use` is `part:on_order`: `person` refuses it, and `part(request, "on_order")`, which `provides` calls, refuses every other. `part` throws `Refused` as `person` does.

### Numbers on the server

The app's file declares what it may read, under `reads`. Its server asks with the API key of the app's service account, and gets the answer a table in Metrics Book would have.

```ts
import { metricsBook, numbers } from "@metrics-book/app/server";

const figures = numbers({
  stack: "https://metrics.example.com",
  app: "purchasing",
  key: process.env.METRICS_BOOK_KEY!,
});

const who = await person(request);
// The person's rows and masks: use this for anything done for them.
const stock = await figures.for(who).read("stock", { keys: ["A-1", "A-2"] });
// The service account's own numbers: for work no person waits for.
const all = await figures.read("stock");
```

`for` takes the `Person` that `person` returned, and reads with the token it came with. That token lives a minute, so read before the work that takes long. A refused read throws `ReadRefused` with `status`, a stable `code` and a `message`.

## Give a table to the warehouse

A feed under `feeds` in the app's file is a table your app gives back, so its rows can become metrics. Metrics Book asks for it each hour with a token that only it and your server have.

```ts
import { feed } from "@metrics-book/app/server";

// The value a person set in the project as SOURCES__PURCHASING__TOKEN.
const orders = feed({ token: process.env.METRICS_BOOK_FEED_TOKEN });

// At the feed's path, GET /metrics-book/feeds/purchase_orders:
return orders(request, async ({ after, limit }) =>
  (await db.ordersChangedAfter(after, limit)).map((order) => ({
    change: order.change,
    row: { order_id: order.id, status: order.status, total_excl_vat: order.total },
    deleted: order.deleted,
  })),
);
```

You give the rows whose change number is above `after`, lowest first, at most `limit`, and `feed` does the token, the pages and the envelope. `after` is 0 when Metrics Book asks for the whole table, as it does once a week.

- **A change number** belongs to each row and grows with every change of any row. Take it from one counter row, in the transaction that changes the row: `update feed_counter set last = last + 1 returning last`. A database sequence or a time can lose a row, since a lower number may be saved after a higher one was read.
- **Every declared column** is in each row, `null` where it has no value. Metrics Book refuses a row that leaves one out.
- **A decimal is text**, such as `"12.50"`. A `Date` is a timestamp, and a day is `"2026-12-23"`.
- **A deleted row** stays as its key, a new change number and `deleted: true`. One you forget goes with the next whole table.
- **Without a token set**, every call is refused.

`mb apps feed purchasing` in the project then writes the models and the dataset that turn the feed into metrics.

## Tell people that something waits

```ts
import { work } from "@metrics-book/app/server";

const waiting = work({
  stack: "https://metrics.example.com",
  app: "purchasing",
  key: process.env.METRICS_BOOK_KEY!, // the app's service account
});

await waiting.set("order_to_approve", "PO-1042", {
  for: { permission: "edit_orders", where: { markets: ["DK"] } },
  title: "PO-1042 to Example Supplier",
  open: { name: "order", key: "PO-1042" },
  due: "2027-01-04",
});
await waiting.done("order_to_approve", "PO-1042");

const { people, complete } = await waiting.people("edit_orders");
```

`order_to_approve` is a name under `work` in the app's file and `PO-1042` your own key: set it again to change it, and end it when nobody has to act. `for` is a permission, or up to 50 `people` by id. `people` gives the id, the name and the permissions of who holds one, never an address, and `complete` is false when more people have access to Metrics Book than were looked at. A refused call throws `WorkRefused` with `status`, `code` and `message`.

## On the page

```ts
import { connect } from "@metrics-book/app/browser";

// At the top of the page's first module script, before any await.
const mb = connect({ stack: "https://metrics.example.com" });

mb.on("theme", showTheme);
const { theme, language, path, permissions, labels } = await mb.ready;

const orders = await mb.fetch("/api/orders"); // with a fresh token
if (await mb.can("edit_orders")) drawButton();
```

| Call | What it does |
| --- | --- |
| `mb.fetch(url, init)` | `fetch` with the person's token, to the page's own origin only. A redirect is an error |
| `mb.can(permission)` | Whether to draw a button. The server still refuses with `need` |
| `mb.title(text)`, `mb.path(path)` | The title and the address in Metrics Book, as the person moves |
| `mb.unsaved(true)` | Metrics Book asks before the person leaves |
| `mb.notice(text)` | A short message under the app's name |
| `mb.height(px)` | In a view on a page only: how high its block is, a whole number from 60 to 800 |
| `mb.open(key, page)` | Opens a page listed under `links`, on the person's own press. `null` for a page without a key |
| `mb.read(name, ask)` | A read listed under `reads`, with this person's rows and masks. `ask` takes `keys`, `filters` and `period` |
| `mb.records(type, keys)` | Reads a record type listed under `records` |
| `mb.token()` | The token itself, for a call `mb.fetch` cannot make |
| `mb.on(name, listener)` | Later changes of `theme`, `path` and `permissions`. Returns the function that stops it |

`labels` has each permission in the words of the app's file. A server's refusal names the permission as `edit_orders`: show the person `labels[body.permission]`, which they can ask an administrator for.

A refused call throws `CallRefused` with a `message` and a stable `code`:

| `code` | When |
| --- | --- |
| `not_framed`, `no_answer`, `disconnected` | The page stands alone, Metrics Book said nothing for 10 seconds, or it closed the connection |
| `other_origin` | `mb.fetch` was given another origin than the page's own |
| `forbidden` | Not declared in the app's file, a wrong argument, or no press of the person's where one is needed |
| `too_many_calls`, `rate_limited` | Too many calls at once, or tokens in this minute |
| `app_changed` | Someone else signed in, or the app moved. Metrics Book loads the page again |
| `app_not_found`, `unauthorized` | For a token: the person may no longer open the app, or is signed out |
| `unauthenticated`, `query_failed` | For records: the person is signed out, or the read was refused |
| `app_read_not_found`, `invalid_body`, `forbidden`, `rate_limited`, `unavailable` | For `read`: the file names no such read or the person lacks its permission, or the API's own refusal with its message |
| `unknown_call`, `not_available` | This version of Metrics Book has no such call |
| `failed`, `unavailable`, `unreachable`, `connection_failed`, `internal_server_error`, `unknown` | It went wrong. Try again |

Metrics Book hands out up to five tokens at once and then one a second. Calls made at the same moment share one, so load a screen with one call or with several together, not one after the other.

### A view on a page of the project

A view under `views` in the app's file is a piece of your screen as a block of a page. It is a path of your app, framed like a screen, with less to ask for. Its token is for that one view: `use` is `part:<view>`, so its server route calls `part(request, "<view>")`, and `person` refuses it. `mb.can` answers for the view's own permission alone. `mb.notice`, `mb.open` and `mb.height` work, `mb.title`, `mb.path` and `mb.unsaved` do nothing, and `mb.read`, `mb.records` and actions refuse with `not_available`.

```ts
await mb.ready;
draw(await (await mb.fetch("/view-data/order_timeline")).json());
await mb.height(Math.ceil(document.body.getBoundingClientRect().height));
```

## In another language

`@metrics-book/app/vectors.json` holds public keys and tokens: some to accept and many to refuse, such as an expired one, one for another app and one with `alg: none`. Run your own check against it. Each token is its three `parts` joined with a dot. The guide shows the whole check in Python.

## In the Metrics Book repository

`pnpm --dir packages/app gen:vectors` writes `vectors.json` again with new keys. It throws the private ones away. Run it only to add a case.
