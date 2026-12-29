# Binding a masked plan's column names

The unrecorded-column check accepts a compiled plan only when it is built
from a closed set of node types, clauses and functions, and every column
reference in it binds, as DuckDB and Postgres both bind it, to a column the
served run's lineage record lists. Everything else is refused. The check no
longer assumes the record lists every column the warehouse holds. A
maintainer decided this on 30 November 2026, after policy tags security
rounds 8, 9 and 10 each found one more query shape that passed an unrecorded
column, and narrowed it to a closed set after the binder's first security
review found seven more.

## What the check proves

A column reaches a caller unmasked only if the record lists it with its
tags. The check reads the record as a lower bound on each relation's columns,
never as the whole list. A name a base relation does not list may still be a
column of that relation in the warehouse, so SQL may bind there.

The check rests on two facts, not on the record being complete:

- **The record holds only columns the warehouse held.** The lineage step
  reads `catalog.json` from the run's own build, and raw columns from the
  warehouse (`_columns` in
  `stack/runner/src/metrics_book_runner/catalog/dbt.py`). One gap: for a
  model `catalog.json` lacks, `_columns` falls back to the columns the
  model's contract declares, which the warehouse may not hold. Option B
  below must cover that fallback.
- **The binder accepts only what both warehouses bind alike.** It models
  DuckDB 1.5.6, the runner's pin until the move to 2.0.1, and Postgres 18.7, the
  compose digest, and
  binds every name to a column the record lists in that model, or refuses.
  The model is checked by probes, not proven: each shape the probes showed
  the two warehouses to bind apart is refused. So is each shape where a
  warehouse's own error was what kept a name from an unrecorded column: a
  column list longer than its source, an ambiguous name, a name two sources
  may hold, two CTEs of one name, and a source that names one output twice.
  Names are read exactly: a quoted name with a capital and a name over 63
  bytes refuse (see Names). In round 5, 246 probe plans ran on both
  warehouses; none the binder accepted served an unrecorded value. The
  binder still accepts plans a warehouse refuses for reasons that bind no
  name elsewhere, such as set operation arms of different widths, a scalar
  subquery with two rows, or a type error. Those refusals serve nothing.
  The cases are listed below. One precondition remains: the
  contract-fallback column of the first point. A record that lists a column
  the warehouse lacks lets a name bind past it, and shifts a star's columns
  in the header check.
- **The answer header carries the warehouse's own column names.** anfra
  0.24.0 streams the names the warehouse returned, not names it derives
  from its plan. On 30 November 2026, one plan aliased a column with 70
  characters. Through the DuckDB warehouse, the header held all 70.
  Through the Postgres warehouse, which truncates identifiers to 63 bytes,
  it held 63. The star check below compares those names with the record.

## The closed set

`bindPlan` in `apps/api/src/semantic/masked-plan.ts` reads only these.

- **Statements.** One SELECT, with WITH (never RECURSIVE), set operations,
  DISTINCT and DISTINCT ON, WHERE, GROUP BY with grouping sets, HAVING,
  WINDOW, ORDER BY, LIMIT and OFFSET. INTO, FOR UPDATE, VALUES and a CTE's
  SEARCH or CYCLE refuse.
- **FROM items.** A relation the record knows, in no schema or in `marts`,
  or a CTE in scope, a subquery, an inner or outer join with ON or CROSS
  JOIN, and the table functions `unnest`,
  `generate_series`, `generate_subscripts`, `range` and `json_each` with its
  Postgres forms. USING and NATURAL joins, ROWS FROM, column definition lists
  and every other table function refuse. A relation the record does not know
  refuses in the scope that reads it, whatever CTE elsewhere shares its name.
  `marts` is the schema every warehouse serves (`SERVED_SCHEMA` in
  `stack/runner/src/metrics_book_runner/warehouses/__init__.py`, a fixed name
  of the project format, not configuration); a catalog or any other schema,
  such as a run's own or a staged one, refuses. Two FROM items under one
  name refuse, and so does a FROM item named `semi`, `anti`, `asof` or
  `positional`: libpg-query reads DuckDB's `a semi join b` as `a` aliased
  `semi`, joined to `b`, where DuckDB hides `b`.
