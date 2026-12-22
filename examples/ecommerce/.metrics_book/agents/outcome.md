# From an outcome to working numbers

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you start work on a request that names an outcome (a question, numbers, breakdowns, a period), or plan what each layer needs.

### From an outcome to working numbers

A request usually names an outcome: "which channels bring customers who come
back". Ask the person only what the terms, the template and the existing
metrics do not answer, in business words, offering the likely answer with an
example: what counts, which date a number belongs to, which currency and
whether with VAT, who may see it, how fresh it must be. Decide the rest by
the standards: the layer, the grain, the names, the keys, the tests.

1. Restate the outcome: the question, the numbers, the breakdowns, the period.
2. Search what exists and reuse it: metrics, terms, datasets, marts, sources
   and template items.
3. Work out what each layer is missing, from the source up to the report.
4. Confirm the plan in plain words: what a row means and which numbers will
   appear, with an example.
5. Build from the bottom, one layer at a time, each to its standard.
6. Prove the numbers: `mb check`, and a test that a new metric's total over a
   known period equals the same total from raw data minus the exclusions its
   description names. A change to an existing model that must keep its
   numbers: `mb marts build --out <folder>` before and after it, then
   `mb marts compare <before> <after> --json`. Name each column made at load,
   such as a key built from dlt's `_dlt_id`, with `--regenerated`.
7. Report back in business words: what can be seen now, where, by whom, and
   what was decided on the way.
