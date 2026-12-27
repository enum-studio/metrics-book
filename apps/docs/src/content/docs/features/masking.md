---
title: Masking
description: Tag a column once in git. Anyone a policy does not let see it gets a masked value, computed on the server, in answers, downloads and syncs.
---

## Mask personal columns everywhere they go

A project declares its own tags in `access/policy_tags.yml`, each with a mask and guidance for agents. Cerbos decides who unmasks. The API computes every mask before a result is kept, sent or stored, so nothing is hidden in the browser.

## Set it up in your project

- No tag is built in. The e-commerce template brings one, `pii`, as an example.
- `mb tags apply` tags a column. `mb check` traces tagged columns through your models and refuses a copy it finds without the tag or a reason. Review every model that reads personal data as well.
- A hash is keyed with a secret from your server, so hashing a list of guesses does not match it. For a column with few values, use `null`, `constant` or `deny`.

## See what is masked

Policy tags in the catalog lists every tag, what people without access see instead, and how many columns, fields and metrics carry it. A tag's page says when to use it, where it sits, and whether you see the real values or the mask. Once you are signed in it also names the roles that see the real values, and administrators see the people who hold them. The page follows your own access: it never names or counts a model you may not see.

## Learn more

- [Masking on metricsbook.io](https://metricsbook.io/govern/masking/)
- [The sample's personal column](/docs/guides/templates/#the-samples-personal-column)
- [Security model](/docs/concepts/security/)