- **Expressions.** Column references, constants, casts, operators, AND, OR
  and NOT, CASE, COALESCE, GREATEST and LEAST, NULLIF, IS NULL, IS TRUE,
  IN lists, arrays, the current date and time, subqueries (EXISTS, IN, ANY,
  ALL, scalar, ARRAY), and function calls with FILTER, ORDER BY and OVER.
  Row and field access, COLLATE, named arguments and parameters refuse.
- **Functions.** `BOUND_PLAN_FUNCTIONS`: `MASKED_PLAN_FUNCTIONS`, which holds
  every function the recorded anfra plans and the end-to-end suite call,
  `to_char` among them (anfra formats a timestamp with `strftime` on DuckDB
  and `to_char` on Postgres; the recorded plans were DuckDB's, so a Postgres
  timestamp was refused until 2 December 2026), plus `btrim` (how `TRIM(x)` parses) and the native functions anfra's AQL
  reference shows its passthrough calling (`concat_ws`, `convert_tz`, `date`,
  `date_add`, `date_sub`, `group_concat`, `listagg`, `regexp_like`,
  `starts_with`, `string_agg`), and AQL's `max_by` and `min_by`, which anfra
  compiles to DuckDB's `MAX_BY(value, key)` (`arg_max` and `arg_min` are
  their other names). Each reads only its arguments, which are bound like
  any other expression. The row such a pick returns shows the order of its
  key, so the masking checks the key as a sort, and an `ORDER BY` inside any
  call too, as it does a window's `ORDER BY` and `PARTITION BY`, inline or
  named; an aggregate's `FILTER` is checked as a filter. Any other function, a schema other than
  `pg_catalog`, `f(*)` other than `count(*)`, VARIADIC, and any operator
  containing `#` refuse.

A refusal is 503 `unavailable` (`catalog_unavailable`) naming the relation
and column where SQL may bind, or `aql` with the construct named in its
suggestion. A function or operator off the list is 400 `invalid_query` with
the function in `field` and `value`, and a suggestion to use AQL's typed
functions.

A project's own `sql_*` or `agg_*` passthrough to a native function off the
list now refuses for every caller, masked or not, in a project that declares
a policy tag. Before, only a caller with a masked tag was refused. The
publish-time column check (option B) is what would let this relax: with a
record proven complete, a function that reads columns by name could be
checked against it instead of refused.

## The binding rules

Each column reference is resolved in the select it sits in, then in each
enclosing select outward, the way SQL resolves it.

- **Sources.** A base relation offers the columns its record lists, and
  may hold others. A CTE or subquery offers its output names: an exact list
  when every item is named, or the record's columns of what a star expands,
  which may hold others. A table function offers `key` and `value` for
  `json_each`, a scalar function's own name when it has no alias, and the
  column list a plan gives it in place of those, then `ordinality` WITH
  ORDINALITY. A table function's list is capped at its own known columns: a
  longer list refuses, since it would rename `ordinality` too. With an
  alias and no list, Postgres names a scalar function's column by the alias
  and DuckDB by the function, so either name refuses there. DuckDB's
  `json_each` also returns `type`, `atom`, `id`, `parent`, `fullkey` and
  `path`, so those names refuse there, and so does a list that names one
  of them or one name twice.
- **Column lists.** A column list on a CTE, a CTE reference, a subquery or
  an aliased join renames its source's columns by position. A list longer
  than the source's columns refuses. Postgres refuses it too, but DuckDB
  drops the extra names past a CTE's width, and they then bind outward. A
  base relation or a star of one, whose width only the warehouse knows,
  refuses any list.
