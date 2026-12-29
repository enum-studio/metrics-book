# Column policy tags and dynamic masking

Approved by Martin, 28 November 2026: the template's `pii` tag uses `sha256`, and the public demo tags its sample `pii` columns. A column can carry policy tags such as `pii`, `salary` or `health`. Someone allowed to see a tag gets the real value. Everyone else who may query the dataset gets what the tag's setting says: a value computed on the server, such as a keyed SHA-256 or a stand-in number, or a refusal of any request that touches the field. Nothing is covered up in the browser. A team then puts personal or sensitive fields in the same dataset as everything else, and the semantic layer, MCP, CSV downloads, page exports, previews, profiles, dbt test results and syncs all treat the field the same way.

**Worked example.** `dim_customers.email` carries `pii`. An analyst without `pii` queries customers by country:
- **Query:** `email` comes back as `h_3f9a1c27e0b4d855` (`sha256`). That is the same value in every query and download, so the analyst can still count distinct customers and join two downloads.
- **Filtering:** a filter on `email = 'ana@example.com'` is refused with `masked_field_filter`, because the row count would reveal whether Ana is a customer.
- **Catalog:** the field shows a `pii` chip with the note "hashed for you".
- **Someone with `pii_reader`:** the same query returns real addresses, and the audit row records that unmasked `pii` values were returned.

## What exists today

The survey of 28 November 2026 found the following.

- **Sensitivity is all-or-nothing, per dataset.**
  - Cerbos decides access to a whole dataset from its tags. A tag containing `sensitiv` or `restricted` limits viewers (`docs/decisions/access.md`).
  - The rule "personal data stays out of marts unless the dataset is restricted" exists only as prose (`docs/standards/sql.md:273-279`). No check enforces it.
- **The `pii` flag is honoured by only some surfaces.**
  - dbt `meta: {pii: true}` reaches the catalog for models and columns, and source meta reaches the model preview. Previews, profiles and dbt test details drop or withhold `pii` columns.
  - Queries, CSV, MCP, page exports, metric values and alerts ignore it. Anyone who may query a dataset can read a `pii` column through the semantic layer.
  - Reverse ETL marks a sync with a `pii` field as restricted and allows or refuses the whole sync.
- **`hidden` in AML is a display flag, not access** (`docs/decisions/catalog.md:330`).
- **anfra 0.22.0 has no field grants or masking, and does not forward user attributes** (`docs/decisions/row_permissions.md`). Row rules are enforced by the API: it injects filters, then a libpg-query checker verifies the compiled SQL and the streamed plan (`apps/api/src/semantic/row-plan.ts`). Masking follows the same pattern.
- **How other tools do it.** Holistics masks with an AML expression on a user attribute. Cube pairs a `mask` on the member with `member_masking` in an access policy, so real, masked and denied are three outcomes. BigQuery has policy tags with masking rules (nullify, SHA-256 hash, default value, last four characters, date year). Snowflake has tag-based masking policies. This design takes their shape: tags on columns, one policy per tag, and three outcomes.

## Decisions

