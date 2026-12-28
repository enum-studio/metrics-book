"""Makes dlt read and write JSON with simplejson. Import it before dlt.

orjson is memory-unsafe on hostile input up to 3.13.0. dlt 1.34 asks for a fixed
fork, meteorjson, which it still calls orjson and which stores some values another
way. An install from PyPI or a project's own package can bring either in
(docs/decisions/dependencies.md).
dlt picks its library once, when `dlt.common.json` is first imported, so this
refuses where dlt was imported before it and picked another. The variable is put
back after that: a lane refuses to start with a variable its policy does not name.
"""

import os

__all__ = ["dlt"]

VARIABLE = "DLT_USE_JSON"

given = os.environ.get(VARIABLE)
os.environ[VARIABLE] = "simplejson"
try:
    import dlt
    from dlt.common.json import json as library
finally:
    if given is None:
        del os.environ[VARIABLE]
    else:
        os.environ[VARIABLE] = given

if library._impl_name != "simplejson":
    raise ImportError(
        "dlt was imported before metrics_book.dlt_json and reads JSON with "
        f"{library._impl_name}, which the core does not use; import "
        "metrics_book.dlt_json first"
    )