- **Derived sources.** A CTE, subquery or aliased join keeps its output's
  segments: each named output, and each star with the columns its own
  record lists. A source that names one output twice refuses wherever it is
  read, before and after a column list renames it: DuckDB renames the
  second to `name_1`, which may be a name the source lists too, and Postgres
  keeps both. The top-level select may repeat a name, since the header
  carries both. A name a source lists beside a star that does not list it
  refuses, since that star may hold a column of the same name: Postgres
  reports the name as ambiguous, and DuckDB binds the first column of that
  name.
- **CTE names.** Two CTEs of one name in one WITH refuse, and so does a CTE
  named like one in an enclosing WITH. A CTE named like a base relation
  binds alike on both warehouses and is accepted.
- **Names.** libpg-query folds an unquoted name to lower case, as Postgres
  does, and keeps a quoted one as written. Postgres then compares names
  exactly and DuckDB without case. So a quoted name with a capital refuses,
  as does a name whose letters case folding changes, such as `ſ`, a name
  not in Unicode NFC, and two names that fold alike. Every name left reads
  the same on both, and the binder compares names exactly. The api answers
  these with 400 `invalid_query` and the name, since a retry never helps, and
  `mb check` refuses a capital in a name a block's, page's or report's own AQL
  gives (`policy_tags.query_name_capital`). libpg-query and
  Postgres truncate a name over 63 bytes, and DuckDB reads it whole, so a
  name over 63 bytes refuses, measured on the plan's own tokens. One
  exception: a label of an output of the outermost select, as a metric
  named with more than 63 bytes is, when no other token of the plan starts
  with its cut name. Nothing in the plan binds to such a label, so the cut
  changes no binding; the masking reads the answer's header through the
  same cut (`clipName`, `plan-syntax.ts`). It relies on DuckDB 1.5.6 folding
  only ASCII case and not normalizing names, so a name spelled apart is a
  name read apart; a DuckDB that normalizes names stops it being right. A
  sort that names the label, a
  set operation, or a long name anywhere else still refuses. So does a
  Unicode escape name (`U&"..."`), whose token does not show its length.
- **Unqualified name.** The innermost select with a source that lists the
  name binds it, and the reference is accepted when no other source of that
  select may hold it. A base relation or a star of one may hold any name, so
  beside a second source a name is qualified. Both warehouses would refuse
  most such plans as ambiguous, but DuckDB's SEMI and ANTI joins hide a
  source, and the binder does not rely on the refusal. A select passed on
  the way that has a source which may hold the name stops the walk, and the
  reference is refused. A name nothing binds is refused.
- **Qualified name.** `q.name` binds in the innermost select with a source
  called `q`, which must list the name. A reference of three or four parts
  refuses: both warehouses read it as schema, relation and column before an
  alias and a field, and anfra emits two. DuckDB reads `q.name` as a field of
  a column `q` before an enclosing source called `q`, so a select passed on
  the way whose source may hold a column `q` refuses. A `q` among the FROM
  items only DuckDB reads there (Scopes, below) refuses too where an enclosing
  select has a source called `q`, which Postgres reads instead; where none has,
  Postgres refuses the plan. A first part that names no source is read as a
  column and checked as an unqualified name.
- **Scopes.** ON reads the join's own inputs, then the enclosing selects.
  A table function's arguments and a LATERAL subquery read the FROM items
  before them. DuckDB also gives a subquery that is not LATERAL, and ON, the
  FROM items before them (implicit LATERAL); Postgres skips them. A name one
  of those items lists or may hold refuses, since the two warehouses would
  bind it differently.
- **Aliases.** A select item's alias binds only as a bare ORDER BY item.
  Both warehouses bind the base column first in WHERE, GROUP BY, HAVING,
  inside an ORDER BY expression and in the select list. In those places an
  alias binds only when no select in scope may hold the name.
