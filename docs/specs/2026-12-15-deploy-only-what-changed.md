# A deploy runs only what changed

Status: agreed in outline, 15 December 2026. Built in the steps at the end;
D1 to D4 are built.

A deploy of a page, a term or a metric loads nothing and builds no model. A changed
model builds itself and what is downstream of it. A changed pipeline loads itself and
builds what is downstream of it. A full rebuild happens only when a person or the
project's agent asks for one.

## What happens on a deploy

| Changed since the last run | Load | dbt | After |
|---|---|---|---|
| Pages, blocks, terms, brand, docs, web | nothing | nothing | catalog sync |
| Semantic models, access, policy tags | nothing | nothing | policy tag check, catalog sync |
| Models, seeds, macros, dbt packages | nothing | changed and downstream | policy tag check, publish, catalog sync |
| A pipeline or record type | that one | downstream of it | the same |
| Nothing the server can see | nothing | nothing | catalog sync |

Before it builds, the run says in one line what it found and what it will run.

## D1. Every model has a baseline after the first run

Today a `state:` selection compares with the manifest of the served run, and only when
that run built everything or exactly `state:modified+`. A named selection, a failed
build, a killed run or an edit to `dbt_project.yml` throws the comparison away, and the
next run silently builds the whole project.

The comparison is kept per node instead. The baseline is a manifest in which each node is
the node as it was when the data that exists now was built:

- **A mart** has the code it was built from in the served run. On DuckDB every build
  starts by restoring the lake's marts from the served generation, so a failed or
  unpublished build leaves no trace in them. A rollback brings back the baseline of the
  run it serves.
- **Any other node** (staging, intermediate, seed, snapshot) lives in the build file,
  which nothing restores. It has the code of the last build that ran it, published or
  not.
- **A node whose last build failed, or may have been cut off,** is left out. dbt then sees
  it as new and builds it.

Rules that keep this right:

1. After a build, each node dbt built successfully, or that is the same as in the
   baseline, is taken from the build's manifest. A node that changed and was not built
   keeps its old entry, so it is still changed next time.
2. Before dbt starts, the run records the nodes it selected. A run that died without
   results takes exactly those non-mart nodes out of the baseline, and nothing else.
3. Macros are compared per manifest, not per node. While any changed node is left unbuilt
   the baseline keeps the old macros. That may build a model once more than needed, never
   once less.
4. dbt does not compare `vars`. When the project's `vars` differ from the baseline's, the
   nodes whose code, or whose macros' code, reads `var(` join the selection.
5. An edit to a node's configuration in `dbt_project.yml` needs no rule: dbt compares that
   itself. It sees no edit to `dispatch`, `quoting` or `on-run-start`, and each can change
   what any model returns, so these stop the run (D2). Nor does it see an edit to a node's
   tags that code reads. A node's tags join the columns it is compared on, for code that
   reads `model`, `graph` or `config.get('tags')`; a tag read through a key the code puts
   together stays unseen, and the operator guide names it among the changes that need a
   full run.

So the baseline is missing only before a project's first published build.

### As built

`baseline.py` and `dbt_select.py` in `stack/runner/src/metrics_book_runner/` hold this.
These things differ from the rules above:

- **A changed node that was not built is left out** of the baseline, where rule 1 kept its
  old entry. dbt builds a node it does not know, so the result is the same, except that a
  change which is reverted before it was ever built costs one extra build. In return every
  other node is described by the new manifest, macros included, so rule 3 is not needed and
  a bundle holds no second manifest, only the names left out.
- **What is downstream of a change counts too.** The rules compare a node's own code. A
  mart whose staging table was rebuilt from new code by a run that was never published has
  unchanged code and old data. Each node therefore carries the run that last built it from
  changed code, its own or upstream. A served mart whose upstream has another such run in
  the build file is left out. The same holds for a run that built a model without what is
  downstream of it.
- **dbt says what changed in a node's own file and configuration.** Before a build, the
  `dbt select` step asks dbt for `state:modified+` beside the run's own selection.
- **The runner compares what a node calls and reads.** The step first lets dbt parse the
  project. It then compares each node with itself in that manifest: the names and SQL of
  every macro it reaches, its parents and its sources, as the manifest of the run that
  built it has them. Where they differ the node is left out of the state manifest. dbt's own
  comparison looks only at macros the node calls now, and only against one manifest. It
  misses an override that is gone again, and one that a run added and never published: the
  mart that run left behind stayed served with its column unmasked. One process parses,
  compares and lists, so nothing is parsed twice.
- **A word that names a macro counts as a call.** dbt lists only the macros another macro
  calls by name. It misses one held in a variable, passed as an argument or looked up. In
  the code of a model, and of every macro outside dbt's own packages, each word that is a
  macro's name is therefore followed. Code that can put a name together counts as calling
  every macro of the project and its packages: the word `context`, a package's name used as
  a value, or a `dispatch` of anything but one quoted name. This can build a model once
  more than needed.
