# App starter

A small app for purchase orders that opens inside Metrics Book and has its own server. Orders are open or received, and the late ones come first. A new order saves itself while you work on it, and a draft can be deleted. An order shows what has happened to it. Sending and receiving are actions of your project: the person confirms in Metrics Book, which then calls this server. Sending calls the supplier's API, and a pretend supplier beside the app answers it until you put a real one in its place. Everything is kept in one SQLite file, so there is no database to set up.

Copy it with `mb apps new purchasing --starter ../purchasing`, which fills in the name. Then change it into your app.

## How it works

1. A person opens the app from the sidebar of Metrics Book. Their page loads `/orders` from this server in a frame.
2. The page calls `connect`, and Metrics Book answers with the theme, the language and the path to show.
3. For each call to this server, `mb.fetch` asks Metrics Book for a signed statement of the person and sends it along. It lives one minute.
4. The server checks the statement with `person(request)`, and the permission with `need(who, "see_orders")`.
5. To send an order, the page calls `mb.action` with the order and what is in it: the supplier, the products, the day it is wanted, the total and the note. `sendFields` in `src/orders.ts` writes them in words. Metrics Book shows them in its own dialog, checks that the person holds `edit_orders`, and calls `/metrics-book/operations/send_order` with a signature. `operations` checks it, and `src/send.ts` refuses a call whose words are not the draft's own, orders from the supplier and keeps the order as sent, once. Receiving works the same way.

Nobody signs in here, and the app keeps no session and no cookie. The keys that check a statement are public. The app has three secrets: the token its feed is read with, the key Metrics Book signs its calls with, and the supplier's token. It starts without them, and refuses what needs them until they are set.

| File | What it holds |
| --- | --- |
| `src/app.ts` | The routes, the token check, the permissions, the page's headers and the manifest |
| `src/orders.ts`, `src/money.ts` | An order, its sums and its checks, in decimal text and whole cents |
| `src/catalog.ts` | Your suppliers, their price list and the orders of the first start |
| `src/send.ts` | What `send_order`, `receive_order` and the check with the supplier do |
| `src/supplier.ts` | The client of the supplier's API |
| `src/pretend-supplier.ts` | A supplier that is not real, on its own port |
| `src/store.ts` | The orders and the calls carried out, in one SQLite database |
| `src/page.ts`, `src/page-*.ts` | The screens: what they ask of Metrics Book and of this server |
| `src/index.html`, `src/style.css` | The page and its look, on your project's `brand/app.css` |
| `src/server.ts`, `src/dev.ts`, `src/config.ts` | The start on a server, the start for your machine, and the settings |
| `src/node.ts` | Node's server, its request handed to the app, and `MAX_BODY_BYTES`, the longest body it may have. A body is read once the app asks for it, so check the token first |
| `src/guests.ts`, `src/demo.ts` | The guests of an open demo, and the start for one |
| `src/*.test.ts` | Every wrong token and missing permission refused, both operations closed to all but a signed call and run once, the supplier refusing, silent and asked twice, and an order nobody can tell of |

## The pretend supplier

`npm run dev` starts it beside the app when `SUPPLIER_URL` is not set, with a token made for that run. It keeps the newest 500 orders in memory, and answers on this machine only. An order is confirmed after about 10 seconds and has left after about 40, and the app's screen shows that without a reload. It refuses more than 1,000 units of one product, so you can see an action that did nothing. The new-order screen says that it is pretend, because the supplier says so in its answer. **Nothing real is ordered.**

To run it on its own, on port 5175 or `SUPPLIER_PORT`:

```sh
SUPPLIER_TOKEN=<any long value> npm run supplier
```

Give the app the same `SUPPLIER_TOKEN`, and `SUPPLIER_URL=http://127.0.0.1:5175`.

### Put a real supplier in its place

Change `src/supplier.ts` to speak your supplier's API, and set `SUPPLIER_URL` and `SUPPLIER_TOKEN`. Keep the four answers of `place` apart, since they become what the person is told:

| Answer | When | A first send | A send after an `unsure` one |
| --- | --- | --- | --- |
| `taken` | The supplier has the order | The order is sent | The order is sent |
| `refused` | The supplier's own no to this order: status 422 | Nothing was done, and the order shows the words | The same: the order is unlocked |
| `not_taken` | The call never got there, or was turned away: 400, 401, 403, 404, 405, 413, 415 or 429 | Nothing was done, and the order shows why | Nobody can tell. The order stays locked |
| `unsure` | Anything else, such as no answer, 408, 409, 425 or 500 | Nobody can tell. The order is locked | The same |

Check which statuses your supplier uses for what before you keep these two lists. When in doubt, leave a status out: it is then `unsure`, which orders nothing twice.

