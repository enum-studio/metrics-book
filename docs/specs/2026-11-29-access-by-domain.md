# Access by domain

Approved by Martin, 29 November 2026. Each kind of access hangs off exactly one attribute, so a person or an agent can tell from a file what a change opens:

| Layer | Decides | Attribute | Declared in |
|---|---|---|---|
| Resource | who may open a dataset, and whether a restriction reaches the models behind it | its domain | `access/domains.yml` |
| Column | who sees real values, who gets the mask | its policy tags | `access/policy_tags.yml` |
| Row | which rows a person reads | row rules on the person's attributes | AML `permission` blocks |
| Topic | how things are found and grouped | labels | `labels.yml` |

**A domain names an owner and decides access. A label names a topic and never decides access** (`docs/specs/2026-11-29-resource-labels.md`).
- The two may share a name. The label `marketing` can sit on a sales-domain metric such as customer acquisition cost.
- The web draws them differently, and the docs say which is which.
- Agents label freely, so a label must never become a security change. A team that wants a grouping to decide access declares a domain instead.

**Worked example.** A project restricts pay data:
- `access/domains.yml` declares `people` with `restricted: true`.
- The dbt folder `models/people/` sets `+group: people` in `dbt_project.yml`. Every model in it is in `people`, and so is every model built on one: restriction travels downstream (decision 5).
- The dataset `people` in AML carries `@tag('domain:people')`.
- An analyst with `viewer` sees neither the dataset nor previews of its models. They also see no preview of a `sales` model that joins a `people` model, even though the `sales` dataset is open to them.
- Someone with `people_viewer` and sales access sees all of it. Policy tags still mask columns like `salary`, and row rules still apply.
- `mb check` refuses a dataset outside `people` that exposes a model built on a `people` model, and suggests moving the dataset into `people` or removing the dependency.

**A domain only ever narrows models.** Today's rules for who sees a model stay exactly as they are. A restricted domain adds one more condition on top. An unrestricted domain on a model only organizes it.

## What exists today

The survey of 29 November 2026, checked against the code at `1a096a841`, found the following.

- **Datasets.** Cerbos reads a dataset's AML tags (`access/policies/dataset_readers.yaml`, `docs/decisions/access.md`). `mb build` bakes the tags into `catalog/datasets.json`, which is root-owned, mode 0644 (`stack/project/api.Dockerfile:115`), and read once at api start (`apps/api/src/access/catalog.ts:37-48`). Nothing the jobs lane writes opens a dataset.
  - `<domain>_viewer` reads a dataset tagged exactly `domain:<domain>`.
  - `viewer` reads any tagged dataset unless a tag contains `sensitiv` or `restricted`, or holds a character outside printable ASCII. `semantic_rules` refuses near misses within two edits and dotted dataset domains (`apps/cli/src/metrics_book/semantic_rules/rules.py:60-66`, `:143-158`, `:271-301`).
  - The "who may see" text baked into `datasets.json` uses the same substring rule (`apps/cli/src/metrics_book/dataset_catalog.py:317-370`).
  - Domains are not declared anywhere.
- **Metrics** need exactly one `domain:` tag, which may nest with dots to any depth (`docs/standards/naming.md:190-192`). The catalog tree groups by it. Area cards in `semantic/areas/<area>.yml` give each first segment its label and question. A metric's domain grants nothing: a metric is read through its dataset.
- **dbt models and raw tables have no access attribute of their own.**
  - **Catalog visibility:** a model is visible when any dataset downstream of it is allowed. The rule is a SQL predicate on `catalog_node.datasets` (`catalog-tree.ts:19`, `lineage.ts:58`). `catalog_security_test.ts:1689-1713` pins the exact predicate and forbids `<@`.
  - **Data (preview, profile, test details, published SQL):** every contributing dataset, ancestors included, must allow `describe` and `query` (`model-preview-access.ts:96-110`, `stack/runner/src/metrics_book_runner/catalog/model_authority.py:99-108`). None may have row rules or be hidden. A model no dataset exposes, or one behind row rules, is refused to everyone, admin included (`model-preview-access.ts:78-98`).
  - **SQL proof:** previews are captured only for models whose compiled SQL is proved to read declared relations (`model_preview.py:52-71`, `model_authority.py:24-74`).
  - **Who never sees model data:** `mayReadModelData` refuses service accounts, impersonation, page exports, alert tests and preview observation (`model-preview-access.ts:27-39`). Models marked `hidden` or `pii` are excluded (`:63`).
  - **Tests:** a test's scope is the union of the nodes it reads (`jobs/catalog.py:291-298`).