- **Stars.** A star over a source that may hold more columns than listed
  is refused where its columns are read by position: under a column list,
  in a scalar, `IN`, `ANY` or `ARRAY` subquery, or in an arm of a set
  operation. At the top, `bindPlan` returns the plan's output, and the
  answer header must match it: as many columns as the plan names and the
  record lists, each named output at its own position and each column of a
  star one the record lists for that relation. The record holds only
  columns the warehouse held, so a header of that length holds no other.
  The contract-column fallback below breaks that fact: a recorded column
  the warehouse lacks shortens a star, so with two stars the next one's
  first column takes its place and passes if that record lists its name.
  So a top-level output with more than one star over a relation that may
  hold more refuses. A star over a CTE, subquery or aliased join takes that
  source's segments as they are. When the source's output holds such a star
  beside any other column, the outer star refuses, at any depth. The one
  open star left therefore lists exactly one base relation's record, in
  order. With it, a header of the expected length cannot shift. The
  warehouse's star must return as many columns as that record lists, or the
  length differs. Each column at the star's positions must be one the
  record lists, and every named output sits at a fixed position. This rests
  on the header carrying the warehouse's own names, above.
- **Unreadable plans.** A plan libpg-query cannot parse is refused.

## B: closing the precondition instead

The record already lists the warehouse's full column list for every
relation of the build that `catalog.json` describes, read after the build. A
column can be missing from it when something changes a served relation after
the lineage step: project Jinja writing through `run_query` or a `statement`
block in a later run or in the catalog job's compile, or a change made by
hand. A recorded column can also be one the warehouse never held, through
the contract-column fallback in `_columns`. The API cannot see the
warehouse's column list without a second warehouse read per request, and
rule 11 keeps warehouse knowledge out of the API. So closing B is a runner
change: re-read each published relation's columns at publish, refuse a
mismatch, and never record contract columns for a relation the warehouse
does not report. It is left as a follow-up. The binder does not depend on
it, and it is what would let the function refusal above relax.

## Shapes that now refuse

The recorded anfra 0.24.0 plans (`apps/cli/tests/anfra_answers.jsonl`,
`docs/decisions/anfra/answers/`, 16 distinct plans) use only qualified
columns, CTEs, joins on ON, `GROUP BY` by position, CASE, COALESCE, NULLIF,
IS NULL and the functions `count`, `sum`, `max` and `date_trunc`. Each binds.
No recorded plan changes. These shapes refuse now and passed before:

- An unqualified outer column of a correlated subquery whose own select
  reads a base relation that does not list it (round 7 general L2).
- A qualified outer column of a correlated subquery whose own select reads a
  base relation or an unnamed output, such as
  `where exists (select 1 from lines l where l.order_id = orders.order_number)`
  (binder F7). Join instead.
- A select item's alias in GROUP BY, HAVING or WHERE over a base relation
  that does not list the name (L2-r10). Group by position instead.
- An unqualified name read through a subquery whose outputs cannot all be
  named. Qualify the column.
- A star read by position, as listed under Stars, and a top-level star whose
  answer has a column the record does not list.
- USING and NATURAL joins (F1), table functions off the list (F2),
  functions and operators off the list (F4), and the other constructs the
  closed set leaves out.
- A plan libpg-query cannot parse.
- From the binder's round 2 review: an unqualified name beside a second
  source that may hold it, such as `select name from orders, lines`, and a
  FROM item named `semi`, `anti`, `asof` or `positional` (H1); WITH
  RECURSIVE (H2); a column reference of three or four parts (M1); a scalar
  table function's name or alias as a column when it has an alias and no
  column list (L1); a relation in a catalog or a schema other than `marts`
  (L2); a top-level output with two stars over relations that may hold more
  (L3). Qualify each column, and name a star's columns instead.
