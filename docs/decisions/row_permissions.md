# Row permissions on semantic fields

A dataset owner can bind a dimension to values assigned to a person or service account. For example, assign a sales rep the two business units they cover, then restrict the partner model in each dataset that exposes it.

```aml
permission partner_units {
  field: r(partners.business_unit)
  operator: 'matches_user_attribute'
  value: 'business_units'
}
```

An administrator sets the principal's `business_units` attribute in People or through the existing access commands. One value must match per rule. All declared rules must hold, including for an admin. A missing or empty assignment refuses the query. A country code is an ordinary business field. No location is inferred. The metric's audience description lists its field and attribute without publishing anyone's assigned values.

## Query evaluation

Cerbos first decides whether the principal may query the dataset. The API resolves the current assignment and supplies the matching values to the semantic compiler. Before requesting rows, the API checks the compiled SELECT. It checks the plan reported by the execution stream again before retaining any batch. Browsers, the CLI and MCP all use this service. The pinned anfra 0.22.0 host uses an ungoverned context and its sidecar compile call does not forward user attributes. Passing an attribute to that host alone would give no row guarantee.

The checked plan may scan a schema-qualified base table or aggregate facts through active, declared many-to-one equality joins. The filter must constrain the actual source column before grouping, and every scanned table must reach a filtered table by those joins. An alternate dataset exposing the same table or related facts must declare the same physical field and attribute. Keep the dimension bound to one source column. The checker refuses derived fields, unproved joins, nested queries, recursive or multi-source CTEs, set operations and unfamiliar expressions. A single CTE may project named columns and constants from an already verified query. Keep physical table and column names to 63 ASCII characters. A derived mart that copies governed facts is a separate warehouse source and needs its own declared row rule.

A metric's values over a dataset with row rules are read in plain queries. The usual values query computes its totals with `of_all` and its comparison with `relative_period`, which the checker cannot prove, so every scoped read of it was refused. Instead, the values service (`apps/api/src/services/metric-values-ruled.ts`) asks one filtered select per level: the view by period and member, the total, the period totals and the member totals, and the same again over the shifted window for a comparison. A read is then at most nine governed queries instead of two, each decided, audited and counted against the query rate limit like any other. A comparison bucket counts only when the shifted bucket start is itself a bucket start: days, months, and weeks shifted by whole weeks. A week compared with last year has no per-week comparison under row rules, while the totals' comparisons stay exact. Each bucket reads the comparison at its own shifted start, so several buckets that shift onto one day all read that day: May 28 to 31 less three months is February 28, and February 28 and 29 of 2028 less a year is February 28, 2027. The answer's `aql` is the view's plain query by period and member, even when the range holds no data and nothing was asked, so a reader under the same rules can run it again. A picked member travels to anfra as a structured filter and is written into the shown query's filters (`memberFilter` in `metric-values-data.ts`), so the copy reads the answer's rows and not every member the reader may see. This stops being right when the checker can prove a second aggregate, or when anfra compiles `of_all` and `relative_period` to one filtered select.

The API uses the PostgreSQL syntax tree from MIT-licensed `libpg-query` 18.2.5. The pnpm lock pins the package, whose published WASM is built from libpg_query commit `f75f8010a8a75fe4645db550c5f8f435dbc938a3`. The API image checks that its production dependency tree loads and parses a SELECT after pruning.

The parser stays on V8's baseline WebAssembly tier. With dynamic tier-up, a few dozen parses made V8 recompile the parser's largest function with TurboFan, and that compile peaked at 0.6 to 1 GiB of native memory. The api's container has 512 MiB, so its first masked queries got it OOM-killed. `apps/api/src/semantic/wasm-tiering.ts` turns tier-up off before libpg-query compiles, and parsing a plan stays about 0.03 ms. `plan-parser-memory_security_test.ts` keeps it. This stops being right when libpg-query is not the api's only WebAssembly, or when a Node release makes tier-up cheap.

## Rollout and stored results

Upgrade the API and catalog publisher together before adding rules. Deploy the project with its reviewed AML and publish the matching catalog. The API compares protected declarations to the publisher's semantic source digest before serving data. A previously installed API that predates row permissions must be removed from service before activation.

Query result pages, downloads and queued exports recheck the principal's current assignment. A change to the assignment, declared mapping or semantic generation invalidates the stored scope. Shared role preview images cannot contain row-protected data. Operators can still see aggregate performance counts, while the service withholds compiled SQL, its hash and stored query plans for protected sources. Reverse ETL that reads a physical mart requires an unrestricted source. To share user-specific records, configure an entity key that the governed semantic query can prove. Metric-attached annotations must narrow each protected field to an assigned value.