1. **Tags are written in git on every column that carries the value. Inheritance is a tool and a check, not automatic.** Martin, 29 November 2026, replacing automatic inheritance through lineage.
   - **Where tags go.** A dbt source, staging, intermediate or mart column takes `meta: {policy_tags: [pii, salary]}`, naming tags the project declares (decision 2). The value's whole path carries the tag in the files, so a reviewer sees in the diff where a value is masked.
   - **The tool.** `mb tags apply <tag> <model>.<column> [--downstream] [--upstream] [--dry-run]` follows column lineage and writes the tag onto every derived column (`--downstream`) and onto the columns this one passes through unchanged or renamed (`--upstream`), never onto a column it is computed from. It shows the diff, and `--dry-run` changes nothing. `mb tags candidates` stays a hint.
   - **The check.** `mb check` refuses, with `policy_tags.lineage_untagged`, a column whose lineage reaches a column carrying a tag unless it carries the tag too or declassifies it. A column whose lineage it cannot trace, in a model whose parents carry a tag, is refused the same way until it states the tag or a declassify. Since 28 December 2026 a lineage counts as traced only where two readings of the SQL agree on it. The suggestion is the `mb tags apply` command that fixes it. Forgetting fails the check, never the masking. The runner runs the same check with the warehouse's full column list as its own step, so a run is load, transform, policy tag lineage, publish, catalog. The step writes each column it refuses to `policy_tag_lineage_flag`, keyed to the run, before the run is published, and a failed step fails the run before publish, so the previous generation keeps serving. Every data exit, the sync included, reads the flags of the run it serves and denies a flagged column to every caller, admins included, until the tag is declared in git. A flag names one model's column, and a query is refused for it only where its plan reads that column of that model (15 December 2026). That holds for a flag the step marks as carried down (`carried`): every column below it has a flag of its own. Any other flag, and any plan that does not prove which relation a name reads, as with a star or a plan the binder refuses, refuses by the column's name. A served run with no lineage record, in a project that declares a tag, is refused with `catalog_unavailable`, or `sync.snapshot_unavailable` for a sync. The step also writes every column of the build with its declared tags to `policy_tag_lineage_column`; a query and a sync add the tags of the run they serve, so a new tagged column is masked from its first publish, and a column or relation that run did not record is refused. A column id names the dbt model, as the catalog and `mb check` do; a mart's columns also keep the relation publish serves it as, its dbt alias, which is the name an AML `table_name` and a compiled plan read. A plan's relation resolves through that first, and one the runs in force serve as different models is refused. The catalog sync copies the flags under `policy_tags_lineage_untagged` for display only.
   - **A model that reads its own table** (15 December 2026). An incremental model's later runs read `{{ this }}`, which no `depends_on` lists. Its table holds only what earlier runs of the model built, so it is no outside relation, and it does not bring every tag in the project. The model is untraced instead: each column takes every tag above the model, every tag one of the model's columns declares, and every tag its kept rows may hold. Those rows may come from other SQL, so the lineage step works that out from the run records. It trusts rows only from a recorded rebuild on: a build that made the model's present table from nothing, reached the lineage step and, for a mart, was published. From there it takes each tag a later build declared or flagged, and a column that itself carried a tag cannot declassify it until the next rebuild. Where no rebuild is on record, as after a rename or where the model took over another model's table, or a build since then was never judged and no recorded build ran its commit, the rows may hold every tag, which is what 0.5.13 said of every such model. A build whose dbt tests failed is judged too, since dbt writes a model before it tests it: the chain runs the same check on the SQL that build ran and keeps each column's tags in the failed run's own `policy_tag_lineage_failed_build` step, which no data exit reads and which makes nothing publishable. A failed build of a selection is not judged, since another commit may have built the parents it read: its rows may hold every tag, unless a later run of the same commit passed the lineage step. A failed build's step speaks for no other run of its commit. A recorded tag the project no longer knows counts as every tag. A rollback past the rebuild ends the trust in it. A table counts as made from nothing after `--full-refresh`, where the served generation holds no such mart, or where the model writes `{{ this }}` straight inside `{% if is_incremental() %}` and the SQL dbt ran does not name the table, so dbt found none. Each `policy_tag_lineage` run step lists every model's table (`tables`) and the models that kept rows (`kept_rows`). Three gaps are known, and a rebuild closes each. A tag first declared after a model's rows were built, by a build that passed or failed, is in no earlier record: if the same change hashes and declassifies the column, or stops reading the tagged one, the old rows stay readable without a mask until the model is rebuilt. A model that took over another model's table, and has no rebuild since, takes every tag, but a declassify on it counts even where the other model's column of that name carried the tag. And a build that stopped before anything judged it counts by its commit, so on a local stack built from uncommitted files a reverted edit leaves no trace. `mb check` judges both the first build's SQL and a later run's, but has no runs to read: only the server knows the earlier tags. Any other relation outside `depends_on`, beside its own table or not, still brings every tag. A package model that reads its own table still gives every tag, because the record holds no package model's columns. An incremental model that keeps rows and never names its own table is judged by its present SQL alone, as before. This stops being right if a model's rows can come from anywhere but its own builds, such as a table filled by hand, or if the run records and the warehouse are restored from different times.
   - **A model the run did not build** (15 December 2026). A selection, an `exclude` or a failed build leaves a model as an earlier run built it, so the files of this commit say nothing of its rows. Each column keeps every tag its last build recorded for it and every tag a later run declared on it or locked it with, and no declassify clears one until a run builds the model, from nothing where it reads its own table. Models built above it take those tags. A model with no build on record that explains its rows may hold every tag. A build nothing judged explains none, at the same commit either, since it may have read tables an earlier commit left. Any recorded build counts, not only a rebuild from nothing, since that run's lineage step judged every row the model had (a selection by a core before this rule did not, so its tables also take the tags of what they read): an unbuilt model that did not change comes out as its last build left it, also after an upgrade. `mb check` has no runs to read, so only the server does this. The rule covers the project's own models, and a tag first declared after a model's last build is in no earlier record, as for a model that reads its own table: build that model and all that read it in the run that declares it. This stops being right if a run can change a model's rows without a `dbt_model` step.
   - **A run that would lock what readers use** (15 December 2026). A lock refuses a column to everyone, so publishing a run with new locks can take working pages down at once, and that day it did. The lineage step now stops the run before publish with `policy_tags.new_locks_held` when a flag would stop a column the served run answers and a field, metric, page or sync reads. The served generation stays. The run's error names the column, the origin and the fix, and counts the fields, metrics, pages and syncs that read it. It does not name them, since an ops reader may not see every page. With several columns it says to fix them in one change, because one new tag releases the run with the locks that are left. The Ops page and `mb ops doctor` show it for the last scheduled run, and the failed-job alert fires as for any failed chain. The inbox holds alerts on metrics and questions between people, so it gets no new kind of notice. **Where the new run protects data the served one shows, it is published with its locks.** That is so when any column has gained a tag, a new column included, since the served run may show the same values by another path, and when any has lost a declassify. It is so when a mart column the served run shows is gone, since it may have been taken out to protect it; a rename publishes too. It is also so when another build of the core judged the served run, since a stricter check may have found what the older one missed. Each lineage step records its core build, the version and a digest of the code, and what every column declares, and the next run compares itself with that. When nothing serves, when the served run has no such record or declared no tag, and when a publish intent is pending, the run is published too: a lock can only deny, so in doubt the pages are the lesser harm. Rejected: always stopping, which would keep showing a column that was just tagged; always publishing, which was the outage; and an argument that publishes anyway, since tagging the column, a declassify or a full refresh always fixes it. What it misses: a column that keeps its name while its SQL now hides the values is not seen as protection, so a stopped run keeps showing the old values. Tagging the column releases the run. What it costs: the data stays as old as the served run until someone fixes the column, and so does an erasure the stopped run held, as with any failed chain. A stopped run still writes its flags, so a later run knows what it built in the models that are not marts. This stops being right if a change can make data sensitive without a tag, a declassify or a core upgrade, or if a mask is ever read from the run instead of the project.
   - **Declassifying.** A column derived from a tagged column states `meta: {declassify: {pii: "Hashed in stg_customers with the project salt"}}`, with a reason, instead of the tag. `mb check` lists every declassification.
   - **At runtime only declared tags count.** The catalog sync publishes each column's declared tags, the sync catalog reads them, and masking applies them. Nothing resolves column lineage to decide a tag at runtime, so the API, the runner, the image build and `mb check` read the same tags.
   - **Semantic fields.** An AML dimension or measure takes the tags of the columns it references, a direct reference rather than lineage. It may add more with `@tag('policy:<tag>')` and can never drop one. A dimension a dataset declares also takes the tags of each metric of the dataset it names, bare or as `<dataset>.<metric>`. A field whose references cannot be resolved takes every tag of its model's mart, or of the marts of all the dataset's models where a dataset declares it, and fails closed.
   - **Why.** Files are the interface and `mb check` guards them. Automatic resolution through lineage gave the runner, the image build and `mb check` different answers, and in review that difference sent a tagged column to a sync destination in the clear. This stops being right if one exact column lineage becomes available to every reader.
