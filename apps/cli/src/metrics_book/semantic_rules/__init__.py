"""The rules a semantic root is held to that anfra and the JSON schemas do not check.

`aml` reads the structure of the root's AML files, tags included, which `anfra show`
does not give (docs/decisions/semantic.md); `rules` holds the names, descriptions
and tags to docs/standards/naming.md. `terms` and `apps` check the term files
beside the root and the `_meta.yaml` files and reports under its `apps/`: the
schemas in metrics_book/schemas say the shape of those, and these rules say what
a schema cannot, such as a name against the dimensions or an app against the files.
"""
