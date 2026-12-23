# Apps with their own backend

An app is a tool with its own page and backend, declared in `apps/<name>.yml`.
The project says which screens it has, what a person can do there and which roles
may. An app opens in the web app, in a frame on its own origin. `mb apps show`
marks each contract below that this version checks and does not run as "not
served yet".

`mb apps new purchasing --starter ../purchasing` writes the file below and a
working app beside the project: a server that checks the person, a page with one
screen, and tests. Change that into the app you need. Its README says how to run it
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

- **Permissions.** A permission is held by the roles it lists and by nobody else.
  `admin` is not exempt: a list that should include admins names `admin`. A
  permission without `roles` is held by nobody. `writes: true` marks one that
  changes something, and `sensitive: true` one that shows what most colleagues
  should not see. `viewer`, the role everyone has, may not hold a sensitive one.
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

The optional contracts. Every name in them must exist, and each entry names the
permission it needs:

| Key | What it declares |
|---|---|
| `service_account` | the account in `access/service_accounts.yml` the backend signs in as, for this app alone |
| `attributes` | the assigned row values the app receives about the person, like `[markets]` |
| `opens` | what a page or another app may open here: a `path` with `{key}`, and an `entity` that is a model's unique key |
| `operations` | what the backend accepts from an action: `path`, `object`, and a permission with `writes: true` |
| `actions`, `records`, `links` | the actions, record types and pages the app's page may ask for |
| `reads` | governed numbers: `rows`, `metrics` and `filters` |
| `provides` | live columns for a page: `path`, `by` and typed `columns` |
| `views` | a piece of the app as a block: `path`, `entity`, `takes` |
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
permissions and the listed `attributes`; `mb.records` for the listed `records`;
`mb.open` for the listed `links` that the person may see; and `mb.can`, `mb.title`,
`mb.path`, `mb.unsaved` and `mb.notice`. Not yet: `opens`, `operations`, `actions`,
`reads`, `provides`, `views`, `feeds`, `work`, and pausing an app.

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
server refuses, not the name. `mb.on("theme" | "path" | "permissions", listener)` says what changes later. The page
must say hello before its `load` event ends, and `connect` does. Without the package
it posts `{type: "mb.hello", contract: "trial-1"}` to its parent window and gets one
port back.

Three more things the app needs:

- `Content-Security-Policy: frame-ancestors <the address of Metrics Book>` on its page,
  and nothing wider.
- `/.well-known/metrics-book.json`, public: `contract`, the `permissions`,
  `operations` and `feeds` its code knows, and `protected`, one GET address that
  needs a token.
- A card for each row where a row does not fit, below about 920 pixels. A CSS width is
  the frame's and not the window's: beside the sidebar, 1280 leaves about 1010.
  `/brand/palette.css` and `/brand/look.css` of Metrics Book hold the project's look, as
  `--mb-` names, and declared apps may load its fonts.

A server in another language checks the token itself: EdDSA alone, the header type
`mb-app+jwt`, the key by `kid` from `<Metrics Book>/api/auth/jwks`, `iss` your Metrics
Book, `aud` the app's origin, `use` `app`, `contract` `trial-1`, and `exp` with at most
30 seconds of leeway. `@metrics-book/app/vectors.json` has tokens to accept and to
refuse, to test that with. The guide at
[Apps with their own backend](https://metricsbook.io/docs/guides/apps-with-a-backend/)
has the check in Python.

## Run and check it

- `mb dev up --app purchasing=http://purchasing.localhost:5174` opens the app from
  this machine in the development stack. Start the app yourself, with the stack's
  address and that origin. The option is for that start alone.
- `mb apps verify purchasing --stack https://metrics.example.com` asks a running app
  for its manifest, its `frame-ancestors` and a 401 to no token and to four wrong ones.
  With `--stack`, `frame-ancestors` names that address and no other site.
  Add `--url http://purchasing.localhost:5174` for the one on this machine. A pass
  shows that the app checks the signature. The audience and the time of a well signed
  token are proven by the app's own tests on `vectors.json`.

Cerbos decides with three policies: `app` (`open`), `app_permission` (`hold`) and
`app_service` (`set_work`, `list_people`, `read`). A project from before them
runs `mb access policies sync`; without them every app is denied.

`mb apps list` and `mb apps show <name>` read the files, and `mb check` refuses a
wrong one, naming what is nearest.
