# packages/parts

The parts of the screen a project may choose, as data
(docs/specs/2026-12-23-parts-and-templates.md). One part has two files:

- `<part>.yml`: its settings, templates, what the host draws outside it and its
  rules. Each rule names what checks it, and one the contract checks names its
  test. `planned: true` marks a check that is not built, and `nobody` marks advice
  only a person can judge.
- `<part>.schema.json`: the object every template of the part draws.

`nav` is the first. Nothing reads these files at run time yet: the web app's
`src/shell/nav-contract/` makes the object, and its `schema.test.ts` holds the
types, the schema and the rules to each other.
