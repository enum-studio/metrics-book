# Links name a resource and resolve where they leave

A project can turn the web app's sections off in `shell.yml` and name, per link
kind, an https template its own frontend serves instead. Every link the stack
sends then has to follow that choice, and an email or Slack message must never
carry a link the project did not declare. Spec:
[the headless contract, D5](../specs/2026-12-09-headless-contract.md).

## Decision

- **One resolver.** `apps/api/src/services/links.ts` turns a kind and key into
  our screen path while the kind's section is served, the project's template
  while it is off, and `null` when the template is `null` or absent. Each
  placeholder is percent-encoded as one path segment (`.` and `..` too), and
  `{path}` segment by segment. A template that is not an absolute https URL
  with exactly the kind's placeholders gives `null` and is logged once;
  `mb check` already refuses it (`shell.link_not_https`,
  `shell.link_placeholder`).
- **Beside every link, its target.** An answer that carries `link` also
  carries `link_target: {kind, key}`, so a custom frontend can build its own
  link. `kind` is a link kind from `LINK_KINDS` or `inbox`; `key` holds the
  kind's placeholders, such as `{dataset, name}` for a metric. `link` is
  nullable wherever a section can be off.
- **The database stores the core's own path.** `notification.link` keeps the
  relative path its check constraint allows (`/catalog/metrics/<dataset>/<name>`
  or `/questions/<id>`), and delivery release falls back to `/inbox`. That path
  is the stored identity of the resource, not an outgoing link, so no
  migration was needed and a `shell.yml` change applies to rows already
  written. The inbox read resolves each item's link when it lists it.
- **`/inbox` follows the inbox section.** It has no template: off means no
  link.
- **The notify lane resolves at send time, from the project root.**
  `notification_child.py` already loads the reviewed project at the root the
  dispatcher names, and `load_project` already reads and validates
  `shell.yml` there. The child reads `default_ui(load_shell(root).get("ui"))`,
  the function the page catalog compiles `shell.ui` with. No mount, network,
  secret or request field is added, so rule 10 and the B7 boundary in the
  threat model hold.
- **The lane sends only a link it can prove declared.** It parses each item's
  link into a kind and key with the strict patterns it used before: a metric's
  `[A-Za-z0-9_]+` segments, a question's lowercase UUID, `/inbox`. A malformed
  relative link still fails the batch (`notification_link`). An absolute https
  link is kept only when it fully matches a declared template of the item's
  kind with each placeholder replaced by that strict pattern; otherwise the
  item goes without a link. The lane then resolves the kind and key itself:
  the stack's base URL plus our path while the section is served, the
  template while it is off, nothing otherwise. A withheld item without a link
  says "The details are not included in this message." instead of "open
  Metrics Book to see it".
- **An alert message links to its alert.** One without numbers links to the
  metric, where its reader can ask for access. Release answers two stored forms:
  `/settings/alerts?alert=<rule>&period=<date>`, and the metric's path. The
  lane decodes and checks the rule name and the date, encodes the name again
  itself, and uses the alert while the `settings` section is served. While it
  is off, the message links to the metric by the rule above. There is no
  `alert` kind in `shell.yml`: a frontend that replaces our settings has no
  alert screen of ours to point at.
- **Every answer link goes through `linkTo`.** Questions, pins, saved items,
  Home and recents, team curation, reports, the page list and export, the
  query answer, My Metrics and the page Markdown all resolve the same way. A
  link that Markdown carries is written as a plain label when the result is
  `null`. The target is `link_target` in every answer, also where the link
  itself is named `href`. A data source, a catalog area
  and the book have no link kind: ours while their section is served, else
  `null`, and no target. A query answer's link is the dataset's address with
  the query on our screen and the dataset template alone when the section is
  off. A saved view's parameters ride on our page only.

## Why not the alternatives

- **Store the resolved URL.** A stored absolute URL would need a looser
  database check, would freeze the link at write time and would let a row
  carry a URL the lane cannot tie to a declaration.
- **Pass the templates in the lane's request.** The request would become a
  second source of what is declared, written by a less isolated process. The
  project root is the source the child already trusts for `stack.yml`.

## Stops being right

- When `notification.link` stores something other than a core path, such as
  a report or page path, the lane needs that kind's strict key pattern before
  it may link to it.
- When the notify child no longer loads the project root, for instance a lane
  that reads a compiled artefact instead, the templates must come from that
  artefact under the same validation.
- When a link kind takes a placeholder that is not one path segment, the
  encoding rule here needs a new case.
