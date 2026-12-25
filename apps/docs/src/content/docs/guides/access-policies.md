---
title: Access policies
description: Manage people's database assignments and test Cerbos policies in git before deployment.
---

Access has two parts: assignments establish the caller's roles, and Cerbos policies decide what those roles may do. People's assignments are database state managed through Access or `mb access`. Policies and service-account declarations stay in the project's git repository.

## Assign a person

An admin uses Access or `mb access` to match a verified email address, an organisation domain or a provider's group to roles and policy attributes. Each assignment names its provider and exactly one of `email`, `domain` or `idp_group`. Domain rules require the provider to prove membership of that organisation; an email suffix alone is not proof. Use an email assignment for an address at a public mail provider.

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

For an address without an existing person, creating an assignment stages an invitation that expires after seven days. No email is sent; the admin shares the normal sign-in URL. The address holder must prove ownership through the selected provider before the assignment becomes active. An unassigned person cannot sign in. When several active rules match, the person gets their combined roles and attributes, resolved on every request rather than saved in the token. An attribute is a list of text, such as `markets: ["DK"]`, or one number, such as `refund_limit: 1000`. A number is always a ceiling, the most this person may, and a minimum belongs in the policy. Lists are joined, and of several numbers the largest counts. An attribute that is a list in one rule and a number in another has no value, and a policy that needs a number refuses somebody who has none. Do not guard one with `has()`: whoever has no value would then have no limit. Give the field a policy compares with such a number `min: 0`, or any negative amount passes. Access and `mb access people explain` show the number that holds and the rule that gives it. In Access, write a list as `markets: DK, SE` and a number as `refund_limit = 1000`. [Service accounts](/docs/guides/service-accounts/) get their roles from `access/service_accounts.yml` instead.

`access/assignments.yml` is retired. A leftover file is refused with `project.assignments_retired`; remove it and manage people's access through Access or `mb access`.

To see whether a domain or group rule would let an address in before you add it, open **Sign-in rules** in Access and select **Test an address**. It shows each rule that could match, its roles and what the sign-in must prove.

## Impersonate a person

Select **Impersonate** beside a person in Access to open the app as they see it. Use it to check what a role, a team or a row rule gives someone. A bar at the top of every screen names the person, says how many minutes are left and has **Exit**, which returns you to your own account.

Impersonation reads only, works only in the browser and ends after 15 minutes at the latest. The [audit log](/docs/features/audit-log/) names both people for everything read meanwhile. You can open their pages, every block read as they would read it, and their goals. A page's present mode, its PDF, PowerPoint or picture downloads wait until you exit: a download could outlive the view. It needs the `impersonate` action, which the shipped policy gives to admins.

The button is greyed out, with the reason on hover, focus or tap, for:

- yourself;
- an admin: anyone whose roles allow any action on the `admin` resource;
- a suspended person;
- someone who was invited and has not signed in yet, since they have no account.

## Decide what roles may do

Policies live in `access/policies/`. The defaults from `mb init` cover these resource kinds:

| Resource | Actions | Policy inputs |
|---|---|---|
| `dataset` | `describe`, `query` | The dataset's own AML tags and template label |
| `report` | `view` | Audience, owner and datasets used by the report |
| `admin` | `manage_credentials`, `revoke_connection`, `read_audit`, `read_access`, `manage_access`, `impersonate` | The person's administrative permission |
| `ops` | `read`, `queue`, `rollback`, `discard` | Operational read permission and person-only job permissions; `rollback` and `discard` are admin only |
| `secret` | `open`, `list`, `hint` | The secret's `area`, `origin` and `containers`, never its name. People only |
| `assistant` | `look`, `ask` | What a person's assistant is about to read or change. See [Limit what assistants may do](#limit-what-assistants-may-do) |

In the default dataset policy, `viewer` reads tagged, unrestricted datasets. A role such as `finance_viewer` reads datasets tagged exactly `domain:finance`, including restricted ones. A dataset with missing or malformed tags is refused by these reader rules. `admin` has its own allow rule. CSV reads require `query`; there is no separate `export` action.

Change policies in git with tests, then deploy the reviewed images. People's assignments take effect without redeployment. The required `access_admin_guard` check keeps `manage_access` reserved for `admin`, consistent with the database's last-admin guard. Ops commands and stored-result downloads use their existing authorization checks; see [Operating the stack](/docs/guides/operating/).

## Let someone other than an admin see secrets