- **Lineage** walks visible nodes only and reports hidden neighbours as `hidden_count` (`apps/api/src/services/lineage.ts:204-215`, `:396-398`).
- **Search text** names up to three upstream marts, filtered by dataset subset (`stack/runner/src/metrics_book_runner/catalog/search_text.py:59-62`).
- **Reverse ETL classification** uses `sensitivity:restricted`:
  - `apps/cli/src/metrics_book/checks/syncs.py:293-300` and `:380`;
  - `apps/api/src/services/sync-project.ts:148-152`;
  - `apps/api/src/services/sync.ts:259-260`.
- **The build.** `catalog_json` runs on the host from `semantic/` only, with no dbt manifest (`dataset_catalog.py:182-203`, `dev/images.py:328-330`). The jobs image's build stage parses dbt, but only for `sync_catalog` when `SYNC_ENABLED=1` (`api.Dockerfile:27-36`, `images.py:421-433`).
- **The template's dataset domains** are customers, finance (exchange rates), inventory, marketing, operations, profit, returns, sales and site. All 55 of its models feed a dataset.
- **dbt 1.12.6 groups.** `group` is on `NodeConfig`, which covers models, seeds and snapshots but not sources. A folder sets it with `+group`, and a model's own `config(group=...)` overrides the folder. dbt's parse fails on an undefined group. Only `access: private` refuses cross-group refs; the default is `protected`.
- **Naming clash.** `catalog_node.kind` already uses `model` for AML models (`drizzle/0087_policy_tag_node.sql:32`).

## Decisions

1. **Domains are declared in `access/domains.yml`, which holds access facts only.**
   ```yaml
   domains:
     people:
       owner: hr@example.com
       restricted: true
     inventory:
       owner: ops@example.com
   ```
   - **Names** match `^[a-z][a-z0-9_]{0,62}$`.
   - **`owner` is required.** It becomes the dbt group's owner.
   - **`restricted`** defaults to false.
   - **Display text** stays in the area cards (`semantic/areas/<domain>.yml`), so a domain is described in one place.
   - **Subdomains** are not declared. A metric's `domain:` nests freely, as `docs/standards/naming.md` allows, and only its first segment must be a declared domain.
   - **Review.** `access/` is covered by CODEOWNERS, so declaring or restricting a domain is a reviewed change.

2. **Where a domain is written.**
   - **AML dataset:** `@tag('domain:<name>')`, exactly one, as today.
   - **AML metric:** `@tag('domain:<name>[.<more>]')`, exactly one, as today. Its first segment must be its dataset's domain.
   - **dbt model, seed and snapshot:** optional. The dbt `group`, whose name must be a declared domain, set on a folder with `+group` in `dbt_project.yml` or per model. A package's models take `models: <package>: +group:`.
   - **Raw table:** optional. `config: {meta: {domain: <name>}}` on its dbt source table or on the whole source. A package's sources take `sources: <package>: +meta: {domain: ...}`.
   - **Everything else** (pages, reports, syncs, actions, record types) has no domain.
   - **When to set one.** A dbt node or source needs a domain only to put it in a restricted domain. An unrestricted domain on one is allowed and only organizes it.
   - **The groups block.**
     - `mb domains sync` writes `_groups.yml` in the first of the project's `model-paths`, with one `groups:` entry per domain and its owner.
     - `domains.groups_stale` refuses a block that differs, and every check that runs dbt parse depends on that check, so dbt's own error on an undefined group never comes first.
     - Removing a template reruns it.
     - `docs/standards/sql.md` names the file.