2. **Every tag is a project's own, declared in `access/policy_tags.yml` with what an agent needs to apply it.** No tag is built in. `pii` is a tag like `salary` or `health`. The ecommerce template ships a `pii` tag, labelled as template content (rule 9), and `meta: {pii: true}` is shorthand for it only in a project that declares it.
   ```yaml
   tags:
     pii:
       description: >
         Identifies or contacts a single person, alone or with other columns.
       applies_when: >
         Tag the column where the value first enters the project, usually the
         dbt source, then run mb tags apply --downstream so every column
         derived from it carries the tag too. Do not tag ids that only
         join tables (customer_id) unless they are a natural identifier.
       examples:
         - email, phone, full_name, street_address, ip_address, birth_date
         - a free-text note a person wrote about themselves
       not_examples:
         - country_code, city: shared by many people
         - customer_id: a surrogate key with no meaning outside the warehouse
       owner: privacy@example.com
       mask: sha256           # see the list of masks below
       aggregates: count_only # allowed | count_only | deny
     salary:
       description: A person's pay or pay band.
       applies_when: Tag pay amounts and pay bands, including derived totals per person.
       examples: [base_salary, bonus_amount, pay_band]
       not_examples: [total_payroll_by_department]
       owner: hr-data@example.com
       mask: sha256_number    # still a number, never the real one
       aggregates: deny
   ```
   - **Every field is required except `not_examples` and `owner`.** `description`, `applies_when` and `examples` are what `mb tags` and the project's `AGENTS.md` managed block show an agent before it tags a column. `mb check` refuses a tag without them, with a suggestion showing the shape above.
   - **Validation.** `mb check` refuses a tag used in dbt or AML that `policy_tags.yml` does not declare. It also refuses a `mask` that does not fit the column type. `sha256_number` and `round` need a number. `last4` needs text. `year` needs a date or timestamp. `sha256`, `null`, `constant` and `deny` fit any type.
   - **Agents tag through files or `mb`.**
     - `mb tags` lists every tag with its description, `applies_when`, examples and policy, the columns that carry it, and every declassification.
     - `mb tags show <tag>` gives one tag in full.
     - `mb tags apply <tag> <model>.<column> [--dry-run]` edits the right YAML file and shows the diff, like every other `mb` edit.
     - `mb tags candidates <tag>` lists untagged columns whose name or description matches the tag's examples. It is a hint for an agent to review, never an automatic tag.
     - All four take `--json`.
   - **The masks.** Every mask is computed by the API before a batch is kept, streamed or stored. Nothing is masked in the browser.

     **Masks for any value:**
     - `sha256`: HMAC-SHA256 of the value, as 16 hex characters prefixed `h_`, for example `h_3f9a1c27e0b4d855`.
       - The key comes from `AUTH_SECRET` through HKDF with the label `"metrics-book masking"`.
       - It is stable within a deployment, so values can still be joined, grouped and counted.
       - A timestamp is hashed as its UTC instant, so `Z` and `+00:00` give one hash.
       - Because it is keyed, nobody can recover a value by hashing a list of guesses.
     - `null`: a null.
     - `constant`: `"(masked)"`.
     - `deny`: blocks the field. Any request that touches it is refused with `masked_field_denied`: as output, filter, group, sort or inside an aggregate. The catalog still lists the field, with a lock and the tag's description, so an agent knows it exists and who to ask.

     **Masks that keep a number a number** (salaries, margins, confidential figures):
     - `sha256_number`: a stand-in integer from 1 to 999,999,999,999,999, taken from the first bytes of the same keyed HMAC. Fifteen digits stay exact in a double, and collisions start near 45 million distinct values.
       - It says nothing about the real size.
       - Equal values get equal stand-ins, so joins and grouping still work.
       - Sums and averages of it mean nothing, which is why such tags normally set `aggregates: deny` or `count_only`.
     - `round`: the value rounded down to a step the tag sets, such as `round: {step: 10000}`, which turns 52,340 into 50,000. It keeps the type and the rough size and hides the exact figure. Use it when a band is acceptable to share.

     **Masks for text and dates:**
     - `last4`: the last four characters, prefixed `…`.
     - `year`: the year of a date, or the UTC year of a timestamp.
   - **Aggregates, per tag.**
     - `allowed`: `count`, `sum`, `avg`, `min` and `max` run on the real values, so a department's total salary is shown while each salary is masked. Allowed means anyone can compute aggregates on real values, including per person when a per-person dimension exists, such as `min(salary)` grouped by employee. Use `count_only` or `deny` to hide individual values.
     - `count_only`: only `count` and `count(distinct)`. Any other aggregate over the column is refused with `masked_field_use`.
     - `deny`: no aggregate at all.

     A `deny` mask implies `aggregates: deny`.
   - **Masked outputs keep a declared type.**
     - `sha256_number` and `round` stay numeric.
     - `year` is an integer.
     - `sha256`, `last4` and `constant` are text, even for a numeric column.
     - Query answers and CSV headers carry the masked type.
   - **Hashes are stable only while `AUTH_SECRET` is.** Rotating it changes every `sha256` and `sha256_number` value, so joins across a rotation break. The rotation runbook says so.
   - **A stable stand-in hides values, not frequencies.** For a low-cardinality field such as gender, anyone can guess the real value from how often each stand-in appears. Use `null`, `constant` or `deny` for such fields.
