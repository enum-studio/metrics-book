# packages/parts

The parts of the screen a project may choose, as data
(docs/specs/2026-12-23-parts-and-templates.md). One part has two files:

- `<part>.yml`: its settings, templates, what the host draws outside it and its
  rules. Each rule names what checks it, and one the contract checks names its
  test. `preview` is `mb shell preview`, whose findings carry the rule's id as their
  code, and `nobody` marks advice only a person can judge.
- `<part>.schema.json`: the object every template of the part draws.

`nav` is the first. The web app's `src/shell/nav-contract/` makes the object, and
its `schema.test.ts` holds the types, the schema and the rules to each other. `mb`
ships copies of both files (`sync_assets.py`): `mb check` and `mb shell parts`
read the settings and templates, and `mb help parts nav` is written from them.
