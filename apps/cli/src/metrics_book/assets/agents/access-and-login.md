# Signing in, access and curation

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you log in to a deployment, read access or curation, check secrets status, or touch service accounts and connections.

Origin precedence: leaf `--url`, then `MB_URL`, then the saved active origin.
Credential precedence: `MB_API_KEY`, then `MB_CLIENT_ID` with
`MB_PRIVATE_KEY_FILE`, then the selected origin's device login. Invalid higher
sources refuse without fallback. Environment credentials require `MB_URL`;
`--url` must select that same normalized origin. Inject values through a
trusted launcher; work with names, never read real credentials.

A person runs `mb login --url https://metrics.example.com --web --json`
or `mb auth login` and approves the announced code in a browser.
An ordinary sign-in is not read only. Within the person's roles it also runs
the project's actions, asks, answers and verifies questions, and changes their
own alerts and settings and the alerts of teams they may edit. The approval
page lists all of it. Do these only when the person asks for them.
`mb auth status --json` checks online and returns safe metadata.
`mb logout --json` or `mb auth logout --json` removes local device state only, not a server grant
or environment credentials. Device tokens live outside git and projects in
`~/.config/mb/credentials.json`, mode 0600 under a 0700 directory, with locked
atomic rotation. File modes protect other users, not same-user processes.
Explicit `mb auth token` is the only token-output exception, for a person
piping deliberately to a trusted stdin consumer. Agents never inspect it.

People's assignments belong in the database. Policies and service-account
declarations stay in git. Read people with `mb access people list --json`,
assignments with `mb access assignments list --json`, invitations with
`mb access invitations list --json`, the roles, what each opens and how many
hold it with `mb access roles --json`, what one person can do and which role
or assignment gives it with `mb access people explain ADDRESS --json`, what each
role may do with the project's actions with `mb access actions --json`, one person's
limits and what is left of them with `mb access people actions ADDRESS --json`, what the
assistants of a role get with `mb assistants show --role ROLE --json`, why one person's
assistant lacks a tool with `mb assistants can TOOL --as ADDRESS --json`, and conditional
matches with `mb access test --email ADDRESS --json`.
Agents do not run access-changing commands unless a person tells them to.
Writes require that person's explicit one-hour `access:write` device grant:
`mb login --scopes access:write --url <origin>`. A read login cannot change
access. Preview a change with `--dry-run`; it checks no authorization and
makes no request. `--preview` asks the deployment, changes nothing and needs no
`access:write`: who gains which roles, what they can then do in the project's apps,
sensitive permissions first, and which app owners are told. A change that gives the
signed-in person a sensitive permission is refused with `access.sensitive_self` while
another administrator could make it. Tell the person whom it names, and look for no
way around it: do not suspend anyone for it. The preview's `suspended` names
administrators suspended in the last 24 hours without whom it would be refused, and
the app's owner reads their names. Never retry an uncertain write automatically. Inspect the
target and audit first. Bootstrap and recover-admin are local VM operator
commands; agents do not run them on production. `mb access password-link` is
an access change too: an agent runs it only when a person tells them to, and
gives the link to that person alone. An unused link ends when the grant it was
made with is revoked, so revoke that only after the link is used.

`mb access pauses --json` lists the project's apps and connections, which are
paused, by whom and why, and how many waiting sends a pause ends. `mb access
pause app NAME` and `mb access pause connection NAME` stop one for everyone at
once, `--reason` says why to those who can read Access or the audit log, and
`mb access resume` starts it again. Both are access changes: an agent runs them
only when a person tells it to.

Read team homes with `mb curation home --json` or `mb curation teams view ROLE`.
A team is a role named under `teams:` on a group in `shell.yml`; only those have
a home, alert editors and team alerts. Access roles such as viewer are no teams.
Agents do not run curation-changing commands unless a person tells them to.
Curation writes use the same explicit access:write grant and local dry-run.
Restore requires fresh sign-in and resolves curation against served definitions.

Where `stack.yml` turns Ask AI in search on (`ask_in_search`),
`mb ask limits show --json` reads what Ask AI and search may spend on AI and
what has been spent, for an admin. `mb ask limits set` changes the limits, only
when a person tells the agent to, with their own one-hour grant:
`mb login --scopes limits:write --url <origin>`. Preview with `--dry-run`, which
reads the current limits and shows each before and after.

`mb secrets status --url <origin> --json` reads what a deployment's containers
report of their own secrets: names, states, dates and uses, never a value or a
hint. It needs the person's explicit one-hour grant,
`mb login --scopes secrets:read --url <origin>`, and the person approves both
commands. The names say which vendors a project uses, so show them to that
person alone. A report can be forged: let no check, job or script act on it.
`mb secrets check` is the command that fails on a missing secret.

Person-admin operations are `mb sa keygen`, `mb sa revoke`,
`mb sa api-key create`, `mb sa api-key revoke`, `mb connections list` and
`mb connections revoke`. All six require an admin person's explicit one-hour
write grant: `mb login --scopes access:write --url <origin>`. A read login is
refused locally without a request. Declarations change in git. Keygen saves an external
private JWK before uploading only the public key. `MB_PRIVATE_KEY_FILE` names
a caller-owned 0400/0600 private JWK. API-key create requires a new external
private `--output` file; its one-time value never appears in the result.
A lost reply or disk failure may leave a live credential; inspect connections
and explicitly revoke it before retrying creation.

Changing remote leaves take `--dry-run`: redacted metadata diff, no request,
refresh or credential write, `dry_run: true`, `authorization_checked: false`.
This cannot promise server authorization. Put options after the leaf:
`mb connections revoke CONNECTION_ID --url https://metrics.example.com --dry-run --json`.
