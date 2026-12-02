# Resource labels

Martin asked on 29 November 2026 for standard organizing tags on a project's resources: marketing, sales, shopify, or whatever a team uses to group its work. Martin delegated the design that follows.

## The decision
Labels organize. They never decide access or masking. A project declares its labels once, and puts them on any resource in that resource's own file. The catalog, search, MCP, the CLI and the web find, filter and group by them.

The name is `labels`, as GitHub uses it. `tags` already means two access features in this repository: dataset tags that Cerbos reads, and column policy tags. A third meaning would mislead agents and people.

## Declaring
`labels.yml` at the project root.

```yaml
labels:
  shopify:
    description: Data that comes from or about the Shopify store.
    applies_when: Label pipelines, sources, models, metrics and reports built on Shopify data.
  marketing:
    description: Paid and owned marketing, campaigns and attribution.
    color: violet   # optional, one of the design system's label colours
```

- Each label needs `description` and `applies_when`, so an agent knows when to use it. `color` is optional.
- The names follow `^[a-z][a-z0-9_]{0,62}$`, with at most 200 labels.
- The ecommerce template ships labels (`sales`, `marketing`, `customers`, `inventory`, `operations`, `profit`, `returns`, `site`, `shopify`) as labelled template content (rule 9). Removing the template removes them and leaves a project that passes `mb check --all`.

## Where a label goes
Every resource carries `labels: [..]` in its own file, or the existing slot of its format.

| Resource | Where |
|---|---|
| dbt model, source, seed, snapshot | `config: {meta: {labels: [shopify]}}`, or `meta: {labels: [...]}` on the node |
| AML dataset, model, dimension, measure, metric | `@tag('label:shopify')` |
| Report | `labels:` in `_meta.yaml` for a report or a folder. A folder's labels apply to its reports. |
| Page, pipeline (dlt source), sync, alert rule, action, record type, term | a `labels:` key in its file |

**The AML form.** `label:<name>` passes today's spelling rule. A dataset's `label:` tags never reach Cerbos: the resource attributes the API sends to Cerbos leave out every `label:` tag except one whose lowercased text holds `sensitiv` or `restricted`, which stays and closes the dataset to `viewer` as its raw tag would (dropping it would open the dataset; `mb check` refuses such a label). A security test proves that a label never opens a dataset for `viewer` or `<domain>_viewer`. `docs/decisions/access.md` says so.

**`mb check`** refuses an undeclared label (code `labels.undeclared`, suggestion: the nearest declared label, or the `labels.yml` entry to add). It also refuses a label key in the wrong place.

## Reading them
- **Catalog.** Every catalog node carries `attrs.labels`. A report's folder labels are merged into it. Resources that are not catalog nodes (pages, syncs, alerts, actions, record types) return `labels` in their own API answers.
- **Search.** REST, MCP `search` and the web filter by `labels` (any of the given labels). The search text includes label names and descriptions, so "shopify" finds labelled resources.
- **API.** `GET /api/v1/labels` lists each label with its description, colour and a count per resource kind. `GET /api/v1/labels/{name}` lists the resources the caller may see, decided like every catalog read, so a hidden resource is not counted or named.
- **MCP.** The search tool's filter. `list_labels` for discovery, if an existing tool cannot carry it.
- **CLI.** `mb labels` lists them with counts. `mb labels show <label>` lists the resources. `mb labels apply <label> <resource>` and `mb labels remove <label> <resource>` edit the right file. All take `--dry-run` and `--json`.
- **Web.**
  - Label chips on each resource page.
  - A label filter in search.
  - A "Labels" overview in the catalog that groups resources by label, overview first, then drill in.
  - Phone layouts use cards.

## Left out
- Labels as access. A team that needs access by label splits the dataset or uses a domain.
- Nested labels.
- Labels that people add through the screen or MCP. Labels are definitions, so they change in git (rule 6).

## Stops being right
When a project needs labels managed outside git by non-technical users. Then labels become curation state, like team curation.