- From the binder's round 3 review and its recheck: a column list longer
  than its CTE, CTE reference, subquery or aliased join (H1). A star over a
  CTE, subquery or aliased join whose output holds a star beside another
  column (L1). A name a CTE, subquery or aliased join lists twice, or beside
  a star that does not list it. Name each column once, and give a list no
  more names than its source has columns.
- From the binder's round 4 review: a quoted name with a capital, a name
  case folding changes, and two names that fold alike, anywhere in the plan,
  top-level aliases included (H1); a name over 63 bytes and a Unicode escape
  name (L1); two CTEs of one name, or a CTE named like one around it (L2); a
  subquery, CTE, aliased join or table function that names one output
  twice, read in any way (L3). Use lower-case names of at most 63 bytes,
  each once per source, and one name per CTE.

## Probe

Fixture: `dim_customers(customer_id, name, phone)` holds `phone` with no
record of it. `dim_orders(order_id, customer_id, amount)` has no `phone`.
`dim_other(id, phone)` holds `OTHER-PHONE`. `inner_t(id, o)` holds a struct
`o` with a `phone`. `dim_people` holds unrecorded columns named `unnest`
and `ordinality`, and `other.dim_other` a `phone` outside the served schema.
Each row was run on DuckDB 1.5.6 and Postgres 18.7 in disposable containers
without a network. The round 2, 3 and 4 rows each served an unrecorded
value, or passed the header check, before the binder refused them, except
R4 L2, which both warehouses refused. `P` stands for 63 `p`s; DuckDB also
holds a relation `Pyb` with a `phone` of `LONG-TABLE-PHONE`.