- **A changed override of one of dbt's own macros stops the run** (D2). No node names such a
  macro, a materialization or a strategy, and dbt can build every node with it. The
  comparison names each one that was added, changed or removed since the run that built the
  data, what it calls included, and each one that reads a `var` when one changed.
- **Two more things are compared**, since dbt sees neither. A node whose name in the
  warehouse differs is left out, which covers the three `generate_*_name` macros, so an
  edit to one builds only what it names anew. A node whose code or macros read `model` or
  `graph` is compared on its declared columns and its parents'.
- **A macro called under `if execute`** is in the manifest of a build and not in that of a
  parse. The names a node's code calls therefore count beside the ones dbt recorded.
- **A chain that loads parses the project first**, in a step named `dbt compare`. A hook's
  macros and the overrides are known only once dbt has parsed, and the run must stop before
  it loads. This costs such a chain one more parse. With `skip_load` the `dbt select` step
  is early enough.
- **A run that refuses there marks its step failed**, so the policy tag check does not take
  it for a build that left no record.
- **A run that built nothing leaves every row's tags as they were.** Its `dbt select` step
  recorded an empty `building` and its build passed, so the tag check needs no other record
  of it. One that failed, was stopped or never said what it would build still locks, with
  two exceptions: a run at the same commit that named some models leaves only those in
  doubt, and a saved target's run that ended before it wrote down what it would build
  never started dbt.
- **Seeds have no size limit** in a run's dbt steps. dbt compares one over 1 MiB by its path
  alone.
- **The select step runs before every build**, a whole one too, so a killed run always says
  what it was building. A benchmark has no use for it.
- **A run dbt stopped before its first node**, such as on a parse error, changes nothing.

## D2. The run never chooses a full rebuild

When there is no baseline, or it cannot be read, or D1 rule 5 applies, or an override of one
of dbt's own macros changed, a `state:` run stops before it loads or builds anything. It
says why in one line, with the macro's name, and prints the command that builds everything. The fallback that built everything instead is removed.

A project's first run after upgrading to this version has no per-node baseline. The last
full or `state:modified+` run counts as one, as it does today, so a project whose last
chain was a full one notices nothing.

## D3. Incremental models whose SQL changed

dbt runs such a model with its new code and leaves its old rows as they are. The same goes
for one that reads something that changed. The run names each one that already has rows and
prints the command that rebuilds it with what is downstream of it. It does
not rebuild by itself.

## D4. Synced marts join the selection

A mart a sync sends has to be built by every run that publishes it. Today a partial run
without it refuses after dbt has finished. The run adds such marts to the selection
itself, and says so.

An `exclude` that names such a mart is still refused, now before dbt builds anything: the
two contradict each other, and the run does not pick one.

## D5. A changed pipeline is found without git

The images hold no git history. Each load records a digest of the package's files beside
its result. A package is changed when its files' digest differs from the one its last
passed load recorded. Record types work the same way.

A chain takes the pipelines to load by name. The rule that `skip_load` needs a complete
last load then holds per source: each source's own last load must have passed. Since 24
December 2026 the job `load` takes them (`sources`), and the rule holds per source after
one whole load; the chain does not take them yet.

## D6. A scheduled chain builds what got new rows

A scheduled chain loads every source. It then builds the changed models, and what is
downstream of the tables that received rows. Two kinds of model are always built too:

- A model whose code, or whose macros' code, reads the clock (`current_date`, `now()`,
  `run_started_at`), since its result changes without new rows.
- The synced marts (D4).

A source that loads the same rows again counts as new: the runner does not compare them.

## D7. The policy tag check

The check covers the whole project whenever models, tags or the core changed. It is never
narrowed to the selection, since a tag can reach a model nothing else changed. Reusing
the traces of unchanged models is a later step, because it needs a place no dbt or dlt
step can write.

Known gap: a tag declared for the first time in the same change that hashes the column
leaves the old rows of an incremental model readable until a chain with `full_refresh`.

## D8. How it starts

- `mb` gets one command for a person or an agent: run what changed, named models, or one
  pipeline and everything downstream of it, with `--dry-run` and `--json`. No
  hand-written JSON.
- The jobs worker already queues one catalog sync for each new image. It queues the run
  above instead when models or pipelines changed, so no deploy script has to know what
  changed.
- A deploy that changes no model keeps freshness times, model previews and
  `mb ops explain`. They compare the served build's commit with the deployed one today,
  and go missing.
- `mb build` builds only the images whose files changed. Every container still reports
  the deployed commit.

## Order of work

1. D1 to D4: the per-node baseline, in `jobs/transform.py` and `artifacts.py`.
2. D5 and D6: loads by source.
3. D8: the command, the queued run and the catalog-only deploy.
4. D7's trace reuse and skipping `docs generate`, after a security review of the store.
5. `mb build` and unchanged images.

## When this stops being right

- A warehouse gets partial builds whose marts are not restored before a build. They then
  follow the rule for other nodes. BigQuery's are: each run starts from copies of the
  served run's marts (`2026-12-23-build-in-cloud-serve-duckdb.md`, D10).
- dbt compares `vars` itself, or keeps per-node state of its own.
