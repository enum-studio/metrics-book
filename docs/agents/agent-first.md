# Built for agents first

Moved from the root `AGENTS.md`. Read it before you add or change a command, a file format, a refusal or a preview.

The people who run Metrics Book set it up, change it and use it mostly
through an agent. So every command, file and API is built for an agent
first and a person second. Build what you would want in a project you had
just taken over:
- Files in the project are the interface. A command is a faster way to edit
  them, and `mb check` guards both routes.
- People's role assignments are database state managed through Access or
  `mb access`; policies and service-account declarations stay in git.
- Team curation is database state managed through the screen or `mb curation`.
- Nothing prompts except `mb secrets set` with a terminal attached, which
  prompts without echo. Without a terminal it reads stdin; `--from-clipboard`
  reads and clears the clipboard. Every command exits 0 (done), 1 (refused or
  a check failed) or 2 (used wrongly).
- `--json` on every command, with what changed and every measured number.
- A change that touches several files applies all of it or none, and
  `--dry-run` shows it as a diff.
- A refusal carries a stable `code`, the `field`, the measured value, the
  rule and a `suggestion` that would pass.
- Anything visual has a preview an agent can read, such as a PNG.
- Each feature is documented where agents look: the project's `AGENTS.md`
  managed block, the topic files in `.metrics_book/agents/` it points to, and
  `mb <command> --help`.

A screen for people is welcome, but it adds nothing the CLI lacks.
