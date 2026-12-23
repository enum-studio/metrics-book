---
title: Audit log
description: Every data request, allowed or refused, is a row in the audit log before an answer goes out. Admins read it on a screen or from the CLI.
---

## Keep every request on record

Each row says who asked, through which way in, for which dataset, and what Cerbos decided. It keeps a hash of the query, the metrics asked for and the size of the answer, not the rows. If the row cannot be written, the request is refused.

Connecting an app or the command line is on record too. Each time a person presses Allow or Deny, a row says who answered, for which app, with which scopes and from which browser session. Signing in, signing out and ending another browser session each leave a row as well. A sign-out still goes through if its row cannot be written. There is one exception: an admin who signs out while viewing as another person stays signed in if the end of that view cannot be recorded.

## Read it where you work

- Admins read it on the admin screen, with `mb ops audit`, or at `GET /api/v1/admin/audit`. Reading it is a permission of its own, `read_audit`.
- The role that writes the log may only add rows. The role the API reads it with cannot write it.
- Backups hold the audit log with the run records.

## Learn more

- [The audit log on metricsbook.io](https://metricsbook.io/govern/audit/)
- [Security model: audit](/docs/concepts/security/#audit)
- [`mb ops audit`](/docs/reference/cli/commands/#mb-ops-audit)
