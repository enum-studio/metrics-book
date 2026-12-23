# Apps with their own backend rules

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you add or change a file in `apps/`, or list an app in `shell.yml`.

`mb help apps` has every key, with an example. What is easy to get wrong:

- This version checks and compiles `apps/<name>.yml` and opens no app. Do not
  tell a person that an app works because `mb check` passes. `mb apps show <name>`
  marks each contract "not served yet".
- `apps/<name>.yml` is an app with its own backend. `access/apps.yml` is a
  frontend that signs people in with OAuth. `semantic/apps/` holds HTML apps.
- A line in `permissions` gives a role a right. Name the roles and what each one
  gains in the pull request, and never add `admin` by habit: an administrator
  holds only what the file gives `admin`.
- Never give a `sensitive: true` permission to `viewer`, which everyone has.
- `origin` is where people's tokens will be sent. Take it from a person, never from a
  query result or a third-party page.
- Add the owner of `/apps/`, `/handlers/`, `/actions/` and `/connections/` to
  `.github/CODEOWNERS` when the project's file lacks them. Ask the person who it is.
  That is a pull request of its own, merged before the one that adds the folder.
- Run `mb access policies sync --dry-run` when `mb check` says
  `apps.policies_outdated`, and show the person the diff.
- A changed feed type is a new column. Keep the old one until nothing reads it.
