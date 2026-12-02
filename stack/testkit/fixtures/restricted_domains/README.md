# restricted_domains

A dbt project with a restricted domain, for tests that parse a real dbt
manifest (docs/specs/2026-11-29-access-by-domain.md, decisions 5 and 9).

- `people` is restricted and `sales` is open (`access/domains.yml`).
- `models/people/` sets `+group: people` on the folder in `dbt_project.yml`.
- `models/sales/fct_bonus.sql` sets `config(group='people')` on itself.
- `models/staging/stg_salaries.sql` is ephemeral and reads the source `hr`,
  whose source-level `meta` puts it in `people`. The table `salaries` names
  `sales` on itself, which never lifts the source's restriction.
- `fct_pay` is served under the alias `pay_lines`.
- `fct_cost` in `sales` is built on `fct_pay` through `ref`.
- `fct_orders` in `sales` reads only the open source `shop`.

Copy the folder into a test's own directory before changing it.
