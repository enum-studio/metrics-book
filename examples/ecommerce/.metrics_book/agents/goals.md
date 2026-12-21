# Goals

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you change a goal plan under `goals/` or read goals.

### Goals

Change the company plan in git at `goals/<year>.yml`, or a team's plan at
`goals/<year>/<team>.yml`. A team is a snake_case access role referenced in
`access/policies/` or `shell.yml` groups' `teams`. Team plans use the same
rules and may start at any node of `metric_tree.yml`. The project's tree is
`semantic/metric_tree.yml`; each `metric_tree.yml` below `semantic/metric_tree/`,
such as a template's, adds to it. One anywhere else passes `mb check` but does
not reach the server. A plan is a view;
access is decided per metric. Use `mb goals show --plan marketing` to choose
a team plan. Each plan's keys are `title`,
`objective`, `root`, `show`, `guardrails`, `levels`, `vs_last_year` and optional
`status`. `show` maps each shown parent to descendants in `metric_tree.yml`;
start with the root's children. Every shown metric and guardrail has one target:
its budget, a level, or an additive change on last year (`0.10` means +10%).
Each needs its own non-neutral `direction:` tag.
Keep restricted figures out of `title` and `objective`: every person sees a
plan's title and objective, and every team plan's title, whatever they may read.
Read it with
`mb goals show --period 2026-Q4 --json` or MCP `get_goals`.
Each goal and split row carries `gap`, so far minus target to date in the
metric's own unit (points for a rate), beside `pace`. A small market's miss
reads best as the gap: 5 sales short is clear where 60% of target is not. The
Goals page switches between the two with "Absolute gap" and "Percent gap" and
keeps the choice in the address as `gap=absolute|percent`; the plan's optional
`target_gap: absolute|percent` (default percent) is where it opens, and
`mb goals show --gap absolute` prints the gap instead of the pace.
Every number column sorts. On the page a click on So far, Target to date,
Progress, Landing or Goal orders each level's rows (sibling goals among
themselves, the rows of an opened split among themselves; a parent keeps its
children) and a second click reverses; the choice is in the address as
`sort=so_far|target|progress|landing|name` with `direction=asc|desc`. Progress
sorts by what the gap switch shows. A level that mixes units (a count beside a
rate) keeps the plan's order for So far, Target and Landing; Progress as a
percent and the name always sort. Rows with no value come last. The plan's
optional `split_sort: name|so_far|gap` is the order a split opens in (`gap`
puts the market furthest behind its target first); without it the order stays.
`mb goals show --sort so_far|target|progress|landing|name [--desc]` and
`get_goals` `sort`, `direction`, `gap` order the same rows the same way, and
the answer's `sort` says what was applied.
Open a split with `--split total_net_sales_excl_vat=country` (MCP uses
`split: ["total_net_sales_excl_vat:country"]`). Both read the same governed
numbers as the Goals page and omit metrics you cannot read.
Each goal names its metric's owner when you may read the metric. The Goals
page and `mb goals show` give the owner's email, name and title; MCP
`get_goals` and other OAuth clients give the name and title only.

`mb check` refuses `goals.not_connected`, `goals.shown_twice`,
`goals.not_in_tree`, `goals.unknown_metric`, `goals.no_target`,
`goals.two_targets`, `goals.level_on_budget`, `goals.not_additive`,
`goals.target_not_shown`, `goals.no_direction`, `goals.invalid_change`,
`goals.status_thresholds`, `goals.target_gap`, `goals.split_sort`,
`goals.year_invalid`,
`goals.invalid_team`, `goals.unknown_team` and `goals.invalid`.
Each refusal names the YAML field and a fix. Unknown keys are refused.

The sidebar shows the Goals page where `shell.yml` lists `{app: goals}` in
a group, as the template does after `management/overview`. The entry shows
only while a goal plan is deployed; without a `goals/` plan file it is left
out, so no empty link appears.

Status defaults to `{at_risk: 0.98, off_track: 0.93,
band: {on_track: 0.03, at_risk: 0.08}}`. Higher is better is on track at pace
at least `at_risk`, at risk at pace at least `off_track`, otherwise off track.
Lower is better mirrors those at `2 - at_risk` and `2 - off_track`, using <=.
In band uses
`abs(pace - 1)` <= `band.on_track`, then <= `band.at_risk`. Equality stays in
the better status. Every threshold is in (0, 1), `off_track < at_risk` and
`band.on_track < band.at_risk`. Omitted keys keep their defaults.
