# The development stack runs in containers only

Decided by Martin, 22 November 2026.

**`mb dev up` runs the same containers as a deployment. There is no mode that
runs Postgres, the Python layers and the api as plain processes.** The spec
once promised `mb dev up --lite` for cloud agents that cannot run Docker; it is
dropped.

The stack's security rests on containers, so a stack without them would test
something else:

- Lane isolation: inside the jobs container, project steps run as uid 1000
  with every capability set empty, the sync lane runs as its own uid, and only
  a reaper with no capabilities cleans up (`docs/decisions/runner.md`).
- Networks: `stack/compose.yml` puts services on internal networks, so each
  reaches only what it needs. anfra is reachable only from the api, and only
  the services named on the egress networks reach outside.
- Hardening: every service takes the compose file's hardened block, with all
  capabilities dropped and no-new-privileges, and the containers share only
  the stores `docs/decisions/infra_boundaries.md` names.

A plain-process mode would have none of these, so a change that passed there
could still fail, or leak, in the real stack. Cloud agents run the
development container (`.devcontainer/devcontainer.json`, Docker in Docker)
instead.

Stops being right when a cloud agent environment that the project must
support can run neither Docker nor the development container, and the
isolation above can be reproduced there by other means.
