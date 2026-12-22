# Host setup

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you install host metrics, apply sizing or provision secrets on a host.

A person runs `sudo /opt/metrics-book/bin/mb host-metrics install --project-name NAME --textfiles /var/lib/metrics-book/textfiles/NAME` as root on Linux, from an `mb` installed root-owned with `sudo env UV_TOOL_DIR=/opt/metrics-book/mb-tool UV_TOOL_BIN_DIR=/opt/metrics-book/bin uv tool install metrics-book==<version>`.
Set `MB_TEXTFILES_PATH=/var/lib/metrics-book/textfiles/NAME` when starting production compose.
An agent reads the units, commands, paths and diff with `mb host-metrics install --project-name NAME --textfiles /var/lib/metrics-book/textfiles/NAME --dry-run --json`.

Sizing is automatic: the stack takes the host it runs on. `mb dev up` sizes its stack on every start; at every deploy and upgrade the operator runs `mb sizing apply --to /etc/metrics-book/NAME.sizing.env --env-file /etc/metrics-book/NAME.env --project-name NAME --json` in the project's checkout, and compose reads that file after the stack env. The split follows stack.yml's warehouse: on `postgres`, Postgres gets the build's share and its settings follow its limit. After the sized services are recreated, `mb sizing check` with the same flags, in the same checkout, exits 0 when the running containers took the sized limits and settings.
See it with `mb sizing show --env-file /etc/metrics-book/NAME.env --project-name NAME --json`: the host, the budget, and each limit with its source, rule and bounds. Change it with `mb sizing set NAME VALUE --env-file ... --dry-run`: `MB_STACK_MEMORY` and `MB_STACK_CPUS` (`24g`, `50%`), `MB_STACK_CPU_MODE` (`share` or `cap`), or a pin such as `MB_JOBS_MEMORY`. A value out of bounds refuses with the value that passes.
`MB_JOBS_MEMORY`, `MB_JOBS_CPUS`, `MB_ANFRA_MEMORY`, `MB_ANFRA_CPUS`, `MB_API_MEMORY`, `MB_API_CPUS`, `MB_POSTGRES_MEMORY`, `MB_POSTGRES_CPUS` and `MB_CERBOS_CPUS` in the host env file override it; `mb dev up` sizes its own stack on every start.

A person runs `mb secrets provision --host-env /etc/metrics-book/NAME.env` once for a new deployment; under `env` it also takes `--compose-override /etc/metrics-book/NAME.override.yml`.
It adds each missing Postgres role password to that file, mode 0600, places each missing login, and keeps any already there. Under sops a person replaces a kept login with `mb secrets set`; a kept host-file password is changed in the file and in Postgres together.
Under env it also generates a missing backup age pair: `BACKUP_AGE_IDENTITY` reaches restore alone, and `JOBS_BACKUP_AGE_RECIPIENT` maps to jobs' public recipient. Install age first. It keeps complete pairs and refuses incomplete pairs before writing.
It prints names only and `--dry-run` shows no diff, since a diff would be the passwords; an agent runs it only on a throwaway folder and never reads the file it writes.
For reviewed connection actions, notifications or syncs, a person adds `--enable-delivery` and `--compose-override` under either env or sops. This prepares only the declared feature's isolated role credentials; it does not contact Postgres. After recreating Postgres with that override, the person runs the returned `activation_command`. The separate operator script validates role attributes and enables only those logins. Healthchecks never enable LOGIN, so an operator's NOLOGIN stop persists. An agent never runs activation against a deployment.

Run `mb upgrade VERSION --dry-run --json` on a clean tree with mb at VERSION.
Run it without `--dry-run` to apply, check, then review and commit the upgrade.
`kept` is a top-level JSON key listing edited agent configs left to reconcile.