3. **`mb check` guards domains.** Each refusal carries a code, the field, the measured value, the rule and a suggestion.
   - `domains.undeclared`: a domain spelling not in `access/domains.yml`. The suggestion is the closest declared name.
   - `domains.dataset_missing`: a dataset with no `domain:` tag, or more than one.
   - `domains.metric_mismatch`: a metric whose first segment is not its dataset's domain.
   - `domains.restricted_exposed`: a dataset exposes a model whose restricted domains (decision 5) include one other than the dataset's own.
   - `domains.groups_stale`: see decision 2.
   - `domains.policies_outdated`: a project declares a restricted domain, but its own copy of `access/policies` lacks `domain.yaml` or the `declared` and `restricted` reader rules. `mb init` copies the policies, and the project owns its copy (`docs/decisions/access.md:5-8`), so an older project keeps the substring rule. The suggestion names the command that copies the current policies. The docs say `domain.yaml` is where a project widens who opens a domain.
   - `domains.restricted_unused` (phase 1 only): a domain declared `restricted: true` before phase 2 enforces it. Phases 1 and 2 reach `main` together, so this code never ships.
   - **Domain changes are listed.** `mb check` reports every model, source or dataset whose domain changed against the merge base, which is the project's default branch. Moving something out of a restricted domain then shows in the pull request.

4. **Cerbos reads declared attributes baked into the image.**
   - **For datasets**, the api sends:
     - `R.attr.domain`, a string;
     - `R.attr.restricted`, a boolean from `access/domains.yml` through `catalog/datasets.json`;
     - `R.attr.declared`, true;
     - `R.attr.tags`, still sent so a project's own rules can read them, with every `label:` tag left out.
   - **The reader rules.**
     - `open_reader` matches `viewer` when `declared == true && restricted == false`.
     - `domain_reader` matches `<domain>_viewer` when `declared == true` and `R.attr.domain` names the domain.
     - Types are checked first, under strict evaluation, as today.
     - A dataset without a declared domain is admin only.
     - The api refuses to start when a dataset names an undeclared domain.
   - **A `domain` resource.** Its id is the domain name and its attribute is `restricted`. It has one action, `open`:
     - admin opens every domain;
     - `<name>_viewer` opens its own;
     - any principal opens an unrestricted domain.

     The api asks `open` once per restricted domain per request, a handful of calls, and decides models from those answers (decision 5).
   - **The heuristic and its tests.** The `sensitiv`/`restricted` substring rule, its lookalike handling, `sensitivity:restricted` and `_shipped_audience`'s copy of the rule leave in phase 2. `access.sensitivity_tag_retired` arrives with them and suggests a restricted domain. The site's access demo, which held a copy of the rule, left the site with the October front page on 1 December 2026.
   - **Converting the security tests (rule 13).** Every security test that relies on the substring rule's fixtures is converted to the new guarantee, not deleted. The fixtures are in `apps/api/test/catalog-fixture.ts`, `alerts-fixture.ts`, `sync-service.ts` and `assets/project/access/tests/testdata/resources.yaml`, used by about 35 `*_security_test.*` files. Phase 2 lists every file it changes. The converted tests prove three things:
     - a restricted domain is closed to `viewer`;
     - a lookalike or misspelt domain is refused by `mb check` and at api start;
     - a dataset without `declared` is admin only.

     The phase 2 security review confirms each fails without its rule.

