---
title: Access
description: People sign in as themselves and an agent asks as the person using it. Cerbos checks every request against policies in your git repository before any data is read.
---

## Decide who reads each dataset

A viewer reads every open domain, and a restricted domain needs its own `<domain>_viewer` role. Roles are looked up on every request, so a new assignment counts on the person's next request. A dataset someone may not read answers like one that does not exist.

## Change it in your project

- `access/domains.yml` marks a domain restricted, and `access/policies/` holds the Cerbos policies. Both change through a reviewed pull request.
- People's roles live in the app database. An admin assigns them in Access or with `mb access assignments`, signed in as themselves. From the CLI a change needs its own `access:write` grant, for at most one hour with no refresh.
- `mb access people explain ADDRESS` shows an admin what one person can do now and which role gives each right, with the limits they were given and the assignment that gives each. `mb access roles` lists every role, what it opens and how many hold it.
- `mb access actions` lists each action with the roles that may run it, on which rows, how much each time and how much in total. `mb access people actions ADDRESS` says it for one person, with what is left of their totals. Both are read from the policies, and say that more rules apply where one cannot be put in words. Access shows the same: a tab **Actions**, where the project has actions, and the same under **Actions** in a person's panel.
- `mb assistants show --role ROLE` lists the tools of your project that the assistants of a role get, and what holds back the rest: the person's own rights, the file or `access/policies/assistant.yaml`. `mb assistants can TOOL --as ADDRESS` says it for one person and each assistant they connected, with what they chose for it. `mb assistants try APP` calls them on your own development stack.
- A tab **Apps** in Access, where the project has an app or a connection, lists your own apps with their owner, what people can do in each, which roles may as your policies decide, and how many people hold each. Where a rule of yours allows only some of them, it says "some of them". It also lists the outside systems your actions send to. **Pause** stops one for everyone at once and **Resume** starts it again, as `mb access pause` and `mb access resume` do.
- An admin checks what someone sees with **Impersonate** beside their name in Access. It is read only, never targets another admin and ends after 15 minutes.
- `access/service_accounts.yml` gives a report or tool its own account and roles.
- `mb check` runs the policy tests before a change ships.

## Learn more

- [Access on metricsbook.io](https://metricsbook.io/govern/access/)
- [Access policies](/docs/guides/access-policies/)
- [Service accounts](/docs/guides/service-accounts/)
- [Security model](/docs/concepts/security/)