3. **Cerbos decides who sees real values.**
   - **The decision.** A new resource kind `policy_tag` has one action, `unmask`. The shipped policy lets `admin` unmask every tag, and gives role `<tag>_reader` the matching tag, like `domain_reader` does for datasets. Projects edit the policy file as they do today. Principal attributes are available to the policy, so a project can grant `pii` to people with, say, `department: hr`.
   - **Scope.** Masking applies only after the dataset decision. Someone who may not query the dataset gets no data at all, as now.
   - **When it is decided.** Cerbos decides the tags a request touches, and only those: the tags on the columns its compiled plan names and on the fields its answer carries. Each tag is decided once per request, in batches of 50 asked at once. The result is recorded in `audit_event` as `unmasked: [tags]` and `masked: [tags]`, as two empty lists when the request fails before any tag is decided.
4. **The API enforces masking on the compiled query, proved like row rules.** The query service knows the physical column behind every output field, from the compiled plan and the catalog. For a principal who may not unmask a tag, a column carrying that tag may appear only in these places:
   - **As the value of an output column.** The API masks that column in every batch before it is kept, streamed or stored. It is never masked in the browser.
   - **In `GROUP BY`, for `sha256` and `sha256_number`.** Grouping by the real value is the same as grouping by its stand-in. Grouping is refused for `round`, `last4`, `year`, `null` and `constant`, because two real values can share one masked value. A `year` column may be grouped and sorted by its year, `date_trunc('year', c)` or `extract(year from c)`, which equals its mask, so an Explore with a year grain works.
   - **Inside aggregates, as the tag's `aggregates` setting allows.**

   Nothing is allowed for `deny`.

   Anything else is refused before rows are requested, with code `masked_field_use`, the field, the tag and a suggestion. That covers the column in `WHERE`, `HAVING`, `ORDER BY`, `JOIN` conditions, window functions, or inside another expression. Filters get the more specific code `masked_field_filter`. The same checker runs on the streamed plan. It extends `row-plan.ts` and does not add a second parser. An aggregate whose tag is `count_only` or `deny` is refused as a breakdown, in `DISTINCT` and as a join key too. In `HAVING` it passes in one form, which anfra writes to keep the rows of joined steps that hold a measure: `IS NOT NULL` of an output of the same select that the answer also shows. A query that names a field whose own tag is `count_only` or `deny` may not hold caller AQL that can fail on a stored value, such as arithmetic or `sqrt`, and its outputs are decided before anfra runs it: a failure would tell the value.
   - **Shapes it refuses whenever any tag is masked.** A `NATURAL JOIN`, and every `UNION`, `INTERSECT` and `EXCEPT`, because an arm the caller writes would test membership of masked values. Duplicate output names and comments are refused too. Names compare without case. An unqualified name counts every enclosing relation's column of that name.
   - **Tags of semantic fields.** A dimension's, measure's or metric's masked tags go onto the physical columns whose values reach its output in the plan, and the plan is proved again with them. A tag that a listed metric or measure took only from a column it reads stays on that column, when the first proof found the column inside an aggregate the tag allows, no step of the plan groups by a column with that tag, and the run in force recorded its columns by relation. The metric's other columns do not take it, so orders per customer and sales per customer answer wherever their parts do. A metric that must be hidden itself carries its own `policy:` tag. A filter or sort on an aggregate passes when every masked tag it carries has `aggregates: allowed`, because that aggregate runs on real values and the answer shows it unmasked; only `count_only` and `deny` refuse it. This is a maintainer's decision of 28 November, which Martin delegated. When a field reads no column, every aggregate may be that field, so a filter or sort on an aggregate is refused while any masked tag such a field carries is `count_only` or `deny`. A tag that sits on no column the field reads counts as such a field's: its own tags, its fallback's, and those of the fields it references. A measure of a model the catalog holds no node for takes every tag of its mart. An ad hoc measure takes every tag of the models it reads and the tags, on no column, of each field its query names, except a listed metric limited as pages and goals write it: to dates, `m0: metric | where(f >= @a, f <= @b)`, to values of a field, `value: metric | where(g == 'x')`, or to both. It is the metric under those filters, so it takes the metric's tags and those of the fields in a `where` and in the query's own date filter. The same holds beside the structured input a page writes, whose fields add their tags too: `is` filters on plain fields, from a dimension filter or an entity page, and an export's pinned periods. Any other structured input keeps every tag.
   - **A dimension whose tag sits on no column.** The catalog links no column to a dimension a dataset declares, or to one a model writes without `#SOURCE.`. When a query names one whose tag is masked, the API compiles that dimension alone, reads which columns reach its output and puts the tags on them for every plan of the query. A filter on it is then refused with `masked_field_filter`, as on a tagged column. A dimension whose columns the API cannot tell is refused too. This covers a tag the dimension got as a fallback, because its definition calls a function or names a word the sync does not know.
   - **A mask that does not fit.** A tag in a node's `policy_tags_unfit` denies that column or field, as `deny` does.
   - **A row rule on a masked column.** A principal whose row rule filters on a column carrying a tag masked for them is refused every query of that dataset, because the rule's filter is a filter on a masked value. This fails closed: give the principal the tag, or write the rule on an unmasked column.
