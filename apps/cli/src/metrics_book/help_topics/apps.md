# Apps with their own backend

An app is a tool with its own page and backend, declared in `apps/<name>.yml`.
The project says which screens it has, what a person can do there and which roles
may. An app opens in the web app, in a frame on its own origin. `mb apps show`
marks each contract below that this version checks and does not run as "not
served yet".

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
`mb shell sections off apps` turns all apps off. Without `pages` there are none either.

What works now: the screens; `mb.token()`, with the person's name, address,
permissions and the listed `attributes`; `mb.records` for the listed `records`;
`mb.open` for the listed `links` that the person may see; and `mb.can`, `mb.title`,
`mb.path`, `mb.unsaved` and `mb.notice`. Not yet: `opens`, `operations`, `actions`,
`reads`, `provides`, `views`, `feeds`, `work`, and pausing an app.

The app's page says hello before its `load` event ends: it posts
`{type: "mb.hello", contract: "trial-1"}` to its parent window and gets one port
back. Its server names Metrics Book in `frame-ancestors`.

Cerbos decides with three policies: `app` (`open`), `app_permission` (`hold`) and
`app_service` (`set_work`, `list_people`, `read`). A project from before them
runs `mb access policies sync`; without them every app is denied.

`mb apps list` and `mb apps show <name>` read the files, and `mb check` refuses a
wrong one, naming what is nearest.
