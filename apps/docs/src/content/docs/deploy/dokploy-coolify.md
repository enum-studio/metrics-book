---
title: Dokploy or Coolify
description: Deploy the project as a Compose application behind the platform's Traefik proxy.
---

Run the project as a Compose app on your VM, with the platform's Traefik ending TLS.
Keep Compose's internal networks and container hardening to retain the full security model.
The platform-specific instructions below follow Dokploy's public docs; an account-level deployment test remains open.
Coolify uses the shared Compose steps; Dokploy's Environment, File Mounts and Domains behavior is not claimed for Coolify.
The operator runs every step on a production host or in a production account. The agent prepares the project and its pull request, then checks production read-only.

## 1. <span id="step-1"></span> Operator: Install the platform on a fresh Linux VM

Follow [Dokploy's installation guide](https://docs.dokploy.com/docs/core/installation) or [Coolify's installation guide](https://coolify.io/docs/get-started/installation).
Require Docker Engine 28 or newer on its deployment server.
Point your domain to that server and allow 80/443 for Traefik.
Expect a reachable platform dashboard and a working Docker Server.

## 2. <span id="step-2"></span> Operator: Prepare and build the project

Complete [the shared preparation](/docs/deploy/#prepare-a-project), including your sign-in provider.
Today use `mb build --core ../metrics_book_core --json` on the deployment server to build local images, or transfer the four images through your own registry.
The build host must match the deployment architecture.
For a registry transfer, use Docker's `tag` and `push` commands with each name from `images`, then set the platform's image variables to those registry tags.
Expect all four tags to be available on the deployment server; `pull access denied` means the tag or registry access is wrong.
Published core images are not available yet, so omitting `--core` is not today's build path.

## 3. <span id="step-3"></span> Operator: Create a Compose application from the project repository

In Dokploy choose Docker Compose, not its Swarm Stack mode.
In Coolify select the repository and Docker Compose build strategy.
Set the base directory to the project root and the Compose location to `compose.yml`.
Keep `.metrics_book/stack/` in the deployed checkout for Postgres initialization and Cerbos configuration.
[Dokploy's Compose guide](https://docs.dokploy.com/docs/core/docker-compose) and [Coolify's Compose guide](https://coolify.io/docs/knowledge-base/docker/compose) describe these controls.
Expect all six services: api, postgres, anfra, cerbos, serve_init and jobs.
A missing bind source means the checkout or base directory is wrong.

## 4. <span id="step-4"></span> Operator: Wire the provider to each service

For sops, follow [the VM key-mount step](/docs/deploy/vm/#step-3), including UID ownership and one key per container.
Configure Coolify's additional Compose files to include the external overrides after `compose.yml`, with the operator-owned one last.
Keep each key and the override outside the checkout; verify effective mounts before deployment.

For env, use the files written by [operator-run provisioning](/docs/deploy/#project-step-5).
[Dokploy's Environment tab](https://docs.dokploy.com/docs/core/docker-compose#environment) writes a `.env` beside the compose file.
It does not inject those values into services; only explicit `${VAR}` references do so, as the generated override does.
The operator transfers the host file's names and values privately into that tab.
Keep the generated names-only override in a File Mount at `../files/mb.override.yml`, never in the repository folder.
Provisioning rewrites it on every run; put operator-added mappings in a second File Mount at `../files/mb.local.override.yml`.
Keep that file names-only, using `services: {}` if no extra mappings are needed.
Compose merges it last, and provisioning leaves it alone.
AutoDeploy clones again and clears that folder; `../files/` persists.
Dokploy and Coolify deployment through this guide supports sops and env only.
Infisical projects use the VM guide for the whole deployment instead of this platform path.
Its `mb secrets start --container <service>` sequence uses stack.yml's Compose project name for the stores, networks and immutable runtime volumes.
Platform redeployment does not preserve those host launches.
Size the stack from the deployment server, into a third file of `../files/`. On the server, from the application's checkout folder, as a user that can run Docker:

```bash
mb sizing apply --to ../files/mb.sizing.env --env-file .env --project-name <app> --json
```

It reads the server's memory and CPUs from `docker info`, every container outside `<app>`, the platform's own included, and the warehouse from the checkout's `stack.yml`. It keeps a reserve for the OS and Docker, and gives jobs, anfra and Postgres what the other services leave, never less than they need on an 8 GiB server; on a `postgres` warehouse Postgres gets the build's share.
The file holds no secret, and the command refuses to write over a file it did not write.
Run it again after each upgrade and after resizing the server, then redeploy.
Settings in the Environment tab change it: `MB_STACK_MEMORY` and `MB_STACK_CPUS` for the whole stack (`24g`, `50%`), `MB_STACK_CPU_MODE`, and the pins `MB_JOBS_MEMORY`, `MB_JOBS_CPUS`, `MB_ANFRA_MEMORY`, `MB_ANFRA_CPUS`, `MB_API_MEMORY`, `MB_API_CPUS`, `MB_POSTGRES_MEMORY`, `MB_POSTGRES_CPUS` and `MB_CERBOS_CPUS`. `mb sizing show --env-file .env --json` checks them before you redeploy. The API defaults to a quarter of the budget's cores, from 1 to 4, and to a sixteenth of the memory budget, up to 2 GiB; with more memory it runs more warehouse queries at once. Postgres and Cerbos get a quarter of the budget's cores, up to 4 and 2.

Dokploy's custom command fully replaces its default and must begin with `docker`.
Naming the sized file as an env file stops Compose from reading the tab's `.env` on its own, so name both:

```bash
docker compose -p <app> --env-file .env --env-file ../files/mb.sizing.env -f compose.yml -f ../files/mb.override.yml -f ../files/mb.local.override.yml up -d
```

Use that same project name for the host collector and all manual Compose commands.
Add remaining sign-in and project mappings in the operator-owned file, only to their declared services.
Do not use one `env_file` for all services.
For Coolify, map platform values explicitly per service and confirm its additional-file settings.

## 5. <span id="step-5"></span> Operator: Set deployment variables and the domain

Copy the four image names from the build to `MB_API_IMAGE`, `MB_JOBS_IMAGE`, `MB_ANFRA_IMAGE` and `MB_CERBOS_IMAGE` in the platform.
Set `PUBLIC_BASE_URL` to your HTTPS origin.
Use the Postgres passwords and service logins that `mb secrets provision` reports, as in [the VM password step](/docs/deploy/vm/#step-4).
In Dokploy set `BACKUP_PATH=../files/backups`; create that directory on the host as uid 1001, mode 0700 before deploying.
Jobs writes as uid 1001 and `create_host_path: false` prevents Compose from creating it.
Set sign-in provider settings on api as described in shared preparation.
`APP_ORIGINS` and `CONNECTION_ORIGINS` give this deployment its own origins for the apps and connections of the project, such as staging ones. Unset, the files' origins are used. Set each on both `api` and `jobs` with the same value. Once set, `CONNECTION_ORIGINS` names every connection, and a staging deployment holds its own secrets, since a signed token keeps its audience.
In [Dokploy's Domains tab](https://docs.dokploy.com/docs/core/docker-compose/domains), choose api, port 3000.
Dokploy adds Traefik labels and attaches api to `dokploy-network`; inspect Preview Compose before deploying.
Keep app, query, data and warehouse internal; do not attach other services to that proxy network.
Set `TRUSTED_PROXIES` to Traefik's actual peer address on that network, never every address.
For Coolify, attach Traefik to api's edge network and verify the actual peer before setting proxy trust.
To scrape Dokploy's Traefik, also attach it to the `monitoring` network and use `dokploy-traefik` in `TRAEFIK_METRICS_URL`.
Expect only api to have a public domain; a 502 means the proxy cannot reach api or api failed startup.

## 6. <span id="step-6"></span> Operator: Deploy and check the data

Upgrading a deployment made before 0.1, remove the old Cerbos on the server once, right before this deploy, with the application's actual Compose project name: `docker rm --force --volumes $(docker ps -aq --filter label=com.docker.compose.project=<app> --filter label=com.docker.compose.service=cerbos)`.
Otherwise compose carries the old Cerbos's `/policies` mount over, stops with `invalid reference format` and leaves the old policies serving.
Until the deploy starts the new Cerbos, the api gets no decisions and refuses every data request.
Deploy the reviewed commit in the platform.
Expect Postgres, Cerbos, api and anfra healthy, jobs running, and serve_init exited 0.
In the jobs service terminal run `with_secrets.sh jobs -- mbr run chain --trigger deploy` so the new process receives its secrets.
Expect exit 0; exit 1 is a failed chain and exit 75 means retry after the build lock is released.
Follow [the VM TLS and health step](/docs/deploy/vm/#step-7) and [the governed-query step](/docs/deploy/vm/#step-8) against your domain.
Expect valid TLS, HTTP 200 from `/health`, successful device login and a sample metric query with rows.
Preserve these results for the operator's deployment check; a green platform deployment alone does not prove the data path.
Follow [host monitoring](/docs/deploy/vm/#monitoring-on-the-host) in order: root-owned wheel install, host-metrics install, create stopped store containers and prepare each full container id.
Start `restarts_only` through the reviewed host environment for env and sops.
Infisical projects follow the separate VM deployment path, including its store preparation and per-service host launches.
Use the application's actual Compose project name and `MB_TEXTFILES_PATH=/var/lib/metrics-book/textfiles/<app>` in Dokploy.
AutoDeploy recreates checkout textfiles; a stale textfile is reported by `prove_host_unit.py` and the doctor's `containers` check.
The external production textfile mount avoids relying on that recreated folder.
Only the env and sops custom deploy command selects `--profile restarts_only` before `up` for all monitors.
Arrange [off-machine encrypted backups](https://github.com/enum-studio/metrics-book/blob/main/docs/operations/backup-offsite.md).
Follow [read-only verification](/docs/deploy/#changes-after-the-first-deployment): baseline before merge, verify after deploy, `--first-deploy` the first time.
A person creates `agent_readonly`; the agent holds only its key.

## Early access cloud warehouse overlay

Both cloud warehouses remain in early access, not yet supported. A relay separates anfra from the gateway
on two internal networks, with no shared network between anfra and the gateway.
No special kernel ABI is required. The relay stays under a 64 MiB cap; measured
peaks and platform requirements are in [VM requirements](/docs/deploy/vm/#early-access-cloud-warehouses).

Dokploy's [compose builder](https://github.com/Dokploy/dokploy/blob/canary/packages/server/src/utils/builders/compose.ts)
supplies -f by default, which overrides COMPOSE_FILE. This was read in its source,
not tested as a Dokploy deployment. Add `compose.warehouse_gateway.yml` right after
`compose.yml` in the custom command from step 4:

```bash
docker compose -p <app> --env-file .env --env-file ../files/mb.sizing.env -f compose.yml -f compose.warehouse_gateway.yml -f ../files/mb.override.yml -f ../files/mb.local.override.yml up -d --remove-orphans
```

For Coolify, ensure its resolved command also includes both files. A deployment
with only the base file fails closed for cloud queries because anfra has no route
out. DuckDB and Postgres continue using the base file alone.
