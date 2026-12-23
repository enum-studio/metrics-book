# Apps with their own backend are declared in git, and denied unless given

`apps/<name>.yml` declares a tool that has its own backend: its screens, what a
person can do there and which roles may. The
[dated spec](../specs/2026-12-23-apps-and-their-contracts.md) records the whole
design. This page holds the decisions of the parts that are built.

Built so far: the file, its checks, its policies, the compiled catalog, and
`mb apps list` and `show`. In the api: the token, the apps in `/shell`, the page's
`frame-src` and `APP_ORIGINS`. In the web app: the frame, the bridge and the entries in
the navigation. An app opens. What it accepts, reads, feeds and tells people of its work is
checked and not run.

## Decision

- **Denied unless given.** A permission is held by the roles its file lists.
  `admin` is not exempt, as with actions. A role list that is missing, empty or not
  a list gives nobody, in the policy and in the compiled catalog.
- **Cerbos decides, with the file as its input.** Three resource kinds ship with
  every project: `app` (`open`), `app_permission` (`hold`) and `app_service`
  (`set_work`, `list_people`, `read`). The first two allow people only. The third
  allows only the service account the app's file names, whatever its roles are.
- **`viewer` is the role everyone has.** The channel, domain and anonymous rules
  already read it so. A `sensitive` permission is refused for it.
- **The folder is reviewed like `access/`.** `apps/` and `handlers/` need an owner in
  `CODEOWNERS` once they hold a file or a submodule. Both are in the definition digest.
- **Syncs ask for the owner only when the folder is in the commit.** A project from
  before the folders keeps its `CODEOWNERS`, and so its activation. `mb check` looks at
  the protected base and the change, each in its own Git tree. The api looks at the parent
  and the merged tree. `mb build` also looks at the folder on disk, because the image
  copies it. Any entry counts: a file, a link or a submodule. Only `apps/` and
  `handlers/` are treated so (`owners_when_present` in `definition-paths.json`).
- **A new folder's owner is one the protected branch already names.** Otherwise one
  change could add an app and name its author as the reviewer. The base must also own
  its `CODEOWNERS` file. A folder that the base holds without an owner counts as new.
  Ownership is read at the protected branch's last commit, not where the change
  started, and a change that adds a folder must hold that commit. Without a protected
  base, such as in a shallow checkout, `mb check` cannot tell. It warns, and the guide
  gives the order: owner first, folder second. It also warns in a project below the
  repository's root, whose `CODEOWNERS` GitHub does not read.
- **An error stops the build as well as the check.** `mb build` runs the same rules
  when it compiles the catalog, so an app that `mb check` refuses is never served.
  Only the two rules that need git or `CODEOWNERS`, and the one that looks for the
  policies, are the check's alone.
- **One name, one owner.** An app shares its name with no connection, pipeline or
  frontend, compared as secrets are named. `records` is taken as well as `goals`: a
  feed loads into `raw_<app>`, and `raw_records` holds the published records.
- **An app shares its origin with no other app and no frontend.** A browser lets pages
  of one origin read each other. The api refuses to start with one on the host of
  `PUBLIC_BASE_URL`, on any port, because a browser sends a host's cookies to all of them.
- **The origin is a public host on the default port.** The sender that will deliver
  operations and read feeds takes nothing else, so a port is refused in git and not
  at the first send.
- **Only the web app's own shell names an app.** The catalog keeps the entries out of
  the shell's pages and their places beside, so a search, an export and an assistant
  still read pages alone. `GET /api/v1/shell` puts them back for a person's own browser
  session, and only the apps and screens they may open.
- **Opening needs a permission held, not `open` alone.** A project can narrow
  `app_permission` with a rule of its own. Someone left with none sees no app.
- **`APP_ORIGINS` replaces an app's origin where the catalog is loaded.** Everything after
  reads one origin: the token's audience, the policy, the shell and the version. The
  operator sets it, and it passes the rules of the file.
- **One audit row per token, for now.** One per visit needs the table `app_visit`, and a
  migration. `recordVisit` in `apps/api/src/services/apps.ts` is where it will be asked.
- **`/apps/*` is the section `apps`, and goes off with `pages` too.** Its entries stand in
  the groups of pages. A project that turned its pages off before there were apps would
  otherwise get a screen from an upgrade. Off means no entry, no card, 404 and no token.
- **A name nobody may open costs what an unknown one does.** Each token asks Cerbos about
  every app of the project, so a long answer says nothing. Stops being right when a project
  has so many apps that the question is slow.
- **Tokens have a limit a person, 120 a minute over all apps.** The operator sets
  `MB_APP_TOKENS_PER_MINUTE`. It is counted under the id `app_token:<person>` in the bucket
  of the queries, as downloads are, because a bucket of its own needs a migration.
- **The document loads again once when its policy blocks an app.** The menu follows an
  access change at once and the policy cannot. The tab remembers the origin and version it
  did that for, and never forgets them, so an app cannot make it go round.
- **A page says hello before its `load` event ends.** The shell cannot tell a late hello
  from the next page's early one. Where the browser reports a closed port, a late page
  loses its port when it goes.

## Left for a later step

An operation's signing key, `CONNECTION__<APP>__SIGNING_KEY`, is not asked for yet.
`secrets.yml` takes a `CONNECTION__` name only from a connection, so asking for it
now would be a refusal with no way out.

## When this stops being right

- When a contract is run: `SERVED` in `commands/apps.py` gains it, or `mb apps show` keeps
  saying "not served yet".
- When a permission takes a `policy:` of its own, the schema gains the key.
- When `contract: 1` is released, `CONTRACTS` in `project/app_files.py` gains it.
