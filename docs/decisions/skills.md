# Skills reach a project only through mb skills sync

Decided by Martin, 22 November 2026.

**Our own skills and the pinned third-party skills reach a project only
through `mb skills sync`, at the versions the project's core version names.**
The spec once also promised a Claude Code plugin marketplace published from
this repository; it is dropped.

A marketplace serves whatever this repository holds today. A project pins a
core version, and its skills must describe that core: the commands, the
project format and the standards it checks against. A project on an older
core that installed skills from the marketplace would get instructions for
commands and files its core does not have, and nothing would refuse them.
`mb skills sync` installs the skills bundled with the installed core
(`apps/cli/src/metrics_book/assets/skills/`) and the third-party skills at the
SHAs in `skills.lock.yml`, so the skills and the core always match.

Stops being right when a marketplace can serve the skills of a chosen core
version, and an agent's client installs that version rather than the latest.
