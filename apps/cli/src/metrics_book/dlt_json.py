"""Makes dlt read and write JSON with simplejson. Import it before dlt.

orjson is memory-unsafe on hostile input up to 3.13.0, and an install from PyPI
or a project's own package can bring it back (docs/decisions/dependencies.md).
dlt picks its library once, when `dlt.common.json` is first imported. The
variable is put back after that: a lane refuses to start with a variable its
policy does not name.
"""

import os

__all__ = ["dlt"]

VARIABLE = "DLT_USE_JSON"

given = os.environ.get(VARIABLE)
os.environ[VARIABLE] = "simplejson"
try:
    import dlt.common.json
finally:
    if given is None:
        del os.environ[VARIABLE]
    else:
        os.environ[VARIABLE] = given
