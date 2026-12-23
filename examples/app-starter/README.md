# App starter

A small app that opens inside Metrics Book and has its own server. It has one screen, a list of orders. Everyone who may open it sees the list, and people with a second permission can mark an order as received. The orders are in memory, so there is no database to set up.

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
| `src/app.test.ts` | Every wrong token refused, every permission refused, the frame allowed |

## Run it beside a stack on your machine

The app needs its file in your project first: `apps/app_starter.yml`, an owner for `/apps/` in `.github/CODEOWNERS`, and an entry in `shell.yml`. `mb apps new` writes the first and tells you the other two.

In your project:

```sh
MB_DEV_PORT=8787 mb dev up --app app_starter=http://app-starter.localhost:5174
```

`--app` says where the app runs, for this start of the development stack only. Give it again the next time you run `mb dev up`. The file keeps the `https` address.

Then here:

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

**Add a screen.** Add it under `screens` in the project's file, with a path and a permission. Serve the page at that path in `src/app.ts`. When the person changes screen in the sidebar, Metrics Book does not load the frame again. It says so with `mb.on("path", ...)`, and the page draws the other screen. When the person moves inside the page, tell Metrics Book with `mb.path("/orders/17")`.

**Show only some rows.** List the row values you need under `attributes` in the project's file, such as `[markets]`. They arrive in `who.attributes`, and your query filters on them.

**Store data.** Use any database. Keep `who.id` as the person's key, since an address and a name can change.

**Work on phones.** Below 1024 pixels each order is a card, and from 1024 on it is a row. Keep that when you add a column, and look at the screen at 1920, 1280, 768 and 375.

**Keep the look.** `src/style.css` uses the `--mb-` names your Metrics Book serves in `/brand/palette.css` and `/brand/look.css`, so a change of the project's colours reaches the app. A font your project ships is not served to other sites yet. The app falls back to the next font in the list.

## Put it on a server

It needs Node 24 and `https` on a host of its own, not the host of Metrics Book, on any port. Run `npm ci`, `npm run build` and `npm start` with these settings:

| Setting | Value |
| --- | --- |
| `METRICS_BOOK_URL` | Your Metrics Book, such as `https://metrics.example.com` |
| `APP_ORIGIN` | The `origin` in `apps/app_starter.yml`, exactly |
| `HOST` | `0.0.0.0` in a container. Left out, only this machine reaches it |
| `PORT` | `5174` when left out |

Then run `mb apps verify app_starter --stack https://metrics.example.com`. It holds no secret and changes nothing.
