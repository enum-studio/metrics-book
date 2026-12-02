---
title: Configure a deployment
description: Find settings for a running workspace and set DuckDB profiling limits.
---

## Find the setting you need

| To change | Where to go |
| --- | --- |
| Product name, colours, logo, fonts and available themes | Edit the project's brand settings and rebuild the images. [Brand your workspace](/docs/guides/appearance/) |
| Sidebar groups and team shortcuts | Edit `shell.yml` for sidebar groups. Use **Settings > Access > Team homes** for a team's saved links. [Build Pages and team navigation](/docs/guides/pages/) |
| Who can sign in and what they can read | Use **Settings > Access > People** for assignments. Review changes to the Cerbos policies in `access/policies/` in git. [Access policies](/docs/guides/access-policies/) |
| What readers can see in the catalog | Set the SQL publishing switches and preview column lists in `stack.yml`. [Document metrics and models](/docs/guides/catalog/) |
| Where alerts go | Operators enable delivery providers for the deployment. Each person chooses their channels, quiet hours and digest in **Settings > Notifications**. [Alerts and notifications](/docs/guides/notifications/) |
| Job schedules and performance alerts | Edit `schedules` in `stack.yml` and thresholds in `perf/budgets.yml`. The ecommerce project's chain runs at the start of each hour. [Operating the stack](/docs/guides/operating/) |

The anonymous demo shows example settings. Use a signed-in deployment to change account preferences or administer the workspace.

## Limit the resources DuckDB uses for profiling

In a DuckDB deployment, an administrator opens **Settings > System > Warehouse resources**. The default for a profile is **64 MiB**, **one thread** and **five seconds** per query. Set working memory from 16 to 512 MiB, threads from 1 to 4 and timeout from 1 to 30 seconds. Select **Save limits**. The deployment stores the policy and applies it to subsequent profiler runs. Open the page again to check the saved values.

Use `mb warehouse resources --json` with an administrator sign-in to inspect the active warehouse, policy and revision. To preview a CLI change, copy the returned `policy` object into `policy.json`, change the relevant values and substitute the returned revision for `REVISION`:

```sh
mb warehouse set-resources --from policy.json --expect-revision REVISION --dry-run --json
```

The dry run shows the proposed write locally. An administrator needs a separate `access:write` CLI grant to apply it. If another admin saved a change in the meantime, read the policy again before editing it. To remove the override in the UI, choose **Use project defaults**, then **Restore defaults**. [CLI reference](/docs/reference/cli/commands/#mb-warehouse-resources)

Postgres exposes no controls on this screen. BigQuery and Snowflake budget settings exist in the development tree, with real-account acceptance still outstanding. [Warehouse support and limits](/docs/deploy/warehouses/)
