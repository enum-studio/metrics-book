---
title: How to deploy
description: Choose a deployment target and prepare a project, its secrets and its images from source.
---

Deploy a separate project repository with the core version it pins.
Start with the shared steps below, then follow your target's guide.
The operator runs every step on a production host or in a production account. The agent prepares the project and its pull request, then checks production read-only.
These steps build the images from a reviewed core checkout at the version the project pins.
Each release also publishes signed images and the CLI; see [Upgrading versions](/docs/guides/upgrading/) for the release artifacts.
See [the changelog](/docs/changelog/) for what is built.
For an open sample instance, follow the [public demo runbook](https://github.com/enum-studio/metrics-book/blob/main/docs/operations/public-demo.md).
Its flood, enrollment and origin checks remain go-live gates.

| Target                                              | What it needs and what security it keeps                             |
| --------------------------------------------------- | -------------------------------------------------------------------- |
| [A VM with Docker Compose](/docs/deploy/vm/)        | Docker 28+ and Caddy for TLS. Full security model.                   |
| [Dokploy or Coolify](/docs/deploy/dokploy-coolify/) | Compose behind Traefik. Full model; sops or env secrets.             |
| [Railway](/docs/deploy/railway/)                    | Postgres and env secrets. Five self-contained images are built; network isolation is reduced. |
| [Kubernetes](/docs/deploy/kubernetes/)              | Not built; a Helm chart when needed.                                 |

BigQuery and Snowflake are in [early access, not yet supported](/docs/deploy/warehouses/).

## Prepare a project

### 1. <span id="project-step-1"></span> Install the build tools

On a Linux build machine, install Git, [uv](https://docs.astral.sh/uv/getting-started/installation/), Node 24 and pnpm 11.
Install [Docker Engine and its Compose and Buildx plugins](https://docs.docker.com/engine/install/ubuntu/).
Use Docker Engine 28 or newer.
Size RAM and disk with [the sizing rules](/docs/cost/#how-the-server-is-sized).

```bash
git --version
uv --version
node --version
pnpm --version
docker version
docker compose version
docker buildx version
```

Expect Node `v24`, pnpm `11` and a Docker Server version of at least `28`.
A missing Server section or permission error means the build user cannot reach Docker yet.

### 2. <span id="project-step-2"></span> Check out the core and use its locked CLI

Replace `CORE_REF` with the reviewed commit you are deploying.
Keep this checkout beside your project, outside its repository.

```bash
git clone https://github.com/enum-studio/metrics-book.git metrics_book_core
cd metrics_book_core
git checkout CORE_REF
uv sync --locked
pnpm install --frozen-lockfile
export MB_CORE_CHECKOUT="$PWD"
mb() { uv run --locked --project "$MB_CORE_CHECKOUT" mb "$@"; }
mb --help --json
cd ..
```

The `mb` function uses this checkout's `uv.lock` and preserves your current project directory.
Define it with the same absolute `MB_CORE_CHECKOUT` in each terminal used below.
Expect help containing `init`, `build` and `secrets init`.
An authentication failure cloning the core means your Git account cannot read it.
A package resolution or lockfile failure stops setup; do not substitute an unpublished PyPI package.

### 3. <span id="project-step-3"></span> Create a project and install sample data for the first check

```bash
mb init acme_metrics --code-owner @your-org/data-team --json
cd acme_metrics
mb templates install ecommerce --json
```

Replace `@your-org/data-team` with the GitHub handle or team that reviews the project's sensitive paths.
`mb build` refuses a project whose `.github/CODEOWNERS` still names the default `@your-github-handle`.
Expect `stack.yml`, `compose.yml`, `AGENTS.md`, `access/` and template files listed in the results.
`init.refused` means the destination is not new or empty, or cannot be written.
A project without a Git identity is created without a first commit; configure your identity before the build.
For Railway, set `warehouse.type: postgres` now; VM targets can keep `duckdb`.
Keep `warehouse.settings: {}` for the stack's own Postgres server.

### 4. <span id="project-step-4"></span> Choose the provider before building

Keep `secrets.provider: sops` in `stack.yml` for encrypted files, or change it to `env` for platform injection.
`secrets.yml` declares project names and their `used_by` containers, never values.

```bash
mb secrets list --json
```

Expect the core names alongside project names, with their containers.
A refusal naming `secrets.yml` means its manifest needs fixing before values can be set.
The `infisical` provider also exists, with a separate identity per container; these guides cover sops and env. The VM guide also describes the reviewed Infisical internal-service launch.

### 5. <span id="project-step-5"></span> Operator: Have a person supply the secrets

The operator runs `mb secrets provision` once before the first start, with both output paths outside the project.
For sops, install sops 3.13.3 and age 1.3.2, run `mb secrets init --json`, then provision without `--compose-override`.
For env, use:

```bash
mb secrets provision --host-env /etc/metrics-book/acme.env --compose-override /etc/metrics-book/acme.override.yml --json
```

The mode-0600 host file holds every Postgres role password.
Under env it also holds service-qualified logins and generated secrets.
The override holds names only and maps each service to its own variables.
Neither file goes in git. `mb check` refuses a compose override beside `compose.yml`.
Under sops, provisioning writes logins and generated secrets into each container's encrypted file instead.
The JSON reports generated and kept names, provider names set or kept, skipped logins and file modes, never values.
Read those findings before proceeding; a re-run preserves existing passwords and logins.
It does not rotate passwords in an existing database.

The operator supplies remaining project and sign-in secrets through the selected provider.
Under env, platform variables reach containers only through explicit service mappings.
Use `mb secrets list --json` for the names and containers; do not attach one shared secret file to every service.
Railway uses [its provisioning host name](/docs/deploy/railway/#step-5) instead.
The infisical provider needs separate manual provisioning; this command refuses it.

### 6. <span id="project-step-6"></span> Operator: Configure the production sign-in client

Create a production Google, Microsoft or OIDC client for your HTTPS origin, or declare `password` to let invited people sign in with an email address and a password, which needs no client.
With `password`, nobody signs up and no email is sent: an admin issues each person a one-time link with `mb access password-link`; `mb help sign_in` has the steps.
Register its callback at `/api/auth/callback/google`, `/api/auth/callback/microsoft` or `/api/auth/callback/<OIDC_PROVIDER_ID>` respectively.
Microsoft also needs `MICROSOFT_TENANT_ID`; OIDC needs `OIDC_ISSUER` and `OIDC_PROVIDER_ID` in the api environment.
Declare the options the sign-in page shows in `stack.yml`, in order, such as `sign_in: {providers: [microsoft, oidc], oidc_label: Acme SSO}`.
The api shows exactly that list and refuses to start when a declared option lacks its client or a client is set for an option not declared; `mb help sign_in` has the rules.
Have the operator supply the client's ID and secret through the selected provider, using the names from `secrets.yml`.
Under sops, run `mb secrets check --json`; expect exit 0. A missing required value exits 1 and names what needs attention.
Sign-in stays closed until the operator stages the first admin claim after stack startup.

### 7. <span id="project-step-7"></span> Commit the definitions and build the images

Review the project policies and service-account declarations before building.
People's role assignments are database state, so the first admin is staged after the stack starts.

```bash
git add .
git commit -m "Configure the first deployment"
# For Railway, use the target-specific build in its guide instead.
mb build --core ../metrics_book_core --json
```

Commit encrypted sops files and rules, never private keys or clear values.
Expect four image names under `images`, tagged with the project's full commit SHA.
`mb build` builds the core images locally because `--core` names the checkout.
It refuses with `build.uncommitted_files` when a file that goes into an image is not as the commit has it: commit it, or remove it.
It does not write Compose configuration or export variables into your shell.
A `dev.refused` result means the images are not ready; fix its named cause before deploying.
Continue with the guide for your target.

## <span id="bootstrap-first-admin"></span> Operator: Stage the first admin after startup

Finish your target's startup steps first so the api has applied the database migrations.
Then run this locally from the deployment's project directory in the operator's trusted launch environment:

```bash
mb access bootstrap --email admin@example.com --provider google --json
```

Replace the address with the first admin's address and `google` with the configured provider ID: `google`, `microsoft`, your `OIDC_PROVIDER_ID` or `password`.
With `password`, the answer also holds `set_password_link` (when `PUBLIC_BASE_URL` is set) or only `set_password_path`, the path to append to the deployment's address: a one-time link, valid 24 hours, that the operator gives the first admin to set their password. A lost link is replaced by running the same command again while the claim is pending; the earlier link stops working.
The launcher supplies `MIGRATOR_DATABASE_URL` for that deployment's app database through the environment, using an address reachable from the local command.
Bootstrap takes no `--url` or password flag. The operator runs it; an agent does not receive that credential or run production bootstrap.

Expect a pending admin claim, not a session. The claim expires after seven days.
The named person must sign in through the same provider and prove ownership of the address to activate it.
That first accepted admin initializes access; subsequent assignments are managed through Access or `mb access`.
If access is already initialized, bootstrap refuses. Local `mb access recover-admin` is the operator's recovery path, not a way to reset access state.

## Changes after the first deployment

Merge a reviewed change in the project, build its new images from that commit, and deploy all tags together (four on Compose, five on Railway).
If using sops, rebuild after changing encrypted secrets because the images carry those files.
Keep the previous tags and backups for recovery.
Use `mb upgrade` to change the core pin and managed files in a reviewed pull request.
Moving a stack from before 0.1, run `docker compose up -d --force-recreate --renew-anon-volumes cerbos` once before `docker compose up -d`: compose otherwise carries the old Cerbos's `/policies` mount over, stops with `invalid reference format` and leaves the old policies serving. `mb dev up` does this by itself.
A person declares and creates [agent_readonly](/docs/guides/service-accounts/#read-only-deployment-checks).
The agent receives only that key as `MB_API_KEY`, bound to `MB_URL`, never an operator or deployment credential.
Before merging, capture the preceding deployment and save the pull request body:

```bash
mb verify-baseline --out .metrics_book/state/baseline.json --json
gh pr view N --json body -q .body > .metrics_book/state/pr.md
mb verify --sha MERGED_SHA --baseline .metrics_book/state/baseline.json --pr-body .metrics_book/state/pr.md --json
```

Run the final command after deployment.
For the first deployment, use `mb verify --sha MERGED_SHA --first-deploy --json` instead; it refuses previous deployment evidence.
The baseline holds business numbers in mode 0600; keep it private and outside git.
Verification uses GET requests only. The reviewer checks the reported SHA and PR-body digest against the merge and saved body.
Run in the project's checkout with both commits fetched, it also lists what the files in `apps/` change: which roles gain or lose a permission, what a permission covers and unmasks, and each other key of an app's file, such as `origin` or `attributes`, before and after.
For a pull request, before the merge, `mb verify --permissions-from BASE_SHA --sha HEAD_SHA --json` gives the same list with no deployment or credential.
The list evaluates no policy, so a change to a policy alone shows as a changed file, and it passes or fails nothing.
Railway adds `--without-host-inventory`, which reports container health and crash dump settings as no evidence.
Use the shipped `mb ops doctor`, `mb ops check` and `mb ops audit` commands to inspect the deployment.
The [operating guide](/docs/guides/operating/) covers operational evidence and monitoring.

## Verify a released core image

Every release from 0.1.0 signs its api and jobs images.
Replace VERSION with that release and repeat for the jobs image.
`mb build` does not verify signatures for you.

```bash
cosign verify --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-identity-regexp '^https://github.com/enum-studio/metrics-book/.github/workflows/release.yml@refs/tags/v' ghcr.io/enum-studio/metrics-book-api:VERSION
```
