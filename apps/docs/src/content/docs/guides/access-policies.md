---
title: Access policies
description: Manage people's database assignments and test Cerbos policies in git before deployment.
---

Access has two parts: assignments establish the caller's roles, and Cerbos policies decide what those roles may do. People's assignments are database state managed through People or `mb access`. Policies and service-account declarations stay in the project's git repository.

## Assign a person

An admin uses People or `mb access` to match a verified email address, an organisation domain or a provider's group to roles and policy attributes. Each assignment names its provider and exactly one of `email`, `domain` or `idp_group`. Domain rules require the provider to prove membership of that organisation; an email suffix alone is not proof. Use an email assignment for an address at a public mail provider.

For a new deployment, the operator first [stages the first admin locally](/docs/deploy/#bootstrap-first-admin). Once that person has signed in, they can manage other people's access. An admin can inspect assignments with a normal read login:

```sh
mb access assignments list --url https://metrics.example.com --json
```

For an explicitly authorized change, the person obtains a separate write grant:

```sh
mb login --scopes access:write --url https://metrics.example.com --json
mb access assignments create --email analyst@example.com --provider google --role finance_viewer --url https://metrics.example.com --json
```

The grant lasts at most one hour and has no refresh. A read login, service account, API key or MCP token cannot change access. Agents do not run access-changing commands unless a person tells them to. People and the CLI apply changes through the same Cerbos checks and transactional audit. After an uncertain reply, inspect the assignment and audit rather than automatically retrying the write.

For an address without an existing person, creating an assignment stages an invitation that expires after seven days. No email is sent; the admin shares the normal sign-in URL. The address holder must prove ownership through the selected provider before the assignment becomes active. An unassigned person cannot sign in. When several active rules match, the person gets their combined roles and attributes, resolved on every request rather than saved in the token. [Service accounts](/docs/guides/service-accounts/) get their roles from `access/service_accounts.yml` instead.

`access/assignments.yml` is retired. A leftover file is refused with `project.assignments_retired`; remove it and manage people's access through People or `mb access`.

## Decide what roles may do

Policies live in `access/policies/`. The defaults from `mb init` cover these resource kinds:

| Resource | Actions | Policy inputs |
|---|---|---|
| `dataset` | `describe`, `query` | The dataset's own AML tags and template label |
| `report` | `view` | Audience, owner and datasets used by the report |
| `admin` | `manage_credentials`, `revoke_connection`, `read_audit`, `read_access`, `manage_access`, `impersonate` | The person's administrative permission |
| `ops` | `read`, `queue`, `rollback`, `discard` | Operational read permission and person-only job permissions; `rollback` and `discard` are admin only |

In the default dataset policy, `viewer` reads tagged, unrestricted datasets. A role such as `finance_viewer` reads datasets tagged exactly `domain:finance`, including restricted ones. A dataset with missing or malformed tags is refused by these reader rules. `admin` has its own allow rule. CSV reads require `query`; there is no separate `export` action.

Change policies in git with tests, then deploy the reviewed images. People's assignments take effect without redeployment. The required `access_admin_guard` check keeps `manage_access` reserved for `admin`, consistent with the database's last-admin guard. Ops commands and stored-result downloads use their existing authorization checks; see [Operating the stack](/docs/guides/operating/).

## Test both allowed and refused requests

Put Cerbos suites in `access/tests/`, named with the `_test.yaml` suffix. The generated project includes `default_roles_test.yaml` and test principals and resources under `testdata/`.

When changing a policy, add cases for the caller who should gain access and the callers who must still be refused. Include restricted datasets, absent tags, unrelated domains and unknown actions. For reports, test the audience and access to every dataset the report uses.

```sh
mb check --all --json
```

The check compiles policies and runs the suites in the pinned Cerbos container with strict evaluation and no network. A skipped test, a failed expectation or a suite that runs no tests fails the check. Keep Docker available and the pinned image present.

Deploy the tested policies and service-account declarations together. The API asks Cerbos before reaching anfra and records the decision. If it cannot decide or record the request, it refuses it. Catalog and search visibility follows dataset `describe` permission. A dataset the caller may not describe answers exactly like a missing one.

## Restrict rows with an assigned attribute

Suppose a sales rep covers two business units. Give the rep dataset query access, assign those two values to their `business_units` attribute in People, and add this permission to the dataset's AML.

```aml
permission partner_units {
  field: r(partners.business_unit)
  operator: 'matches_user_attribute'
  value: 'business_units'
}
```

Use the project's actual model and dimension names. Add the rule to every dataset exposing that source. Each row must match one assigned value for each applicable rule. A missing assignment refuses the query. To verify the setup, sign in as the rep and query the same metric through the browser or CLI. Change the assignment and check that the next result reflects the new values.