5. **A restricted domain narrows every model behind it.**
   - **Restricted domains of a node.** The restricted domains of a dbt model, seed, snapshot, ephemeral model or raw table are its own domain, if restricted, plus the restricted domains of every ancestor in `depends_on`.
     - A test's restricted domains are the union over every node it reads.
     - Unrestricted domains never travel.
   - **Computed at build time, baked into the image.**
     - The api build always gets `JOBS_IMAGE=images.jobs`, the project's jobs image, built first. Today it gets the core jobs image unless the project has syncs, actions or notifications (`dev/images.py:385`, `:421-433`). Every deploy path goes through `_project_layer_commands`: `mb build`, `mb dev up` and the e2e suites.
     - The build stage parses dbt beside `sync_catalog`, writes `catalog/model_domains.json`, and the api image copies it root-owned, mode 0644.
     - A project without `dbt_project.yml` gets a map with no nodes.
     - The api refuses to start when the file is missing or malformed.
     - The file's format:
       ```json
       {"version": 1,
        "domains": {"people": {"restricted": true}, "sales": {"restricted": false}},
        "nodes": {"dbt_model:fct_pay": ["people"], "raw_table:hr.salaries": ["people"]}}
       ```
       Node ids come from the `graph.py` id functions. `domains` is how the api learns the declared domains, since `access/domains.yml` is not in the api image.
     - `datasets.json` gains `domain` and `restricted` per dataset.
     - **The build fails on an exposed restricted domain.** The same stage runs the shared module's `domains.restricted_exposed` check, so a dataset can never serve a restricted model's data to another domain's readers, even when `mb check` was skipped.
     - One shared module computes the map and the check, and `mb check`, the build stage and the runner's search text all use it.
     - Nothing the jobs lane writes at runtime decides it.
   - **The added condition.** Every existing model rule stays as it is, and each adds "the principal opens every restricted domain of the node":
     - catalog and lineage visibility, any downstream dataset;
     - preview, profile, test details and published compiled SQL, every contributing dataset, the SQL proof, row rules, `hidden`, `pii`, `mayReadModelData`.
   - **How the api applies it: an allow list, not a deny list.** Column ids and dlt child tables appear only at runtime, so a list of excluded ids would miss them.
     - When the map declares no restricted domain, nothing changes.
     - Otherwise, from the map and the `open` answers, the api computes `$n`: the `dbt_model` and `raw_table` ids the principal may open. That is every mapped node whose restricted domains it opens all of.
     - Each visibility statement keeps its pinned predicate and its report clause unchanged, then adds two clauses:
       - `and not (kind in ('dbt_model','raw_table') and id <> all($n))`;
       - one that hides a `dbt_column` or `raw_column` whose model or table, reached through its `contains` edge, is not in `$n`.
     - A node missing from the map is therefore hidden from everyone but admin.
     - A dlt child table follows its parent table in the map.
     - `mb domains show` and `mb check` list raw tables that are not mapped.
     - `catalog_security_test.ts` asserts the new clauses in every statement on its list, and its existing pins stay.
   - **Audit.** The `open` answers a decision used are recorded on that decision's `audit_event` row (`domains_opened`, `domains_refused`), for the catalog, previews, profiles, test details and syncs alike (rule 5).
   - **Lineage** keeps omitting hidden nodes and counting them in `hidden_count`.
   - **Search text** is written once by the catalog job, so it follows a fixed rule: it names an upstream mart only when that mart's restricted domains are a subset of the node's own.
   - **Why only restricted domains travel.** Only an added condition keeps today's guards: a project's dataset policies, the SQL proof and row rules. Restriction travelling downstream closes the hole without narrowing what `marketing_viewer` sees today. Models no dataset exposes stay refused, as today.

6. **Syncs.**
   - **Field classification follows the domain.** A field is restricted when its dataset's domain is restricted, replacing `sensitivity:restricted`. This changes:
     - `checks/syncs.py` (`:293-300`, `:380`);
     - `sync-project.ts` (`:148-152`);
     - `sync.ts` (`:259-260`).

     Their tests convert in phase 2.
   - **Reading a mart.** The sync's service account must open every restricted domain of the mart's model, decided through `domain` `open` and audited before any row is read (load-bearing rule 5). Its roles come from `access/service_accounts.yml`. `sync send`, `unmask` and `mayReadModelData` are unchanged, so no service account gains previews.

7. **The principal side does not change.** People get `<domain>_viewer` roles through People or `mb access`. Service accounts declare roles in git. There is no role hierarchy, and a nested metric domain never grants.

8. **The CLI.**
   - `mb domains` lists domains with their restriction, owner and counts of datasets, models, raw tables and metrics.
   - `mb domains show <name>` lists what is in a domain, what it restricts downstream and which roles open it. People holding those roles are not listed.
   - `mb domains sync` writes `_groups.yml`, with `--dry-run` as a diff.
   - All three take `--json`. A domain itself is set in its file.

