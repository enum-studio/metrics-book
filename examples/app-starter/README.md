# App starter

A small app that opens inside Metrics Book and has its own server. It has one screen, a list of orders, with figures from your project above it once you name them. Everyone who may open it sees the list, and people with a second permission can receive an order. Receiving is an action of your project: the person confirms it in Metrics Book, which then calls this server. The orders are in memory, and what was received is in one SQLite file, so there is no database to set up.

Copy it with `mb apps new purchasing --starter ../purchasing`, which fills in the name. Then change it into your app.

## How it works

1. A person opens the app from the sidebar of Metrics Book. Their page loads `/orders` from this server in a frame.
2. The page calls `connect`, and Metrics Book answers with the theme, the language and the path to show.
3. For each call to this server, `mb.fetch` asks Metrics Book for a signed statement of the person and sends it along. It lives one minute.
4. The server checks the statement with `person(request)`, and the permission with `need(who, "see_orders")`.
5. To receive an order, the page calls `mb.action`. Metrics Book shows its own dialog, checks that the person holds `edit_orders`, and calls `/metrics-book/operations/receive_order` with a signature. `operations` in `src/app.ts` checks it and runs the change once.

Nobody signs in here, and the app keeps no session and no cookie. The keys that check a statement are public. The app has two secrets: the token its feed is read with, and the key Metrics Book signs its calls with. It starts without them, and refuses both kinds of call until they are set.

| File | What it holds |
| --- | --- |
| `src/app.ts` | The routes, the token check, the permissions, the page's headers and the manifest |
| `src/page.ts` | The screen: what it asks of Metrics Book and of this server |
| `src/store.ts` | What was received, and the calls carried out, in one SQLite database |
| `src/index.html`, `src/style.css` | The page and its look, in your project's colours |
| `src/server.ts`, `src/config.ts` | Node's server, the two addresses, the two secrets and the database's file |
| `src/node.ts` | Node's request handed to the app, and `MAX_BODY_BYTES`, the longest body it may have |
| `src/app.test.ts` | Every wrong token refused, every permission refused, what a person who holds them gets, the operation closed to all but a signed call and run once, the feed closed without its token, the frame allowed |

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

The app needs its files in your project first: `apps/app_starter.yml` and `actions/app_starter_receive_order.yml`, an owner for `/apps/` and `/actions/` in `.github/CODEOWNERS`, and an entry in `shell.yml`. `mb apps new` writes the two files and tells you the other two.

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

Receiving an order from the page is a signed call, which Metrics Book makes over `https` to a public address alone. On your machine a command delivers it. A person adds a signing key to the project's `.env.local`, which is gitignored:

```sh
printf 'CONNECTION__APP_STARTER__SIGNING_KEY=whsec_%s\n' "$(openssl rand -base64 32)" >> .env.local
```

Start the app with the same value as `METRICS_BOOK_SIGNING_KEY` beside the two variables above, without printing it. Then, in your project, with the same `MB_DEV_PORT` as the stack, leave this running:

```sh
MB_DEV_PORT=8787 mb apps try app_starter --queued --watch \
  --app app_starter=http://app-starter.localhost:5174
```

Press **Receive order** in the app and confirm. The command prints `done`, the panel says the same, and Sent lists it as delivered on this computer.

To send the operation without a press:

```sh
MB_DEV_PORT=8787 mb apps try app_starter receive_order --object PO-1042 \
  --app app_starter=http://app-starter.localhost:5174 --json
```

Add `--expect refused` to see the app refuse a wrong key, an old time and another operation, and answer a repeated send as the first. `npm test` signs a call itself and runs the operation without a stack.

After a change to `src/page.ts`, run `npm run build` and reload. The server restarts by itself.

Check it:

```sh
npm run typecheck
npm test
mb apps verify app_starter --url http://app-starter.localhost:5174 --stack http://localhost:8787
```

## Change it into your app

**Add a route.** Put it in `src/app.ts` below `const who = await person(request)`, and start it with `need(who, "<permission>")`. A button the page hides protects nothing, so the server decides each time.

**Add a permission.** Three places name it: `permissions` in the project's `apps/app_starter.yml`, with the roles that hold it; `need` or an operation in `src/app.ts`; and `MANIFEST` in the same file. `mb apps verify` finds the one you forgot.

**Add an operation.** For a write that spends money, cannot be undone or an auditor will ask about. Declare it under `operations` in the project's file, with a permission that says `writes: true`, and add an action in `actions/` with `target: {app: app_starter, operation: <name>}`, listed under `actions` in the app's file. In `src/app.ts`, give it a path above `const who = await person(request)` and add its name to `MANIFEST`. Check the state of the object in the change: Metrics Book checked the person, not the order. Keep the change and the call's id in one transaction, as `src/store.ts` does.

**Add a screen.** Add it under `screens` in the project's file, with a path and a permission. In `src/app.ts`, serve the page at that path and at each path below it that the page can show, as it does for `/orders` and `/orders/17`. A reload or a shared link asks the server for that very path. When the person changes screen in the sidebar, Metrics Book does not load the frame again. It says so with `mb.on("path", ...)`, and the page draws the other screen. When the person moves inside the page, tell Metrics Book with `mb.path("/orders/17")`.

**Take a form or a file.** The request reaches your route with its body: `await request.json()`. A body above 1 MiB is refused with 413 before your code runs. `MAX_BODY_BYTES` in `src/node.ts` sets that.