5. **Every data exit inherits the masking, because every one already goes through the query service or reads stored, masked results.**

   | Exit | Behaviour |
   |---|---|
   | REST query, MCP query, metric values | Masked per the caller. |
   | CSV links | Masked per the caller. A link stores the masked result and rechecks the caller's tags, as stored results already recheck row scope. A tag the stored result shows unmasked that is masked for the reader now refuses the read with `stored_result_masking_changed`; stored values are never masked again. A catalog that places tags differently, or changed a tag's mask or aggregates, counts every tag as shown unmasked; an untagged field does not. |
   | Page exports | Masked per the requester. The database records every answer a render stores, query and alert blocks alike, and folds their decisions together. A finished file is rechecked like a stored result when it is released, and a missing answer counts every tag as shown unmasked. A queued export is not rechecked. |
   | Alerts and notifications | A measure masked for its owner is null and the alert says so in `masked_fields`. Alerts never notify with an unmasked value the recipient may not see: each recipient is evaluated as themselves, and one with the metric masked or a breakdown refused gets the withheld notice. A notification keeps the tags it shows unmasked; the inbox, delivery and the admin alert test decide them again for their reader. |
   | Book and area answers | A measure masked for the caller is null, like alerts. A group refused for one masked measure is read again without it, so its visible siblings keep their values. |
   | Records and notes | A record's `narrow` value is masked per the reader, as a query shows its dimension, on the page, REST and the history, MCP and PDF exports, with the tags the served run declares counted before the catalog sync. A `deny` or `null` value is left out and listed in `masked_fields`; the record stays. A filter on a masked narrow key is refused with `masked_field_filter`, or `masked_field_denied` for `deny`; so is a write narrowed by one, which is refused before the writer's row rule is checked, and the history answers a row rule on one like a missing record. `GET /records/{type}/find` on an entity type lists no keys without `key` when a policy tag masks the type's key dimension for the reader (`masked_field_denied`, field `key`). A budget refusal names the conflicting record by id, grain and dates, never by its split value. A PDF render folds its notes' decision into the export's, rechecked on release. `mb check` warns with `policy_tags.narrow_by_tagged` on a tagged `narrow_by` dimension and with `policy_tags.split_by_tagged` on a budget `split_by` bound to one. Two exits are not masked: the budget publish writes a split's value to the warehouse as `_split_value`, which the project must tag itself, and the admin audit log (`apps/api/src/services/audit-read.ts`) returns record write rows with the raw `after.narrow` to readers with `read_audit`. The shipped policy lets admins unmask every tag, so only a project that removes that grant is exposed; the audit log is a known exception, to be fixed in a follow-up. |
   | Model preview | Shows masked values for each column's tags instead of dropping the column. A column without permission for anything stays out. |
   | Model profile | Null and distinct counts for masked columns. Top values and distributions only for people who may unmask. |
   | dbt test details | Status only on a tagged column unless the reader may unmask every tag on it. This replaces the plain `pii` check from the tests spec. |
   | Reverse ETL | A sync sends a tagged field only if the sync declares that tag under `unmask` in `syncs.yml`. That change goes through review, and an approved grant for the sync's service account is required, as restricted syncs need today. Otherwise the field is sent with its mask, and a `deny` field makes the sync invalid in `mb check`. |

