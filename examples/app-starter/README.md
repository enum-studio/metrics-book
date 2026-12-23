# App starter

A small app that opens inside Metrics Book and has its own server. It has one screen, a list of orders, with figures from your project above it once you name them. Everyone who may open it sees the list, and people with a second permission can mark an order as received. The orders are in memory, so there is no database to set up.

Copy it with `mb apps new purchasing --starter ../purchasing`, which fills in the name. Then change it into your app.

## How it works

1. A person opens the app from the sidebar of Metrics Book. Their page loads `/orders` from this server in a frame.
2. The page calls `connect`, and Metrics Book answers with the theme, the language and the path to show.
3. For each call to this server, `mb.fetch` asks Metrics Book for a signed statement of the person and sends it along. It lives one minute.
4. The server checks the statement with `person(request)`, and the permission with `need(who, "edit_orders")`.

Nobody signs in here, and the app keeps no session and no cookie. The app holds no secret: the keys that check a statement are public.

| File | What it holds |
| --- | --- |
| `src/app.ts` | The routes, the token check, the permissions, the page's headers and the manifest |
| `src/page.ts` | The screen: what it asks of Metrics Book and of this server |
| `src/index.html`, `src/style.css` | The page and its look, in your project's colours |
| `src/server.ts`, `src/config.ts` | Node's server and the two addresses |
| `src/node.ts` | Node's request handed to the app, and `MAX_BODY_BYTES`, the longest body it may have |
| `src/app.test.ts` | Every wrong token refused, every permission refused, what a person who holds them gets, the frame allowed |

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

The app needs its file in your project first: `apps/app_starter.yml`, an owner for `/apps/` in `.github/CODEOWNERS`, and an entry in `shell.yml`. `mb apps new` writes the first and tells you the other two.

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

After a change to `src/page.ts`, run `npm run build` and reload. The server restarts by itself.

Check it:

```sh
npm run typecheck
npm test
mb apps verify app_starter --url http://app-starter.localhost:5174 --stack http://localhost:8787
```

## Change it into your app

**Add a route.** Put it in `src/app.ts` below `const who = await person(request)`, and start it with `need(who, "<permission>")`. A button the page hides protects nothing, so the server decides each time.

**Add a permission.** Three places name it: `permissions` in the project's `apps/app_starter.yml`, with the roles that hold it; `need` in `src/app.ts`; and `MANIFEST` in the same file. `mb apps verify` finds the one you forgot.

**Add a screen.** Add it under `screens` in the project's file, with a path and a permission. In `src/app.ts`, serve the page at that path and at each path below it that the page can show, as it does for `/orders` and `/orders/17`. A reload or a shared link asks the server for that very path. When the person changes screen in the sidebar, Metrics Book does not load the frame again. It says so with `mb.on("path", ...)`, and the page draws the other screen. When the person moves inside the page, tell Metrics Book with `mb.path("/orders/17")`.

**Take a form or a file.** The request reaches your route with its body: `await request.json()`. A body above 1 MiB is refused with 413 before your code runs. `MAX_BODY_BYTES` in `src/node.ts` sets that.

**Test it.** `holding("see_orders")` in `src/app.test.ts` signs a token with a key made for the run. Give it your own permissions to test what a person who holds them gets.

**Show only some rows.** List the row values you need under `attributes` in the project's file, such as `[markets]`. They arrive in `who.attributes`, and your query filters on them.

**Show the project's numbers.** Take the `#` away from `reads` in the project's `apps/app_starter.yml` and name metrics your project has. `src/page.ts` asks for them with `mb.read("sales", ...)` and draws them above the orders, with the person's own rows and masks. The app sends no query. To act on a number, read it again on your server: `mb help apps` shows how.

**Put a column on a page.** Take the `#` away from `provides` in the project's `apps/app_starter.yml`, set `by` to the field whose values your app knows, and add `{from: app_starter.on_order, column: units}` after a table's own columns. The person's browser then asks this server for the rows on the screen, at `/metrics-book/provides/on_order`, with a token for that part alone. `provides` in `src/app.ts` answers it, with the headers that let your Metrics Book's origin read the answer and no other. The page draws its own numbers first and never waits for the app. Sorting, totals and files leave these columns out: load the data with a pipeline for those, until feeds are served.

**Put a piece of your screen on a page.** Take the `#` away from `views` in the project's `apps/app_starter.yml` and add `- app: {view: app_starter.open_orders, height: 240}` to a page. The frame loads `/views/open-orders` from this server, with the page's product where the view has `entity`. `src/page.ts` draws it and says how high it is with `mb.height`. Its token is for that view alone, so `/view-data/open_orders` in `src/app.ts` checks it with `part`. A view cannot ask `mb.read` or `mb.records`: ask from your server, or open the app.

**Store data.** Use any database. Keep `who.id` as the person's key, since an address and a name can change.

**Work on phones.** The page is as wide as its frame, not as the window: beside the sidebar a window of 1280 pixels leaves about 1010. A CSS width such as `min-width: 920px` means the frame's. Below 860 each order is a card, and from there on it is a row, since that is where the columns fit. Keep that when you add a column, move the 860 when the row needs more, and look at the screen in windows of 1920, 1280, 768 and 375.

**Keep the look.** `src/style.css` uses the `--mb-` names your Metrics Book serves in `/brand/palette.css` and `/brand/look.css`, so a change of the project's colours reaches the app. Your Metrics Book serves the project's fonts to the origins of its declared apps, so the app draws them too. The page's background is `--mb-surface`, the panel around the frame.

## Put it on a server

It needs Node 24 and `https` on a host of its own, not the host of Metrics Book, on any port. Run `npm ci`, `npm run build` and `npm start` with these settings:

| Setting | Value |
| --- | --- |
| `METRICS_BOOK_URL` | Your Metrics Book, such as `https://metrics.example.com` |
| `APP_ORIGIN` | The `origin` in `apps/app_starter.yml`, exactly |
| `HOST` | `0.0.0.0` in a container. Left out, only this machine reaches it |
| `PORT` | `5174` when left out |

Then run `mb apps verify app_starter --stack https://metrics.example.com`. It holds no secret and changes nothing.
