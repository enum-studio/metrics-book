# Deploy Metrics Book

Choose a target below, then follow its guide from machine setup through the first query.
The CLI and images are not published yet.
Release packaging, `mb upgrade`, `mb verify-baseline` and `mb verify` are implemented. The first public release has not shipped; see [Upgrading versions](apps/docs/src/content/docs/guides/upgrading.md) for the release artifacts.
The [changelog](apps/docs/src/content/docs/changelog.md) tracks what is built.

| Target                                                                                | How                                                                                                      | What holds of the security model                                                                         |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [A VM with Docker Compose](apps/docs/src/content/docs/deploy/vm.md) (the default)     | Any Linux VM with Docker Engine 28 or newer: `mb build`, then `docker compose up -d`, with Caddy for TLS | All of it                                                                                                |
| [A VM under Dokploy or Coolify](apps/docs/src/content/docs/deploy/dokploy-coolify.md) | The project as a compose app; the platform's Traefik ends TLS                                            | All of it; secrets through sops or the platform's environment (`env`)                                    |
| [Railway](apps/docs/src/content/docs/deploy/railway.md)                               | Each compose service becomes a Railway service                                                           | Less: Postgres warehouse only; no network separation, read-only root filesystems or dropped capabilities |
| [Kubernetes](apps/docs/src/content/docs/deploy/kubernetes.md)                         | Not built; a Helm chart when someone needs one                                                           | No chart to assess yet                                                                                   |

Start with [the shared preparation](apps/docs/src/content/docs/deploy/index.md).
You need a separate project repository, a domain for HTTPS, a sign-in provider and an operator who supplies secrets without exposing their values to an agent.
The VM targets also need persistent local storage and an off-machine backup destination.
Railway needs service-specific variables and images in a registry it can pull.
The Railway build makes five self-contained images; it has not yet been run on a live Railway account.

The VM path has end-to-end coverage on DuckDB and Postgres.
The Dokploy and Railway guides have not yet been tested on live accounts; that happens before the first release.

The shared guide covers operator-run `mb secrets provision`, read-only deployment verification and image signatures from the first release.
For the public sample demo, follow [the operator runbook](docs/operations/public-demo.md).