**Test it.** `holding("see_orders")` in `src/app.test.ts` signs a token with a key made for the run. Give it your own permissions to test what a person who holds them gets.

**Show only some rows.** List the row values you need under `attributes` in the project's file, such as `[markets]`. They arrive in `who.attributes`, and your query filters on them.

**Show the project's numbers.** Take the `#` away from `reads` in the project's `apps/app_starter.yml` and name metrics your project has. `src/page.ts` asks for them with `mb.read("sales", ...)` and draws them above the orders, with the person's own rows and masks. The app sends no query. To act on a number, read it again on your server: `mb help apps` shows how.

**Put a column on a page.** Take the `#` away from `provides` in the project's `apps/app_starter.yml`, set `by` to the field whose values your app knows, and add `{from: app_starter.on_order, column: units}` after a table's own columns. The person's browser then asks this server for the rows on the screen, at `/metrics-book/provides/on_order`, with a token for that part alone. `provides` in `src/app.ts` answers it, with the headers that let your Metrics Book's origin read the answer and no other. The page draws its own numbers first and never waits for the app. Sorting, totals and files leave these columns out: give the data to the warehouse with a feed for those.

**Make metrics of your data.** `feeds` in the project's `apps/app_starter.yml` declares the orders as a table, and `ordersFeed` in `src/app.ts` gives them. Metrics Book asks each hour for the rows that changed since the last time, and once a week for all of them. Each order has a `change` number that grows with every change of any order: with a database, take it from one counter row in the transaction that changes the order, since a sequence or a time can lose a row. The example's numbers start again with the server, which the next whole table puts right; a database keeps them. Give every declared column in every row, `null` where it is empty, and a decimal as text. A person makes a token, such as with `openssl rand -hex 32`, and sets it twice: in the project with `mb secrets set SOURCES__APP_STARTER__TOKEN`, and here as `METRICS_BOOK_FEED_TOKEN`. A feed is read over `https` from a public address alone, so not from your machine. Then `mb apps feed app_starter` in the project writes the models and a dataset with a first metric, for you to shape.

**Tell people what waits.** Take the `#` away from `service_account`, `opens` and `work` in the project's `apps/app_starter.yml`, and the `//` from the lines with `waiting` in `src/app.ts`. The server then says with `waiting.set` that an order waits for whoever holds a permission, and with `waiting.done` that it no longer does. `waiting.people("edit_orders")` names who holds a permission, to give an order to one of them. The account's key is `METRICS_BOOK_KEY`, in the server's environment alone.

**Put a piece of your screen on a page.** Take the `#` away from `views` in the project's `apps/app_starter.yml` and add `- app: {view: app_starter.open_orders, height: 240}` to a page. The frame loads `/views/open-orders` from this server, with the page's product where the view has `entity`. `src/page.ts` draws it and says how high it is with `mb.height`. Its token is for that view alone, so `/view-data/open_orders` in `src/app.ts` checks it with `part`. A view cannot ask `mb.read` or `mb.records`: ask from your server, or open the app.

**Store data.** Use any database, and keep the handled calls in the same one as your data. Keep `who.id` as the person's key, since an address and a name can change.

**Move to Postgres.** SQLite in one file needs nothing installed and serves one server well. Move to Postgres when the app runs on more than one server or in several copies, when its host keeps no disk between deploys, when writes often wait for each other, or when you need backups to a point in time. Take the orders and the handled calls over together, so a repeated call still changes nothing.

**Work on phones.** The page is as wide as its frame, not as the window: beside the sidebar a window of 1280 pixels leaves about 1010. A CSS width such as `min-width: 920px` means the frame's. Below 860 each order is a card, and from there on it is a row, since that is where the columns fit. Keep that when you add a column, move the 860 when the row needs more, and look at the screen in windows of 1920, 1280, 768 and 375.

**Keep the look.** `src/style.css` uses the `--mb-` names your Metrics Book serves in `/brand/palette.css` and `/brand/look.css`, so a change of the project's colours reaches the app. Your Metrics Book serves the project's fonts to the origins of its declared apps, so the app draws them too. The page's background is `--mb-surface`, the panel around the frame.

## Put it on a server

It needs Node 24 and `https` on a host of its own, not the host of Metrics Book, on any port. Run `npm ci`, `npm run build` and `npm start` with these settings:

| Setting | Value |
| --- | --- |
| `METRICS_BOOK_URL` | Your Metrics Book, such as `https://metrics.example.com` |
| `APP_ORIGIN` | The `origin` in `apps/app_starter.yml`, exactly |
| `METRICS_BOOK_FEED_TOKEN` | The value of `SOURCES__APP_STARTER__TOKEN` in your project. Left out, the feed refuses every call |
| `METRICS_BOOK_SIGNING_KEY` | The value of `CONNECTION__APP_STARTER__SIGNING_KEY` in your project. Make one with `echo whsec_$(openssl rand -base64 32)`. Left out, the operation refuses every call |
| `DATABASE_FILE` | `orders.db` when left out. Keep it on a disk that stays, so a repeat is known after a restart |
| `HOST` | `0.0.0.0` in a container. Left out, only this machine reaches it |
| `PORT` | `5174` when left out |

Then run `mb apps verify app_starter --stack https://metrics.example.com`. It holds no secret, asks the feed only with none and a wrong one, and changes nothing.