6. **Agents and people see what is masked.**
   - **The catalog.** Every field and column returns `policy_tags` and, for the caller, `masked: true|false` with the mask kind.
   - **Query answers.** These carry `masked_fields: [{field, tag, mask, semantic_field}]`, where `semantic_field` names the dimension, measure or metric (`model.field`), and, for a refusal, the tag and its description, which MCP and the CLI print.
   - **Web.** The web shows a chip per tag with "hashed for you" or "hidden for you".
   - **CLI.** `mb tags` lists tags, their policies, the columns that carry each one, and every declassification, with `--json`.
7. **Warehouse-native policies come later.** BigQuery policy tags and Snowflake masking policies are a second layer for people who query the warehouse directly. The API's masking does not depend on them, which keeps warehouse code inside `stack/runner/warehouses/` (rule 11).

## AQL's raw-SQL escape

A maintainer's decision of 28 November, fix 3g. Every hole the reviewers found in the plan checker came through anfra's SQL passthrough functions. Each one takes a native function name as a string and pastes the call into the compiled SQL: `sql_text`, `sql_number`, `sql_date`, `sql_datetime` and `sql_truefalse`, the same five as `agg_*`, and `ai_*` on Snowflake and Databricks. Through them a caller reached DuckDB's `COLUMNS('^email$')`, whole-row `to_json` and struct stars, which read a masked column that no reference names. Every other AQL construct compiles to SQL that anfra chooses from typed AQL.

