# Apps with their own backend are declared in git, and denied unless given

`apps/<name>.yml` declares a tool that has its own backend: its screens, what a
person can do there and which roles may. The
[dated spec](../specs/2026-12-23-apps-and-their-contracts.md) records the whole
design. This page holds the decisions of the parts that are built.

Built so far: the file, its checks, its policies, the compiled catalog, and
`mb apps list` and `show`. Nothing serves an app yet.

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
  `CODEOWNERS` once they hold a file. Both are in the definition digest, so a
  project whose syncs rely on reviewed ownership needs an owner for both.
- **An error stops the build as well as the check.** `mb build` runs the same rules
  when it compiles the catalog, so an app that `mb check` refuses is never served.
  Only the two rules that need git or `CODEOWNERS`, and the one that looks for the
  policies, are the check's alone.
- **One name, one owner.** An app shares its name with no connection, pipeline or
  frontend, compared as secrets are named. `records` is taken as well as `goals`: a
  feed loads into `raw_<app>`, and `raw_records` holds the published records.
- **The origin is a public host on the default port.** The sender that will deliver
  operations and read feeds takes nothing else, so a port is refused in git and not
  at the first send.
- **The api reads the apps and leaves them out of every answer.** `/shell` drops an
  app's entry as the catalog loads, so no menu, search or export can name an app
  that does not open.

## Left for a later step

An operation's signing key, `CONNECTION__<APP>__SIGNING_KEY`, is not asked for yet.
`secrets.yml` takes a `CONNECTION__` name only from a connection, so asking for it
now would be a refusal with no way out.

## When this stops being right

- When the first app is served: the api must stop dropping the entries, and
  `mb apps show` must stop saying "not served yet".
- When a permission takes a `policy:` of its own, the schema gains the key.
- When `contract: 1` is released, `CONTRACTS` in `project/app_files.py` gains it.
