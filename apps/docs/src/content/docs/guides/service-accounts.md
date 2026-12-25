---
title: Service accounts
description: Declare an unattended caller in git, then create and revoke its key pair or API key.
---

A service account gives a script its own identity and roles. Declare it in `access/service_accounts.yml`, review the declaration, and deploy it before creating a credential. Credential commands never create the declaration.

```yaml
- name: reporting
  owner: data@example.com
  roles: [viewer]
  attributes: {}
  credential_kinds: [key_pair]
  max_key_age_days: 90
```

Use roles that your [access policies](/docs/guides/access-policies/) grant the needed datasets. An attribute is a list of text or one number, such as `attributes: {markets: [DK], refund_limit: 1000}`. A number is always a ceiling, the most the account may. `source_cidrs` can restrict the caller's source networks. The API resolves roles and attributes on every request. Removing the declaration stops its credentials on the first request after deployment.

## Prefer a key pair

A person with credential-management permission signs in to the selected deployment:

```sh
mb auth login --url https://metrics.example.com --json
mb sa keygen reporting --url https://metrics.example.com --json
```

The CLI writes an Ed25519 private JWK on the caller's machine and uploads only the public JWK. Its result contains the private file's path and the public `kid`, never private key material. `--private-key-file` selects a new external private path; an existing file is never overwritten.

For unattended CLI calls, have the caller's credential setup provide these environment variables:

| Name                  | Meaning                                                      |
| --------------------- | ------------------------------------------------------------ |
| `MB_URL`              | The deployment origin, such as `https://metrics.example.com` |
| `MB_CLIENT_ID`        | The declared account's client ID, here `sa:reporting`        |
| `MB_PRIVATE_KEY_FILE` | Absolute path to its private JWK on the caller's machine     |

The CLI signs a `private_key_jwt` assertion and exchanges it through OAuth `client_credentials` for a 10-minute API token. It handles this exchange for remote commands. External MCP callers need a token bound to the connector resource instead.

Two public keys may be live at once. Create the replacement, switch the caller, then revoke the old key using its public identifier:

```sh
mb sa revoke reporting --kid OLD_KID --url https://metrics.example.com --json
```

Revocation takes effect on the next resource request, including tokens already issued from that key. The command leaves the local private file in place.

## API keys for callers that cannot sign

Add `api_key` to `credential_kinds` in the declaration and deploy the reviewed change first. Then a person creates the key:

```sh
mb sa api-key create reporting --output /absolute/private/directory/reporting-token --expires-in-days 30 --url https://metrics.example.com --json
```

The output path must be a new private file outside git repositories and projects, in a caller-owned directory with mode 0700. The CLI saves the one-time value there and prints only metadata. The server keeps a SHA-256 digest. Expiry is at most 90 days and may be shorter under the declaration's maximum age.

Have the caller's credential setup inject the value as `MB_API_KEY`, bound to the deployment by `MB_URL`. An agent works with secret names and metadata; it never reads or prints that file's contents. API keys take precedence over key-pair settings in the CLI, so configure one credential kind per caller.

Use the returned key ID to revoke it:

```sh
mb sa api-key revoke reporting --id KEY_ID --url https://metrics.example.com --json
```

`mb connections list --url https://metrics.example.com --json` lists live credential metadata for an administrator. If creation returns `auth.write_uncertain`, inspect and revoke any leftover credential before trying creation again. Do not retry it automatically.

The credential commands support `--dry-run --json`. A remote dry run previews metadata without contacting the server, so it does not prove that the server will authorize the real change.

## Read-only deployment checks

Declare this account by reviewed pull request in `access/service_accounts.yml`; it is not an mb init default.
This declaration is also in `mb help verify`:

```yaml
- name: agent_readonly
  owner: data@example.com
  roles: [ops_reader, viewer]
  attributes: {}
  credential_kinds: [api_key]
  max_key_age_days: 90
```

A person creates its key with `mb sa api-key create agent_readonly --output /absolute/private/directory/agent-token --json`.
They supply only that key to the agent as `MB_API_KEY`, with its deployment in `MB_URL`.
The agent never holds a production write credential.
Checks refuse writing role names, including admin; a person must also review custom viewer grants for writes.
The default viewer excludes restricted datasets. Domain viewer roles can widen that scope.
Use [the baseline and verification workflow](/docs/deploy/#changes-after-the-first-deployment) before and after a merge.