The API can say which of the stack's secrets are set, missing or due for rotation. It never gives a value. `open` gives the counts, `list` the names with what uses each, and `hint` the last four characters of a secret marked `hint: last4`. Each level needs the one before it. Only admins have them by default.

To widen a level, edit its role in `access/policies/secret_readers.yaml`. This lets a marketing lead open the section and list the pipelines' secrets, and nothing else:

```yaml
    - name: secret_section_reader
      parentRoles: [admin, marketing_lead]
    - name: secret_name_reader
      parentRoles: [marketing_lead]
      condition:
        match:
          all:
            of:
              - expr: has(R.attr.area) && type(R.attr.area) == string
              - expr: R.attr.area == "pipelines"
```

Admins keep their access, because `secret.yaml` names them beside each role. Check that an attribute is there and has the right type before you compare it: a condition that fails with an error refuses the action to admins too. The areas of a project's own secrets are `pipelines`, `syncs`, `connections`, `dbt`, `notifications` and `warehouse`.

Someone who may list a secret also reads its description and the names of the pipelines, syncs or connections that use it. Service accounts, API keys, connectors, apps and an ordinary CLI login get nothing here, whatever the policy says. A person can grant `mb` one hour to [read the names they may list](/docs/guides/workspace-settings/#read-the-same-list-with-mb), and never the last four characters. Each read is in the audit log.

To close Secrets to everyone, admins included, keep `secret.yaml` and change each effect in it to `EFFECT_DENY`. Change what `access/tests/secret_test.yaml` expects for an admin to `EFFECT_DENY` too. Deleting the files closes it too, and `mb upgrade` leaves it closed, but `mb access policies sync` writes every missing file back.

## Limit what assistants may do

A person who connects Claude or another assistant gives it their own access. `access/policies/assistant.yaml` is a ceiling on top: an assistant gets what its person may have and this file allows, never more. As shipped it allows everything the person may, so nothing changes until you narrow it.

These count as an assistant: a connector, `mb`, any other OAuth client, and a frontend declared in `access/apps.yml` unless it says [`used_directly: true`](/docs/guides/build-your-own-frontend/#sign-each-person-in-as-a-declared-app). A person in their own browser does not, and neither does a service account, which has roles of its own.

The action is `look` for what reads and `ask` for what changes something. Leave the shipped `EFFECT_ALLOW` rule where it is and add `EFFECT_DENY` rules under it. This keeps the columns tagged `margin` from everybody's assistant, and keeps the assistants of the `support` role from asking for a change:

```yaml
    - actions: [look]
      effect: EFFECT_DENY
      roles: ["*"]
      condition:
        match:
          expr: R.attr.kind == "policy_tag" && R.attr.name == "margin"
    - actions: [ask]
      effect: EFFECT_DENY
      roles: ["*"]
      condition:
        match:
          expr: '"support" in P.roles'
```

Write every rule that denies with `roles: ["*"]` and name the role in its condition, because Cerbos decides each role of a person by itself and takes the first that allows, so a deny for a named role does nothing for somebody who holds a second one. `mb check` refuses any other form, with the rule to write (`assistants.deny_by_role`).

Denying `ask` does not make an assistant read only. Questions, personal alerts, metric follows, saved views and pins never ask it, so such a rule leaves them.

A rule can read these, and each is always there, empty where it does not apply:

| Attribute | Holds |
|---|---|
| `kind` | `dataset`, `page`, `report`, `policy_tag`, `metric`, `action`, `app`, `app_permission`, `app_service`, `record_type`, `team_alert`, `sync`, `secret`, `ops` or `admin` |
| `name` | Its name as your project writes it, such as `ecommerce_sales` or `sales/overview` |
| `action` | The name of the action the question is for, such as `remove_order`. Empty where there is none |
| `app` | The app it belongs to |
| `does` | What an action does, such as `read` or `update`. An action on a record leaves it empty until a press |
| `tags` | A dataset's tags without its labels, and a policy tag's own name |
| `level` | What the file of the action or of the app's read gives an assistant: `look` or `ask`. Empty where it says nothing, and for everything else |
| `client` | An app from `access/apps.yml`, by name. Empty for every other client, `mb` included |

A rule on one action is written `R.attr.action == "remove_order"`. It holds on every question of that action: who may run it, the app permission it takes, the record it writes and its own policy. `kind` and `name` stay those of the thing asked about, so a rule on the record type or the permission holds also where an action asks. An action on an app's operation is asked about as the `app_permission` it takes, so `mb check` refuses a deny on the kind `action` alone, which would let it through (`assistants.never_asked`). A press this file refuses says that assistants may not do this here.

The person's roles and assigned values are there too, as `P.roles` and `P.attr`. A withheld dataset, page or report answers as one that does not exist. A withheld column is masked, and the answer says so, also in the CSV the assistant makes. Their own page still shows it.

To withhold a metric, tag the columns it is worked out from. A rule on a metric's name would stop nobody who can work it out from other metrics, so `mb check` refuses it and names the columns. It also refuses:

- a project without the file, since every assistant would then be refused. `mb upgrade` adds it.
- a rule about a client that `access/apps.yml` does not declare, since any other client chooses its own name.

It warns about a second `EFFECT_ALLOW`, which narrows nothing. Prove your own rule in `access/tests/assistant_test.yaml`.

An alert an assistant makes is checked when it is made. Its messages go to the person later, with the person's own rights. Whether an alert fires tells its value, so an assistant makes and edits no alert on a metric whose value this file takes from it (`metric_not_found`), and its inbox, lists and counts leave such alerts out whole, with the follow-ups they opened. It takes nothing else away: what the person may not see either, their assistant reads as they do, and marking all read leaves what it was not told unread.

`used_directly` changes nothing you can see on a development stack on loopback until a rule denies something, so a working app there proves nothing about it.

## Write a rule for one action

An action's `roles` say who sees its button. A rule such as "paid orders in your own markets, up to 1,000 EUR" is a policy of the action's own, in `access/policies/actions/`. `mb access policies new refund` writes the policy and its test, for you to change. The action names it with `policy: refund`, and `decide_on` lists the fields and columns it reads.

Where no role says who may, such as "only the owner of the row", the action says `roles: everyone`. Every signed-in person may then ask, never a service account, and the policy alone decides.

For a limit over time, such as 5,000 EUR a day for each person, the action declares `totals` and the policy compares `R.attr.totals.refunded`. It counts every door together, and each currency on its own: 1,000 a day is 1,000 in each.

`mb actions can` then answers for one person and one set of values, with no stack running:

```bash
mb actions can refund --role support --attr markets=DK --field amount=800 --row status=open --row country=DK
```

It asks Cerbos what the api asks and names the policy. Where you left out a value the policy reads, it names that value and gives no answer. `--field note=` says there is none. It does not check whether the person may see the row. `mb help actions` has every key and option.

To see your own limit, ask the running stack:

```bash
mb actions show refund --entity-key 1001
```

It prints a line such as "Amount at most 1,000 EUR; 800 of 5,000 EUR left in 1 day.". What is left is as of now, and nothing is held for you. The limit comes from the policy itself, for you and for that row, so nothing is written twice. A rule that cannot be said exactly is only said to be there. Each number a policy decides on has a `unit` in the action: a currency, a word such as `count`, or the column of the row that says it.

## Test both allowed and refused requests

Put Cerbos suites in `access/tests/`, named with the `_test.yaml` suffix. The generated project includes `default_roles_test.yaml` and test principals and resources under `testdata/`.

When changing a policy, add cases for the caller who should gain access and the callers who must still be refused. Include restricted datasets, absent tags, unrelated domains and unknown actions. For reports, test the audience and access to every dataset the report uses.

```sh
mb check --all --json
```

The check compiles policies and runs the suites in the pinned Cerbos container with strict evaluation and no network. A skipped test, a failed expectation or a suite that runs no tests fails the check. Keep Docker available and the pinned image present.

Deploy the tested policies and service-account declarations together. The API asks Cerbos before reaching anfra and records the decision. If it cannot decide or record the request, it refuses it. Catalog and search visibility follows dataset `describe` permission. A dataset the caller may not describe answers exactly like a missing one.

## Restrict rows with an assigned attribute

Suppose a sales rep covers two business units. Give the rep dataset query access, assign those two values to their `business_units` attribute in Access, and add this permission to the dataset's AML.

```aml
permission partner_units {
  field: r(partners.business_unit)
  operator: 'matches_user_attribute'
  value: 'business_units'
}
```

Use the project's actual model and dimension names. Add the rule to every dataset exposing that source. Each row must match one assigned value for each applicable rule. A missing assignment refuses the query. To verify the setup, sign in as the rep and query the same metric through the browser or CLI. Change the assignment and check that the next result reflects the new values.
