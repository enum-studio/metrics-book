# Composable metric sections and an impact tree

Status: idea, from Martin on 14 November 2026. Not specced.

Let each project choose the sections a metric description has, with the guidance agents follow when they curate. Then add an Impact section whose links build a tree from every metric back to one root metric, such as contribution profit.

## The idea

Today every metric description has three fixed sections: Definition, When to use and Formula. A project could instead say which sections it wants. For example:

- **Decisions:** the business decisions this metric informs.
- **Actions:** what to do when the value rises, and what to do when it falls.
- **Impact:** the metrics this metric drives.

Impact links form a dependency tree that leads back to the project's most important metric, which everything else sits upstream of. An agent asked "why did contribution profit fall?" can then walk the tree down, and at each step read the Actions for the direction the metric moved.

## What exists to build on

- The sections are one constant: `METRIC_LINES = ("Definition", "When to use", "Formula")` in `apps/cli/src/metrics_book/semantic_rules/rules.py`. The `metric_contract` check enforces them.
- `[[metric_name]]` links are already parsed and checked, and Formula must link every metric it references.
- Every metric carries a `direction` tag, so the stack knows whether a rise is good or bad.
- The ecommerce template's natural root is `total_expected_contribution_profit_excl_vat`.

## A first shape

1. **The project owns the section list.** A project file, for example `semantic/sections.yml`, names each section, whether it is required, its kind and the guidance agents follow. The core ships today's three sections as the default, so existing projects keep passing. `mb check` reads the file instead of the constant. The guidance is generated into the project's managed `AGENTS.md` block and the `define-metric` skill.
2. **Sections have kinds.**
   - `prose`, for example Decisions.
   - `by_direction`, for example Actions, with "If it rises:" and "If it falls:" lines. The check can require both. The `direction` tag says which one is the warning.
   - `metric_links`, for example Impact. Each line is a `[[metric]]` link. The check proves every target exists and that there is no cycle.
3. **The root is declared.** The check refuses a metric with no path to the root, and its suggestion names a likely parent.
4. **Two kinds of edge stay apart.** A Formula link is arithmetic and the numbers prove it. An Impact link is a claim. The catalog, the web app and MCP show which is which, so an agent never reads a claim as arithmetic.
5. **Where it pays off.** MCP returns the tree and each metric's Actions. The web app draws the tree on the metric page.

## Open questions

- Does anfra's AML already have a metadata field that could hold Impact links, instead of parsed markdown? Check the pinned anfra first.
- The ecommerce template has 115 metrics. Impact needs a correct parent for each. Should Decisions and Actions be optional, given that invented actions are worse than none?
- The project format changes. Before the first release it changes in place; after it, it needs an `mb upgrade` migration (rule 16).
- It touches semantic rules, skills, the template, the catalog, MCP and the web app, so it is its own spec, not a change to a running phase.
