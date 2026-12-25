# Deploy Metrics Book

Choose a target below, then follow its guide from machine setup through the first query.
The guides build the images from a reviewed core checkout. Each release also publishes signed images and the CLI; see [Upgrading versions](apps/docs/src/content/docs/guides/upgrading.md) for the release artifacts.
The [changelog](apps/docs/src/content/docs/changelog.md) tracks what is built.

| Target                                                                                | How                                                                                                      | What holds of the security model                                                                         |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [A VM with Docker Compose](apps/docs/src/content/docs/deploy/vm.md) (the default)     | Any Linux VM with Docker Engine 28 or newer: `mb build`, then `docker compose up -d`, with Caddy for TLS | All of it                                                                                                |
| [A VM under Dokploy or Coolify](apps/docs/src/content/docs/deploy/dokploy-coolify.md) | The project as a compose app; the platform's Traefik ends TLS                                            | All of it; secrets through sops or the platform's environment (`env`)                                    |
| [Kubernetes](apps/docs/src/content/docs/deploy/kubernetes.md)                         | Not built; a Helm chart when someone needs one                                                           | No chart to assess yet                                                                                   |

Start with [the shared preparation](apps/docs/src/content/docs/deploy/index.md).
You need a separate project repository, a domain for HTTPS, a sign-in provider and an operator who supplies secrets without exposing their values to an agent.
The VM targets also need persistent local storage and an off-machine backup destination.

The VM path has end-to-end coverage on DuckDB.
The Dokploy guide has not yet been tested on a live account.

The shared guide covers operator-run `mb secrets provision`, read-only deployment verification and verifying a release's image signatures.
For the public sample demo, follow [the operator runbook](docs/operations/public-demo.md).