`place` gets the send's id as its key, and a locked order is sent again with the same key. The supplier must order once per key. Where yours takes no key, look for the order by your own reference before you send it again. Put your own suppliers and prices in `src/catalog.ts`, and take `src/pretend-supplier.ts`, its test and `src/dev.ts` away, with their lines in `package.json`.

### An order nobody can tell of

While an order is being sent it says **Sending**, and another press meanwhile is answered 409: that press did nothing. A locked order says **Not certain**. Soon after the first try, send it again: the same key orders once. A supplier remembers a key for a limited time, often a day or so, and after that the same key orders a second time. Ask your supplier how long theirs is, and put it in the words on the screen. The pretend supplier remembers a key until it restarts or has taken 500 newer orders.

When the time is up, or sending does not get through, ask the supplier. Under **I checked with the supplier**, which says when the send was last tried, a person with `edit_orders` chooses **It has the order**, with the supplier's order number, which marks it sent, or **It does not have it**, which unlocks the draft. Both are written on the order with the person's name. An answer from a screen that is older than the last send is refused: it says nothing of that send.

## Guests of an open demo

The public demo of Metrics Book has no sign-in. There a visitor opens this app as a guest, drafts orders that nobody else sees and sends them to the pretend supplier. An app for your own people has no guests: `npm run dev` and `npm start` refuse them, and `mb check` refuses `guests: true` in your project. Take `src/guests.ts`, `src/demo.ts` and their lines in `src/app.ts` away, or leave them.

`person` gives a guest as a person with `guest: true`, no address and an id that lasts a day. From there:

- **Each guest has their own orders.** `ordersOf(who.id)` in `src/app.ts` gives a guest theirs and your people the shared ones. Another guest's order answers 404 in every route and both operations.
- **An order is sent by the signed call alone,** as a person's is. Metrics Book calls `send_order` with `guest: true` on the person, and `operations` takes that because `src/app.ts` passes `guests`. The page says "Sending" until it has ended, since Metrics Book shows a guest no panel. A guest is offered no action that is not open to guests, so nobody receives an order there.
- **They are kept in memory,** for a day at most, and no longer than the server runs.
- **The sent orders of the first start are there to look at.** Nobody changes them, and a guest does not see what your people did.
- **A guest types no text.** The note is not on their screen, and the server refuses one.
- **There are limits.** Three drafts and ten sent orders a guest, 6,000 orders in all, 30 changes a minute a guest and 600 in all. Over the 6,000 the order left alone the longest goes, and nobody is refused. Only a change that is made counts. The limits are at the top of `src/guests.ts`.

`node src/demo.ts` starts the app for an open demo, with `METRICS_BOOK_URL`, `APP_ORIGIN` and `METRICS_BOOK_SIGNING_KEY`. It runs the pretend supplier in the same process and does not start where `SUPPLIER_URL` is set, so nobody can order anything real. It takes 50 connections, 16 KiB a request and five seconds to send one.

## Get the package

