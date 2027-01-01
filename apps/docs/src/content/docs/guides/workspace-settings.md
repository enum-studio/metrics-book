---
title: Configure a deployment
description: Find settings for a running workspace and set DuckDB profiling limits.
---

## Find the setting you need

| To change | Where to go |
| --- | --- |
| Product name, colours, logo, fonts and available themes | Edit the project's brand settings and rebuild the images. [Brand your workspace](/docs/guides/appearance/) |
| Sidebar groups and team shortcuts | Edit `shell.yml` for sidebar groups. Use **Settings > Access > Teams** for a team's saved links. [Build Pages and team navigation](/docs/guides/pages/) |
| Who can sign in and what they can read | Use **Settings > Access > People** for assignments. Review changes to the Cerbos policies in `access/policies/` in git. [Access policies](/docs/guides/access-policies/) |
| What readers can see in the catalog | Set the SQL publishing switches and preview column lists in `stack.yml`. [Document metrics and models](/docs/guides/catalog/) |
| Where alerts go | Operators enable delivery providers for the deployment. Each person chooses their channels, quiet hours and digest in **Settings > Notifications**. [Alerts and notifications](/docs/guides/notifications/) |
| How long the web app shows an answer again without asking | Set `cache: {fresh_seconds: 300}` in `shell.yml`, from 0 to 3600. A publish, a catalog sync, a deploy or a change to the reader's access ends it at once. [Keep answers between page loads](#keep-answers-between-page-loads) |
| Job schedules and performance alerts | Edit `schedules` in `stack.yml` (`sources` on a `load` names the sources it loads) and thresholds in `perf/budgets.yml`. The ecommerce project's chain runs at the start of each hour. [Operating the stack](/docs/guides/operating/) |
| How many runs people may start by hand in a day | Set `manual_runs_per_day` in `stack.yml`, from 0 to 100. The default is 10 for everyone together, and 0 turns it off. [Start a run now](/docs/guides/operating/#start-a-run-now) |

The anonymous demo shows example settings. Use a signed-in deployment to change account preferences or administer the workspace.

## See which secrets are set

**Settings > Secrets** answers "is the Shopify token set, what uses it, and when
do we replace it?" without anyone opening a secrets provider. A project decides
who sees what, in three levels. Each needs the one before it, and only admins
have them by default. [Let someone other than an admin see secrets](/docs/guides/access-policies/#let-someone-other-than-an-admin-see-secrets)

| Level | The person sees |
| --- | --- |
| Open | How many secrets are set, missing or due for rotation, and when the api and the jobs container last reported. No name. |
| Names | Also each name, what it is for, what uses it, whether it is required, set or missing, when it was set and when to replace it. A person who may see only some names is told how many more there are. |
| Hints | Also the last four characters of the values that may show them. |

No level shows a value. The page has no reveal, and the api never sends one, so
a person who needs the value asks whoever holds the secrets provider. The page
shows what the containers reported, and a report can be missing or old. A
notice says when the api or the jobs container has not reported, last reported
more than three hours ago, or runs another version. Its rows then show their
last state without a hint.

An optional secret that every container reports as missing is one you do not
use. It waits in a closed row at the end of its group, such as "3 optional, not
in use". Open the
row to see each one with what it is for, or search: a match opens it. The count
"Optional, not in use" says how many there are. A required secret with no value
counts as "Missing" and stays in the list, as does any secret that a container
has not reported.

Only the api and the jobs container report. A secret that another container
uses, such as the alert sender, shows "Not reported" with that container's
name: ask whoever runs the server. "Held on the server" marks a secret that only
the server itself holds. When the api and the jobs container hold the same name, the page shows one
line while they agree and one line each when their state, dates or last four
characters differ.

A last four shows only for a secret the vendor generated, such as an API token.
A password or a key a person chose would give away too much, so it shows "No
hint". Add `hint: last4` to the entry in `secrets.yml` for each vendor token
you add. `mb check` refuses it on a name that looks like a password or a key.
The change goes through a pull request, like any change to `secrets.yml`, and
takes effect when the images are rebuilt.

The dates come from the reports. "Set" is the day a report first carried the
value. "First seen" means the first report already had it, so it may be older.
"May have been replaced on" means a key that the marks are made with changed,
and the page cannot tell whether this value did.

### Read the same list with mb

`mb secrets status` prints what the Names level shows: each name you may list,
its state, dates and uses, grouped by area. It needs a grant of its own, which
you approve in the browser after an ordinary `mb login`:

```bash
mb login --scopes secrets:read --url https://metrics.example.com
mb secrets status --url https://metrics.example.com
```

The grant lasts at most one hour and cannot be refreshed. Your data login and an
`access:write` grant do not include it. Each read is in the audit log, as on the
page. An agent that runs either command asks you first, and then reads the names
too.

The command prints no last four characters. They are on the page, and
`mb secrets show` gives `mb`'s own hint to whoever holds the provider's
credential. It exits 0 even when a secret is missing, because a report can be
forged by a process that holds the jobs database login. Read it, and let no
script or alert act on it. To fail a script on a missing secret, use
`mb secrets check`, which asks the provider.

## Keep answers between page loads

The web app keeps each answer it reads in the browser tab, keyed by the page,
its filter values and the reader. A reload or a return to the page shows it at
once. Inside the fresh window it does not ask the API again; after it, the
page shows the kept answer and asks again behind it.

```yaml
# shell.yml
cache:
  fresh_seconds: 300 # 0 to 3600; 0 asks every time
```

The tab checks `GET /api/v1/cache` every minute and when it comes back into
view. Its `version` changes on a publish, a catalog sync, a deploy or a change
to the reader's own roles or row rule values, and every kept answer is then
asked again, inside the window or not. An answer read more than an hour ago
is never put back. Sign-out, the end of a session and the start or end of an
impersonation clear what the tab kept.

Lower the window for numbers people watch move during the day. Some screens
keep windows of their own, such as the inbox and the home's tiles; their
answers are asked again after every reload. The public demo, which has no
sign-in, keeps the default window and does not check the version.

## Limit what the warehouse may use

On BigQuery, this page sets a daily limit in bytes for loads, builds and copies: see [Warehouse settings](/docs/reference/warehouse-settings/#warehouse-resources).

On DuckDB, an administrator opens **Settings > System > Warehouse resources**. The default for a profile is **64 MiB**, **one thread** and **five seconds** per query. Set working memory from 16 to 512 MiB, threads from 1 to 4 and timeout from 1 to 30 seconds. Select **Save limits**. The deployment stores the policy and applies it to subsequent profiler runs. Open the page again to check the saved values.

Use `mb warehouse resources --json` with an administrator sign-in to inspect the active warehouse, policy and revision. To preview a CLI change, copy the returned `policy` object into `policy.json`, change the relevant values and substitute the returned revision for `REVISION`:

```sh
mb warehouse set-resources --from policy.json --expect-revision REVISION --dry-run --json
```

The dry run shows the proposed write locally. An administrator needs a separate `access:write` CLI grant to apply it. If another admin saved a change in the meantime, read the policy again before editing it. To remove the override in the UI, choose **Use project defaults**, then **Restore defaults**. [CLI reference](/docs/reference/cli/commands/#mb-warehouse-resources)