So masking has two walls.
- **The caller's AQL.** While any tag of the catalog is masked for the caller, the query service refuses caller AQL or query input that names a passthrough function, with `masked_field_passthrough`, the request field holding the call, the function, and a suggestion to use AQL functions instead. The scan reads the raw text, string literals included, in any case, so a literal that only looks like a call is refused too. It runs before anfra compiles, so anfra receives no compile request. With no plan yet, every tag of the catalog stands in for the tags of the models the plan would read. Dimension, measure and metric definitions in git are reviewed and may call passthrough functions; the catalog sync gives a definition it cannot read every tag. Reports and pages in git run through the same check and are refused for a caller with a masked tag. The second wall is proved on anfra's real compiled SQL for the P-C1 plan. Its whole-row and star refusals must stay, because `private__table_to_json` is callable.
- **The compiled SQL.** The plan checker of decision 4 stays, with every refusal it had. Its function allowlist holds only what anfra emits for typed AQL, so a function it does not know in an accepted plan means anfra emits something new, and the list is extended after checking it.

anfra has no column rules of its own to use instead. Its `dataperm` package names caller attributes for row and column rules, but nothing in its compiler reads them yet (0.22 to 0.24; upstream task T3). This design stops being right when anfra's compiler applies column rules from `dataperm` attributes; masking should then move into anfra.

## Left out of the first version

- Masking inside the warehouse itself.
- Tags on whole rows, which row permissions already cover.
- Format-preserving encryption.
- Per-person salts.
- Unmasking for a limited time with an approval flow.
- Tags on metrics written as free SQL that the checker cannot attribute. Those are refused for anyone who cannot unmask the tags of every column the model reads.

## Order and size

Each phase is reviewed on its own. The security review covers the plan checker, the hash key, CSV and stored results, and syncs.

| Phase | What | Size |
|---|---|---|
| 1. Declare | `policy_tags.yml` with descriptions and examples, dbt and source meta, inheritance through column lineage, declassify, `mb check`, `mb tags` (list, show, apply, candidates), the managed block's tag guidance, catalog `policy_tags`, the web chips | 2.5 days |
| 2. Decide | The Cerbos `policy_tag` resource and shipped policy, the batched decision, audit | 1 day |
| 3. Enforce on queries | The masking transform before batches are kept, the plan checker's allowed uses, refusal codes, `masked_fields`. Covers REST, MCP, metric values, CSV, exports and alerts | 3 days |
| 4. Other exits | Preview, profile, dbt test details, reverse ETL | 2 days |
| 5. End to end | DuckDB and Postgres. The ecommerce template tags its source `pii` columns, so the demo shows masking to anonymous visitors | 1 day |

That is about nine and a half days. Phases 1 and 2 can run in parallel. Phase 3 needs both, and phase 4 needs 3.

## Settled

1. The template's `pii` tag uses `mask: sha256` and `aggregates: count_only`. Each project can change its own.
3. Martin, 28 November 2026: masks are computed on the server (`sha256`, not marks drawn over a value). Numbers can keep their type with `sha256_number` or `round`. A tag can block access to the field outright with `deny`.
2. The public demo tags its sample `pii` columns, so anonymous visitors see masked values.