9. **The template.**
   - `templates/ecommerce/access/domains.yml` declares its nine dataset domains, none restricted, labelled as template content (rule 9).
   - It sets no dbt groups and no source domains, because nothing in it is restricted. The demo and every `viewer` keep what they see today by construction.
   - The security tests use a fixture project from `stack/testkit` with a restricted domain, a grouped folder, a per-model group, a package model, an ephemeral parent and a restricted source.

10. **The web** shows a domain chip on datasets and metrics, distinct from label chips, and a lock with the domain name on a dataset or model in a restricted domain the reader holds.
    - Domain nodes in the catalog: an unrestricted one is visible to anyone who can see the catalog, anonymous visitors included where allowed. A restricted one is visible only to those who open it. The api takes the list and each domain's flag from `model_domains.json` and decides visibility with `domain` `open`.
    - An owner address shows to signed-in people only.

## Not in scope

- **Access by label.** See the labels spec.
- **Access by dbt folder path.** Use `+group`.
- **Opening models no dataset exposes.** They stay refused.
- **Per-column access beyond policy tags.** Use a policy tag with `mask: deny`.
- **Domain hierarchies, inherited roles and time-bound grants.**
- **Pages by domain.** A page's blocks are already decided per dataset.
- **Requiring `access: private`.**

## Order and size

Each phase ships its own docs: the managed AGENTS block, `--help`, the refusal code pages and `docs/decisions/access.md`.

| Phase | What | Size |
|---|---|---|
| 1 | `domains.yml` with its schema and loader; the shared restricted-domains module; the `mb check` refusals except the retired tag; `mb domains` and `mb domains sync`; template domains | M |
| 2 | datasets: Cerbos reads `domain`, `restricted` and `declared`; the `domain` resource; `model_domains.json` built in the jobs build stage with the `restricted_exposed` build failure; api start-up refusals; `domains.policies_outdated`; heuristic, `sensitivity:restricted` and `_shipped_audience` retired; sync classification; every fixture-based security test converted; site demo | L, security review |
| 3 | models: the added condition and its audit on catalog, lineage, search, preview, profile, test details and published SQL | L, security review |
| 4 | syncs: reading a mart through `domain` `open` | S, security review |
| 5 | web chips, locks and domain nodes; the threat model consolidated | S |

Phases 1 and 2 reach `main` together. Phases 2 to 4 change a trust boundary, so each gets a security review and updates `docs/security/threat_model.md`. The project format is unreleased, so it changes in place with no `mb upgrade` migration. If a release ships first, `domains.yml` becomes a minor addition and the retired tag a major change with a migration.

**Files that change beyond the obvious:**
- `apps/cli/src/metrics_book/assets/project/access/`, the policy source that `sync_assets.py` copies, gains `domain.yaml` and its Cerbos tests.
- `dataset_catalog.py`.
- `api.Dockerfile` and `dev/images.py`, for the build stage.
- `docs/standards/naming.md` and `docs/standards/sql.md`.

## Acceptance

- Every refusal in decision 3 has a test with a passing suggestion.
- A restricted domain is closed to `viewer` and to every other domain's viewer, for every surface below. Each case is proved in a `*_security_test.*` on real Postgres and Cerbos:
  - datasets;
  - models built on restricted models, ephemeral parents, package models, seeds, snapshots and raw tables;
  - previews, profiles, test details and published SQL;
  - the catalog, lineage `hidden_count`, search text and MCP;
  - syncs.
- Today's model tests still pass unchanged, and a model's visibility for `marketing_viewer` is unchanged in the template.
- A label, a nested metric domain, a folder path or an unrestricted model domain never opens or closes anything. Each is proved.
- The api refuses to start on an undeclared dataset domain.
- The converted heuristic and sync tests fail when their rule is removed.
- `mb check --all` passes on the example project, the template-removal test passes, and the demo's anonymous view is unchanged.