`@metrics-book/app` holds the token check and the page's calls. It is not on npm yet, so `package.json` names a file in this folder, and `npm install` never asks npm for the name. Make the file once, in a checkout of [Metrics Book's repository](https://github.com/enum-studio/metrics-book) at your version, which `mb --version` prints:

```sh
git clone --depth 1 --branch v<version> https://github.com/enum-studio/metrics-book.git
cd metrics-book
corepack enable && pnpm install --frozen-lockfile
pnpm --dir packages/app pack --pack-destination <full path of this folder>
```

Commit the `.tgz` with your app, so a server and a colleague install the same bytes. Inside Metrics Book's own repository there is no file to make: `pnpm install` at the root links the package.

## Run it beside a stack on your machine

The app needs its files in your project first: `apps/app_starter.yml`, `actions/app_starter_receive_order.yml` and `actions/app_starter_send_order.yml`, an owner for `/apps/` and `/actions/` in your `CODEOWNERS`, and an entry in `shell.yml`. `mb apps new` writes the three files and tells you the other two.

In your project:

```sh
MB_DEV_PORT=8787 mb dev up --app app_starter=http://app-starter.localhost:5174
```

`--app` says where the app runs, for this start of the development stack only. Give it again the next time you run `mb dev up`. The file keeps the `https` address.

Then here, with [the package](#get-the-package) in the folder:

```sh
npm install
METRICS_BOOK_URL=http://localhost:8787 APP_ORIGIN=http://app-starter.localhost:5174 npm run dev
```

Open `http://localhost:8787`, sign in and choose App starter in the sidebar. The app's address on its own shows no data, since only Metrics Book can say who you are.

Sending or receiving an order from the page is a signed call, which Metrics Book makes over `https` to a public address alone. On your machine a command delivers it. A person adds a signing key to the project's `.env.local`, which is gitignored:

```sh
printf 'CONNECTION__APP_STARTER__SIGNING_KEY=whsec_%s\n' "$(openssl rand -base64 32)" >> .env.local
```

Start the app with the same value as `METRICS_BOOK_SIGNING_KEY` beside the two variables above, without printing it. Then, in your project, with the same `MB_DEV_PORT` as the stack, leave this running:

```sh
MB_DEV_PORT=8787 mb apps try app_starter --queued --watch \
  --app app_starter=http://app-starter.localhost:5174
```

Press **Send to Nordic Knit** on a draft, or **Receive order** on an order, and confirm. The command prints `done`, the app says the same, and Sent lists it as delivered on this computer.

To send an operation without a press:

```sh
MB_DEV_PORT=8787 mb apps try app_starter receive_order --object PO-1042 \
  --app app_starter=http://app-starter.localhost:5174 --json

MB_DEV_PORT=8787 mb apps try app_starter send_order --object PO-1052 \
  --field supplier="Nordic Knit" \
  --field products="24 Kilde Wool Cardigan, 40 Aske Merino Vest, 30 Sten Wool Crew Knit" \
  --field wanted_by=<the day the draft shows, as YYYY-MM-DD> --field amount=12590 \
  --app app_starter=http://app-starter.localhost:5174 --json
```

Add `--expect refused` to see the app refuse a wrong key, an old time and another operation, and answer a repeated send as the first. `npm test` signs a call itself and runs both operations without a stack.

After a change to a page file, run `npm run build` and reload. The server restarts by itself.

Check it:

```sh
npm run typecheck
npm test
mb apps verify app_starter --url http://app-starter.localhost:5174 --stack http://localhost:8787
```

## Change it into your app

**Add a route.** Put it in `src/app.ts` below `const who = await person(request)`, and start it with `need(who, "<permission>")`. A button the page hides protects nothing, so the server decides each time.

**Add a permission.** Three places name it: `permissions` in the project's `apps/app_starter.yml`, with the roles that hold it; `need` or an operation in `src/app.ts`; and `MANIFEST` in the same file. `mb apps verify` finds the one you forgot.

**Add an operation.** For a write that spends money, cannot be undone or an auditor will ask about. Declare it under `operations` in the project's file, with a permission that says `writes: true`, and add an action in `actions/` with `target: {app: app_starter, operation: <name>}`, listed under `actions` in the app's file. In `src/app.ts`, give it a path above `const who = await person(request)` and add its name to `MANIFEST`. Check the state of the object in the change: Metrics Book checked the person, not the order. Keep the change and the call's id in one transaction, as `src/store.ts` does. Where the change calls another service, give it the send's id, as `src/send.ts` does.

**Add a screen.** Add it under `screens` in the project's file, with a path and a permission. In `src/app.ts`, serve the page at that path and at each path below it that the page can show, as it does for `/orders` and `/orders/17`. A reload or a shared link asks the server for that very path. When the person changes screen in the sidebar, Metrics Book does not load the frame again. It says so with `mb.on("path", ...)`, and the page draws the other screen. When the person moves inside the page, tell Metrics Book with `mb.path("/orders/17")`.

**Take a form or a file.** The request reaches your route with its body: `await request.json()`. A body above 1 MiB is refused with 413 before your code runs. `MAX_BODY_BYTES` in `src/node.ts` sets that.

**Test it.** `holding("see_orders")` in `src/app.test.ts` signs a token with a key made for the run. Give it your own permissions to test what a person who holds them gets.

**Show only some rows.** List the row values you need under `attributes` in the project's file, such as `[markets]`. They arrive in `who.attributes`, and your query filters on them.

**Show what is on hand.** Take the `#` away from `reads` in the project's `apps/app_starter.yml` and name metrics your project has: units on hand first, then the weeks they last, by product name. `src/page.ts` asks for them with `mb.read("stock", ...)` and writes them under each product of an order, with the person's own rows and masks. The price list has product names of the example shop's sample data, so there the line shows as soon as the read is on. Without the read the line is left out. The app sends no query. To act on a number, read it again on your server: `mb help apps` shows how.

**Limit what one person sends.** The amount of an order is the size of the right to send it. Write a policy with `mb access policies new send_order` and take the `#` away from `decide_on` and `policy` in `actions/app_starter_send_order.yml`. The server refuses an amount, or any other field, that is not the draft's own. An order has 20 lines at most, so that its products fit the field.

**Put a column on a page.** Take the `#` away from `provides` in the project's `apps/app_starter.yml`, set `by` to the field whose values your app knows, and add `{from: app_starter.on_order, column: units}` after a table's own columns. The person's browser then asks this server for the rows on the screen, at `/metrics-book/provides/on_order`, with a token for that part alone. `provides` in `src/app.ts` answers it, with the headers that let your Metrics Book's origin read the answer and no other. The page draws its own numbers first and never waits for the app. Sorting, totals and files leave these columns out: give the data to the warehouse with a feed for those.

**Make metrics of your data.** `feeds` in the project's `apps/app_starter.yml` declares the sent orders as a table, and `ordersFeed` in `src/orders.ts` gives them. Metrics Book asks each hour for the rows that changed since the last time, and once a week for all of them. Each order has a `change` number that grows with every change of any order: with a database, take it from one counter row in the transaction that changes the order, since a sequence or a time can lose a row. The example takes it in the statement that saves the order. Give every declared column in every row, `null` where it is empty, and a decimal as text. A person makes a token, such as with `openssl rand -hex 32`, and sets it twice: in the project with `mb secrets set SOURCES__APP_STARTER__TOKEN`, and here as `METRICS_BOOK_FEED_TOKEN`. A feed is read over `https` from a public address alone, so not from your machine. Then `mb apps feed app_starter` in the project writes the models and a dataset with a first metric, for you to shape.

**Tell people what waits.** Take the `#` away from `service_account`, `opens` and `work` in the project's `apps/app_starter.yml`, and the `//` from the lines with `waiting` in `src/app.ts`. The server then says with `waiting.set` that an order waits for whoever holds a permission, and with `waiting.done` that it no longer does. `waiting.people("edit_orders")` names who holds a permission, to give an order to one of them. The account's key is `METRICS_BOOK_KEY`, in the server's environment alone.

**Put a piece of your screen on a page.** Take the `#` away from `views` in the project's `apps/app_starter.yml` and add `- app: {view: app_starter.open_orders, height: 240}` to a page. The frame loads `/views/open-orders` from this server, with the page's product where the view has `entity`. `src/page.ts` draws it and says how high it is with `mb.height`. Its token is for that view alone, so `/view-data/open_orders` in `src/app.ts` checks it with `part`. A view cannot ask `mb.read` or `mb.records`: ask from your server, or open the app.

**Store data.** Use any database, and keep the handled calls in the same one as your data. Keep `who.id` as the person's key, since an address and a name can change.

**Move to Postgres.** SQLite in one file needs nothing installed and serves one server well. Move to Postgres when the app runs on more than one server or in several copies, when its host keeps no disk between deploys, when writes often wait for each other, or when you need backups to a point in time. Take the orders and the handled calls over together, so a repeated call still changes nothing.

**Leave the app's name out.** Metrics Book writes it over the app, so its first page needs no title. The list keeps one for screen readers alone.

**Work on phones.** The page is as wide as its frame, not as the window: beside the sidebar a window of 1280 pixels leaves about 1010. A CSS width such as `min-width: 920px` means the frame's. Below 860 each order is a card with the total and the button at the bottom, and from there on it is a row, since that is where the columns fit. Keep that when you add a column, move the 860 when the row needs more, and look at the screen in windows of 1920, 1280, 768 and 375.

**Keep the look.** The page links `/brand/app.css` from your Metrics Book, and `src/style.css` uses its `--mb-` names, so a change of the project's colours reaches the app. Your Metrics Book serves the project's fonts to the origins of its declared apps, so the app draws them too. The page's background is `--mb-surface`, the panel around the frame.

## Put it on a server

It needs Node 24 and `https` on a host of its own, not the host of Metrics Book, on any port. Run `npm ci`, `npm run build` and `npm start` with these settings:

| Setting | Value |
| --- | --- |
| `METRICS_BOOK_URL` | Your Metrics Book, such as `https://metrics.example.com` |
| `APP_ORIGIN` | The `origin` in `apps/app_starter.yml`, exactly |
| `METRICS_BOOK_FEED_TOKEN` | The value of `SOURCES__APP_STARTER__TOKEN` in your project. Left out, the feed refuses every call |
| `METRICS_BOOK_SIGNING_KEY` | The value of `CONNECTION__APP_STARTER__SIGNING_KEY` in your project. Make one with `echo whsec_$(openssl rand -base64 32)`. Left out, the operation refuses every call |
| `SUPPLIER_URL` | Your supplier's API, over `https`. Left out, no order can be sent |
| `SUPPLIER_TOKEN` | The token your supplier takes |
| `DATABASE_FILE` | `orders.db` when left out. Keep it on a disk that stays, so a repeat is known after a restart |
| `HOST` | `0.0.0.0` in a container. Left out, only this machine reaches it |
| `PORT` | `5174` when left out |

Then run `mb apps verify app_starter --stack https://metrics.example.com`. It holds no secret, asks the feed only with none and a wrong one, and changes nothing.
