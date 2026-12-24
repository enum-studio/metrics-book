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

Call both on every request that reads or changes something. `person` takes a web `Request` or a Node `IncomingMessage`. It returns `id`, `email`, `name`, `permissions`, `attributes` and `visit`, and `guest` for [a visitor of an open demo](#guests-of-an-open-demo).

A refusal is JSON with one shape: `{"error", "message", "permission"}`, the last one only for `missing_permission`.

| `error` | Status | When |
| --- | --- | --- |
| `invalid_token` | 401 | No token, or one that is wrong or old. With a session also a change that names another `Origin` or none |
| `missing_permission` | 403 | The person does not hold `permission` |
| `keys_unavailable` | 503 | The public keys of Metrics Book cannot be read. Nobody is let in, and the keys are asked for again after 5 seconds |

### Guests of an open demo

In an open demo of Metrics Book a visitor has no sign-in. `person` refuses them, unless you make it with `guests: true` and a permission in the app's file says `guests: true` too. A guest has `guest: true`, no email address, the name "Guest" and an id such as `guest:3f0e...` that lasts a day. It never has the id of a person. Keep what a guest makes for that id alone, let it end, and count what they may write. A guest has no session, part, read or work. They can send an action of the project only where its operation has such a permission, and `operations` takes that call only when it is made with `guests: true`: `call.person.guest` is then `true`, and `call.person` has no assigned values. The [starter](https://github.com/enum-studio/metrics-book/tree/main/examples/app-starter#guests-of-an-open-demo) does all of it.

### Keep the person signed in

A page sends its token with every call of `mb.fetch`, and that is enough for most apps. Use a session only for an app that draws its pages on its server, or that has a sign-in of its own today: a link, a form, a picture and a download cannot carry a token. An app whose page asks for everything with `mb.fetch` needs none.

[The guide has such an app, whole](https://metricsbook.io/docs/guides/apps-with-a-backend/#when-your-server-draws-the-pages): the server on `node:http`, the page's script, and Express. In short, answer one path on the server:

```ts
const { person, session } = metricsBook({ stack, origin });

// `request` is a web Request, or Node's or Express's own. The answer is a web Response.
if (pathname === "/metrics-book/session") return session(request);

const who = await person(request); // the token, or the cookie: nothing else changes
```

Write `who.id` into each page, escaped like any other text, or nothing where `person` refuses, and start the session in the page:

```ts
const mb = connect({ stack: "https://metrics.example.com" });
try {
  const { held } = await mb.session("/metrics-book/session", {
    drawnFor: document.body.dataset.person, // the server sends <body hidden data-person="...">
  });
  if (!held) await drawWithToken(); // this browser keeps no cookie here
} catch (error) {
  document.body.textContent = error.message; // and a button that loads the page again
}
document.body.hidden = false;
```

The cookie `__Host-mb_app` is the newest token itself, so you keep no secret and no store. The page trades a new one every 45 seconds while it is open and in use. The person's permissions are always those of the newest token. Your server takes the cookie for 90 seconds after its token was made, by its own clock. So a right that is taken away works for two minutes at most, with a clock that is 30 seconds off either way. The session ends at once when the person signs out of Metrics Book, and at the next trade when they lose the app, are suspended or signed out elsewhere.

- **Answer a request without a person with a page that has the script,** and status 200. The first page of a visit is drawn for nobody, and is loaded again once when the cookie holds. A 401 in JSON or a redirect to a sign-in stops there.
- **Show nothing before it resolves.** The page may be drawn for the person who used this browser a minute ago, or in another tab. `mb.session` compares `drawnFor` with the person in front of it: the same, and the page shows at once; another or nobody, and it is loaded again. Send your pages with `Cache-Control: no-store`, so none is kept for the next person.
- **Say so when it rejects.** What may pass, such as your server not answering, is tried again for about 20 seconds first. Then nothing is shown unless you show it.
- **Let Metrics Book alone frame your pages.** Send `Content-Security-Policy: frame-ancestors https://metrics.example.com` with each one. The cookie signs the person in inside any page that may frame yours, which could then draw something over your buttons.
- **Send forms people type in with `mb.fetch`.** A form of the browser's own comes with the cookie, and when that is over, what was typed is lost.
- **`held` is false where the browser keeps no cookie in a frame.** The page is then still the one for nobody: ask for it again with `mb.fetch`, which always sends the token, or say what to do. Where your app and Metrics Book are under one domain, browsers keep the cookie unless the person blocks all of them. Under two domains it takes Chrome or Edge 126, Firefox 141 or Safari 26.2, or later.
- **Each page says where it is.** Call `mb.path(location.pathname + location.search)` as it loads, and answer `mb.on("path", ...)` by going there.
- **Keep no session of your own beside it.** Find your own user by `who.id` on each request. A session of yours would keep a right that was taken away.
- **Anything but GET and HEAD needs the page's own `Origin`** when it comes with the cookie. Browsers send it with `fetch` and with forms. A page with `Referrer-Policy: no-referrer` sends `null` with a form, which is refused. Pass the whole request to `person`: with its headers alone it counts as a change.
- **Change nothing on a GET.** A page of another host of your domain can make the browser send one with the cookie.
- **Run it on Node.** Bun strips characters around a cookie's name before this package sees them, so there a page of another host of your domain can plant a cookie that signs the browser in as someone else.
- **Numbers need a new token.** `numbers.for(who)` reads with a token of the last minute, and the cookie's is often older: `ReadRefused` with `app_token_refused`. Ask for numbers in a call of `mb.fetch`.
- **A view on a page has no session.** `mb.session` refuses there with `not_available` and leaves the app's cookie alone. Its token is for that one view: use `mb.fetch`.

A token in the header always wins over the cookie. A request that brings the two of different people is refused.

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

## Carry out an action

An action of the project can call an operation of your app:

```yaml
# actions/purchasing_receive_order.yml in the project
label: Receive order
target: {app: purchasing, operation: receive_order}
```

When a person confirms it, Metrics Book sends one signed request to the operation's path, over `https` to a public address. It signs with the value of `CONNECTION__PURCHASING__SIGNING_KEY`, which your server needs too. `operations` checks the request and hands it to your change, once per send.

```ts
import { operations } from "@metrics-book/app/server";

// Once, when the server starts.
const operation = operations({
  // The value a person set in the project as CONNECTION__PURCHASING__SIGNING_KEY.
  key: process.env.METRICS_BOOK_SIGNING_KEY,
  stack: "https://metrics.example.com",
  origin: "https://purchasing.example.com",
  store, // see below
});

// At the operation's path, before anything that asks for a person's token:
return operation(
  request,
  { name: "receive_order", permission: "edit_orders" },
  (call, tx) => ({ body: receive(tx, call.key, call.person.id) }),
);
```

`call` has `id`, `person` (`id` and the `attributes` the app's file lists), `key` and `fields`. It has no token and no email address. Metrics Book checked the person's permission when they pressed. Check the state of the object yourself, any limit by row that is yours to keep, and `fields` as any input.

A signature or time that is wrong, or no key, is 401. A signed request for another stack, app, operation or permission is 400. A 2xx answer of yours is done and a 4xx is a refusal. To Metrics Book anything else, a thrown error too, means nobody can tell.

### The store

`store.once(id, change)` runs `change` in one transaction that also records `id` and the answer. A recorded id returns the saved answer and runs nothing, and a change that throws records nothing. The [starter](https://github.com/enum-studio/metrics-book/tree/main/examples/app-starter) does it with `node:sqlite`. In Postgres, with `CREATE TABLE operation_done (id text PRIMARY KEY, answer jsonb)`:

```sql
BEGIN;
-- A second request with the same id waits here, then inserts nothing.
INSERT INTO operation_done (id) VALUES ($1)
  ON CONFLICT (id) DO NOTHING RETURNING id;
-- A row came back: make your change, then keep the answer.
UPDATE operation_done SET answer = $2 WHERE id = $1;
-- No row came back: run nothing, and answer with what was kept.
SELECT answer FROM operation_done WHERE id = $1;
COMMIT;
```

Roll back on any error. The store may be asynchronous: `change` then returns a promise, and `once` awaits it before it commits.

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
// With <stack>/brand/app.css linked, this gives the page the shell's theme.
document.documentElement.dataset.theme = theme;

const orders = await mb.fetch("/api/orders"); // with a fresh token
if (await mb.can("edit_orders")) drawButton();
```

| Call | What it does |
| --- | --- |
| `mb.fetch(url, init)` | `fetch` with the person's token, to the page's own origin only. A redirect is an error |
| `mb.can(permission)` | Whether to draw a button. The server still refuses with `need` |
| `mb.missing(permission)` | After `missing_permission`: Metrics Book says what to ask an administrator for, in the words of your file. Not in a view |
| `mb.title(text)`, `mb.path(path)` | The title and the address in Metrics Book, as the person moves. Metrics Book writes the app's name over the app, so its first page needs no title |
| `mb.unsaved(true)` | Metrics Book asks before the person leaves |
| `mb.notice(text)` | A short message under the app's name |
| `mb.height(px)` | In a view on a page only: how high its block is, a whole number from 60 to 800 |
| `mb.open(key, page)` | Opens a page listed under `links`, on the person's own press. `null` for a page without a key |
| `mb.open(key, { app, opens })` | Opens another app's entry under `opens` that `links` lists, for a person who holds the entry's permission there. Refused while either app is paused |
| `mb.read(name, ask)` | A read listed under `reads`, with this person's rows and masks. `ask` takes `keys`, `filters` and `period` |
| `mb.format(value, name, short)` | A number of a metric in one of the app's reads, written as on a page |
| `mb.change(name, value, base, as)` | The change from `base` as a table writes it: `text`, `arrow` and `tone`. `undefined` where either number is missing or `base` is zero |
| `mb.metricName(element, name)` | Makes the element the metric's name: Metrics Book draws its card over your page. `false` where the name is no metric you may show |
| `mb.records(type, keys)` | Reads a record type listed under `records` |
| `mb.recordList(type, filter)` | Lists a record type under `records`, one page and a `next_cursor`. `filter` takes `where`, `metric`, `from`, `to`, `key`, `pageSize` and `cursor`. Refused without `key` where the type's key column carries a policy tag, whoever is signed in |
| `mb.actions()` | The actions listed under `actions` that the person may run now, as `{name, label}` |
| `mb.action(name, {key, fields})` | Runs a listed action on one object, on the person's own press. Without `key` for one that starts from nothing |
| `mb.sent(id)` | Where the send stands that `mb.action` answered, and what it gave back |
| `mb.token()` | The token itself, for a call `mb.fetch` cannot make |
| `mb.session(path, { drawnFor })` | Keeps the person signed in with a cookie, for an app that draws its pages on its server ([above](#keep-the-person-signed-in)). Resolves to `{ held }`: whether this browser keeps it |
| `mb.on(name, listener)` | Later changes of `theme`, `path` and `permissions`, and `ended` when the person signs out or may no longer open the app. Returns the function that stops it |

`format`, `change` and `metricName` know the metrics of the reads the person holds that they may see. Any other name is refused with the same words, whether or not the metric exists. A metric of a dataset with row rules is refused too, as a drawn block is told nothing of it. Your page is told the text and the tone, never what the card says. A pause of the app reaches these three within 10 seconds, and every other call that reads, sends or opens something at once.

`labels` has each permission in the words of the app's file. A server's refusal names the permission as `edit_orders`: show the person `labels[body.permission]`, which they can ask an administrator for.

A refused call throws `CallRefused` with a `message` and a stable `code`:

| `code` | When |
| --- | --- |
| `not_framed`, `no_answer`, `disconnected` | The page stands alone, Metrics Book said nothing for 10 seconds, or it closed the connection |
| `other_origin` | `mb.fetch` was given another origin than the page's own |
| `forbidden` | Not declared in the app's file, a wrong argument, or no press of the person's where one is needed |
| `too_many_calls`, `rate_limited` | Too many calls at once, or tokens in this minute |
| `app_changed` | Someone else signed in, or the app moved. Metrics Book loads the page again |
| `ended`, `other_person` | For `session`: the person signed out while it started, or the page is still drawn for someone else, or for nobody, after it was loaded again |
| `invalid_token`, `not_available` | For `session`: your own server refused the token, or the page is a view |
| `app_not_found`, `unauthorized` | For a token: the person may no longer open the app, or is signed out |
| `unauthenticated`, `query_failed` | For records: the person is signed out, or the read was refused |
| `app_read_not_found`, `invalid_body`, `forbidden`, `rate_limited`, `unavailable` | For `read`: the file names no such read or the person lacks its permission, or the API's own refusal with its message |
| `cancelled` | For `action`: the person closed the dialog. Nothing was sent |
| `not_found` | For `sent`: no send of this person's that it can answer for, see below |
| `apps.paused`, `app_not_found` | For `read` and `sent`: the app is paused, or the person may no longer open it. Metrics Book closes the page |
| `unknown_call`, `not_available` | This version of Metrics Book has no such call |
| `failed`, `unavailable`, `unreachable`, `connection_failed`, `internal_server_error`, `unknown` | It went wrong. Try again |

Metrics Book hands out up to five tokens at once and then one a second. Calls made at the same moment share one, so load a screen with one call or with several together, not one after the other.

### Actions

```ts
const actions = await mb.actions(); // [{ name: "receive_order", label: "Receive order" }]
button.hidden = !actions.some(({ name }) => name === "receive_order");

button.onclick = async () => {
  const ran = await mb.action("receive_order", { key: "PO-1042" });
  if (ran.id !== undefined) follow(ran.id); // ask mb.sent(ran.id) every few seconds
};
```

`key` names the object, in up to 1024 characters. `fields` holds what else the action's file asks for. An action that starts from nothing, a `does: create` or a `does: read` without `entity`, takes no key: `mb.action("create_product", { fields: { title } })`. A key with such an action, or none with any other, is refused as `forbidden`, and the message says what to do. Metrics Book shows the person the values in its own dialog and checks their right again. One press opens one dialog. A record write answers `{status: "done"}`. A send answers `{id, status}`.

`mb.sent(id)` answers `{id, action, status}`, and `result` once a send is done that gave something back, by the names under `result` in the action's file. It never answers a message or what was typed. `status` is `pending`, `sending`, `done`, `failed` or `unknown`. `unknown` may have gone through, so do not offer it again without a look. It reads the person's latest 100 sends and answers for an action `mb.actions()` lists. An older id, or an action the person may no longer run, answers `not_found`: that says nothing of whether it was carried out.

```ts
const sent = await mb.sent(id);
// { id, action: "look_up_rates", status: "done", result: { rates: [{ zone: "North", price: 49 }] } }
```

`result` is this person's own and kept for 24 hours. Your page is another origin, so every column with a policy tag arrives masked, also for a person who may see it in Metrics Book, and `masked` lists those as `{result, column, tag, mask}`. There is no `result` where only a part was done or nobody can tell: the person reads what to check in Metrics Book.

### A view on a page of the project

A view under `views` in the app's file is a piece of your screen as a block of a page. It is a path of your app, framed like a screen, with less to ask for. Its token is for that one view: `use` is `part:<view>`, so its server route calls `part(request, "<view>")`, and `person` refuses it. `mb.can` answers for the view's own permission alone. `mb.notice`, `mb.open` and `mb.height` work, `mb.title`, `mb.path` and `mb.unsaved` do nothing, and `mb.read`, `mb.format`, `mb.change`, `mb.metricName`, `mb.records`, `mb.recordList` and actions refuse with `not_available`.

```ts
await mb.ready;
draw(await (await mb.fetch("/view-data/order_timeline")).json());
await mb.height(Math.ceil(document.body.getBoundingClientRect().height));
```

## In another language

`@metrics-book/app/vectors.json` holds public keys and tokens: some to accept and many to refuse, such as an expired one, one for another app and one with `alg: none`. Run your own check against it. Each token is its three `parts` joined with a dot. `cookies` is for an app that keeps a session: each is one request, with its cookies and the clock it is judged by. The guide shows the whole check in Python.

## In the Metrics Book repository

`pnpm --dir packages/app gen:vectors` writes `vectors.json` again with new keys. It throws the private ones away. Run it only to add a case.
