---
title: Apps with their own backend
description: Declare a tool that has its own backend, who may use it and what each role can do there.
---

A company also needs tools to act on its numbers, such as one to order stock or approve an invoice. You declare such a tool in one file, `apps/<name>.yml`. The file says which screens the app has, what a person can do there and which roles may.

This version checks the file, compiles it and shows it with `mb apps`. It does not open an app yet: nothing appears in the sidebar, and no token or number reaches the app.

## Declare an app

```yaml
# apps/purchasing.yml
label: Purchasing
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

`mb help apps` explains every other key: what the app may read, the actions it accepts, the live columns it gives a page and the tables it gives back.

## Decide who can do what

A permission is something a person can do, in words a manager would use.

- Only the roles in `roles` hold it. An administrator does not hold it by being one. Name `admin` where admins should.
- A permission without `roles` is held by nobody, and `mb check` warns.
- `writes: true` marks a permission that changes something.
- `sensitive: true` marks one that shows what most colleagues should not see. `mb check` refuses it for `viewer`, the role everyone has.

A person who holds none of an app's permissions cannot open it. [Access policies](/docs/guides/access-policies/) decide this in Cerbos, with the policies `app.yaml`, `app_permission.yaml` and `app_service.yaml`.

## Give a staging stack its own app

The file names the production origin. Another deployment, such as staging, names its own in `APP_ORIGINS`, beside `PUBLIC_BASE_URL`:

```bash
APP_ORIGINS=purchasing=https://purchasing.staging.example.com
```

Put a comma between two apps. The api refuses to start on an app the project does not declare, on two apps with one origin, and on an app at the host of `PUBLIC_BASE_URL`, whatever the port: a browser would send it the sign-in cookie. An origin is `https` and a public host name. Only a stack at `localhost` also takes `http://purchasing.localhost:5174`.

## See what you declared

```bash
mb apps list
mb apps show purchasing
```

`mb apps show` lists each permission with its roles, then each part of the file. It marks what this version does not serve yet.

## Add it to an existing project

A new project from `mb init` has all of this. In an older one:

1. Add an owner for `/apps/`, `/handlers/`, `/actions/` and `/connections/` to `.github/CODEOWNERS`, and merge that change on its own. The file needs an owner too, such as `/.github/`.
2. Add the folder in a second change. `mb check` refuses files in `apps/` or `handlers/` without an owner (`apps.owner_missing`), and a new folder whose owner the protected branch does not name yet (`apps.owner_unreviewed`). Otherwise one change could add an app and name its own author as the reviewer. The change that adds the folder holds the latest commit of the protected branch: `mb check` asks you to merge it in when it does not.
3. Run `mb access policies sync --dry-run`, read the diff, then run it without `--dry-run`. Without the three policies every app is denied, and `mb check` says so (`apps.policies_outdated`).

A project without `apps/` and `handlers/` needs none of this.

`mb check` compares with the default branch of `origin`, or with `--protected-base BRANCH`. A checkout that has neither, such as a shallow one, a first commit or the default branch itself, cannot tell who owned what before. There `mb check` warns, and the order is yours to keep: owner first, folder second.

GitHub reads only the `CODEOWNERS` file of the repository. When your project is a folder inside a larger repository, the file in the project asks nobody for a review, and `mb check` warns. Name the owners in the repository's own file, with the project's folder in front, such as `/analytics/apps/`.

In a project with syncs, both folders are part of the reviewed definitions once they exist. Adding one changes `CODEOWNERS`, so exports pause until a person records a new activation.

## Not the same as

- A [frontend of your own](/docs/guides/build-your-own-frontend/) is a site outside Metrics Book that signs people in with OAuth. It is declared in `access/apps.yml`.
- An HTML app is a file under `semantic/apps/` with no backend.
