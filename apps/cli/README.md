# metrics-book

`mb` manages local projects and reads a deployment's governed catalog and data.
Install it with `uv tool install metrics-book`, or run it from a core checkout
with `uv run mb`. The docs are at https://metricsbook.io/docs/.
`mb --help --json` is the command reference: actual leaves, flags, examples and
known refusal codes. Options follow the leaf, for example
`mb search 'net sales' --url https://metrics.example.com --json`.

Every command accepts `--json`. Stdout then contains exactly one `Result`
document with `command`, `ok`, `changed`, `checks` and `refusals`.
Each refusal has exactly `code`, `field`, `value`, `rule` and `suggestion`.
Exit 0 means done, 1 refused or a failed check, 2 misuse.
Remote commands never prompt, start a listener or offer interactive selection.
The existing secrets workflow accepts a person's input as its help describes.

## Choose a deployment and credential

Origin precedence is `--url`, then `MB_URL`, then the saved active origin.
HTTPS supports private self-hosted addresses. HTTP permits only `localhost`,
`127.0.0.1` and `::1`. There are no redirects or implicit retries.
Credential precedence is `MB_API_KEY`, then `MB_CLIENT_ID` together with
`MB_PRIVATE_KEY_FILE`, then the selected origin's device login.
Invalid higher credentials refuse without falling back. Environment credentials
require `MB_URL`; an explicit `--url` must normalize to that same origin.

```bash
mb login --url https://metrics.example.com --web --json
mb auth login --url https://metrics.example.com --json
export MB_URL=https://metrics.example.com
mb auth status --json
mb auth logout --url https://metrics.example.com --dry-run --json
mb auth logout --url https://metrics.example.com --json
```

Login announces the code and bare `/device` URL on stderr. A person approves
in a browser; `--web` opens that page. Status checks the selected credential
online and prints metadata. Logout deletes only local device state. It neither
clears environment credentials nor revokes the server grant or copied tokens.
Device tokens stay in `~/.config/mb/credentials.json`, mode 0600 in a 0700
directory, outside projects and git. Rotation is locked and atomic.

Only a person deliberately invokes the token-output exception, for example:

```bash
mb auth token --url https://metrics.example.com | external-client --token-stdin
```

`external-client` stands for a trusted consumer that accepts stdin. Do not send
this output through an agent transcript. Agents use environment injection and
secret names; they never inspect real credentials or private files.

## Read the catalog and manage credentials

```bash
mb search 'net sales' --include-templates --json
mb metric ecommerce_sales.total_net_sales_excl_vat --json
mb dataset ecommerce_sales --json
mb term Cohort --json
mb lineage metric:ecommerce_sales.total_net_sales_excl_vat --direction up --json
mb query --dataset ecommerce_sales --aql 'explore { measures { total_net_sales_excl_vat } }' --json
mb page list --json
mb page preview sales/overview --png --theme dark --json
mb page export sales/overview --markdown --out overview.md --json
mb connections test CONNECTION --json
mb connections list --json
mb connections revoke CONNECTION_ID --dry-run --json
mb connections revoke CONNECTION_ID --json
mb sa keygen reporting --private-key-file /Users/me/.config/mb/reporting.json --json
mb sa revoke reporting --kid PUBLIC_KID --dry-run --json
mb sa api-key create reporting --output /Users/me/.config/mb/reporting-token --json
mb sa api-key revoke reporting --id KEY_UUID --dry-run --json
export MB_CLIENT_ID=sa:reporting
export MB_PRIVATE_KEY_FILE=/Users/me/.config/mb/reporting.json
```

`mb page list` reads the current project's page definitions. Preview and export
read the deployment through the selected credential.

Credential management requires a person authorized as admin; declarations stay
in git. Keygen writes an exclusive external 0600 private JWK, then uploads only
the public half. `MB_PRIVATE_KEY_FILE` explicitly selects a caller-owned
0400/0600 private JWK. API-key creation saves one-time material only to the new
private output file; a trusted launcher injects it as `MB_API_KEY`.
Do not set the service-account environment before completing person-admin tasks.
A lost HTTP reply or failed disk write may leave a live credential: inspect
connections and explicitly revoke it before creating another. Never replay a
credential mutation automatically.

Changing remote leaves accept `--dry-run`: a redacted metadata diff,
`dry_run: true`, `authorization_checked: false`, and no HTTP, refresh or write.
The ordinary query POST is a read. Definitions and access declarations change
in git, never through these commands. Returned links and report HTML are inert.
Read `has_more`, search mode, lineage `hidden_count` and query warnings.

Local commands remain `init`, `build`, `templates`, `fmt`, `check`, `dev`,
`skills sync`, `brand`, `help`, `secrets` and `upgrade`; consult their implemented help.
`mb verify-baseline` and `mb verify` check production with `agent_readonly` only.
A person runs `mb secrets provision` and installs the host unit with `mb host-metrics`.