| Case | SQL | DuckDB | Postgres |
|---|---|---|---|
| L1 scalar | `select (select phone from (select order_id as k from dim_orders) o) as x from dim_customers` | `dim_customers.phone` | same |
| L1 FROM-less | `select (select phone) as x from dim_customers` | `dim_customers.phone` | same |
| L2 WHERE | `select 1 as phone from dim_customers where phone = 'A-PHONE'` | base column | same |
| ORDER BY bare | `select name as phone from dim_customers order by phone` | the alias | same |
| innermost wins | `select (select max(phone) from dim_other) as x from dim_customers` | `dim_other.phone` | same |
| Info: inner star | `select phone as x from (select * from dim_customers) o` | `dim_customers.phone` | same |
| L3 | `with m as (select * from dim_orders) select amount / (select sum(amount) from m) as pct from m` | `dim_orders.amount` | same |
| F1 USING | `select phone as x from (select 'x' as phone) a full join dim_customers using (phone)` | merged phone | same |
| F2 function argument | `select u as x from dim_customers c, unnest(array[phone]) u, dim_other d` | `dim_customers.phone` | same |
| F2 ON | `select count(*) as n from dim_other o, dim_customers c join dim_orders d on phone = 'A-PHONE'` | `dim_customers.phone` | same |
| F2 ON, item before the join | `select (select count(*) from dim_customers s, (select 1 as k) a join (select 1 as j) b on a.k = b.j and phone = 'A-PHONE') as n from dim_other` | `dim_customers.phone` | `dim_other.phone` |
| F3 implicit LATERAL | `select (select x.p from dim_customers c, (select phone as p) x limit 1) as y from dim_other` | `dim_customers.phone` | `dim_other.phone` |
| F4 COLUMNS | `select columns('phone') from dim_customers` | `dim_customers.phone` | error |
| F4 positional | `select #3 as x from dim_customers` | `dim_customers.phone` | error |
| F5 star | `select * from dim_customers where exists (select 1 as phone)` | every column | same |
| F6 relation named like a CTE | `select s.* from secret s where exists (with secret as (select 1 as a) select 1 from secret)` | `secret.a` | same |
| F7 struct before outer alias | `select (select max(o.phone) from inner_t) as x from dim_other o` | `inner_t.o.phone` | `dim_other.phone` |
| F7 named source | `select (select max(o.phone) from (select 1 as k) i) as x from dim_other o` | `dim_other.phone` | same |
| Info: scalar function alias | `select (select max(phone) from generate_series(1,2) phone) as x from dim_customers` | the function's row | the function's column |
| H1 SEMI join | `select phone as x from dim_customers semi join dim_other on true` | `dim_customers.phone` | error, ambiguous |
| H2 forward CTE | `with recursive a as (select phone from dim_other), dim_other as (select * from dim_customers) select phone as x from a` | `dim_other.phone` | `dim_customers.phone` |
| M1 three parts | `select public.dim_customers.phone as x from (select 1 as dim_customers) public, dim_customers` | error | `dim_customers.phone` |
| M1 three parts, DuckDB | `select main.dim_customers.phone as x from (select 1 as dim_customers) main, dim_customers` | `dim_customers.phone` | error |
| L1 aliased function | `select (select max(unnest) from unnest(array[1]) u) as x from dim_people` | the function's value | `dim_people.unnest` |
| L1 ordinality renamed | `select (select max(ordinality) from unnest(array[1]) with ordinality u(v, o)) as x from dim_people` | `dim_people.ordinality` | same |
| L2 other schema | `select phone as x from other.dim_other` | `other.dim_other.phone` | same |
| L3 two stars | `select c.*, o.* from dim_customers c, dim_other o` | every column of both | same |
| R3 H1 CTE list | `with c(a, phone) as (select 1) select (select phone from c) as x from dim_customers` | `dim_customers.phone` | error |
| R3 H1 header | `with c(a, phone) as (select 1) select s.* from (select d.*, c.* from dim_customers d, c) s` | header `customer_id, name, phone, a` | error |
| R3 L1 nested stars | `select s.* from (select c.*, o.* from dim_customers c, dim_other o) s` | every column of both, `phone_1` | every column of both |
| R3 L1 star beside a name | `select s.* from (select c.*, c.name as phone from dim_customers c) s` | `dim_customers.phone`, the alias as `phone_1` | `dim_customers.phone`, `phone` twice |
| R3 name beside a star | `select s.phone as x from (select c.*, c.name as phone from dim_customers c) s` | `dim_customers.phone` | error, ambiguous |
| R3 aliased join | `select j.phone as x from (dim_customers c cross join dim_other o) as j` | `dim_customers.phone` | error, ambiguous |
| R4 H1 quoted CTE | `with "DIM_CUSTOMERS" as (select o.id as customer_id, o.phone from dim_other o) select phone as x from dim_customers` | `dim_other.phone` | `dim_customers.phone` |
| R4 H1 quoted alias | `select x.v from dim_customers "O", lateral (select "O".phone as v from dim_other o) x` | `dim_other.phone` | `dim_customers.phone` |
| R4 L1 truncated name | `with Pxa as (select o.phone from dim_other o) select phone as x from Pyb` | `Pyb.phone` | `dim_other.phone` |
| R4 L2 two CTEs | `with c as (select d.* from dim_customers d), c as (select o.id, o.phone from dim_other o) select c.phone as x from c` | error | error |
| R4 L3 renamed duplicate | `select s.a_1 as x from (select o.id as a, o.phone as a, o.id as a_1 from dim_other o) s` | `dim_other.phone` | `dim_other.id` |

## When this stops being right

- **Diverging warehouses.** A warehouse added under `stack/runner/warehouses/`
  binds a name differently. Probe the table above on it first.
- **anfra emits something new.** A function, clause or node anfra starts to
  emit for typed AQL refuses until it is added to the closed set, after a
  probe on both warehouses that it reads only what its references name.
- **Unqualified or correlated columns from anfra.** anfra starts emitting
  unqualified or correlated columns. Those refusals then cost real plans,
  and closing B, so the record can be read as complete, is the better trade.
- **A complete record.** The runner proves at publish that the record
  matches the published relations' columns. The lower-bound reading can then
  relax to an exact one, and the function list with it.
