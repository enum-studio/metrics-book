"""The dbt-duckdb plugin that seals a harness: it locks DuckDB and runs no Python.

A sealed run compiles a project's untrusted Jinja on the harness's own DuckDB,
so nothing it runs may read or write a file. The lake must still attach, and
the extension must still load, and DuckDB refuses both once external access is
off. dbt-duckdb loads extensions, then configures plugins, then attaches. So
this plugin turns external access off with only the lake's folder allowed and
locks the configuration after the extension has loaded and before the lake
attaches; the attach reads only the allowed folder, and no project SQL runs
before the lock.

The lock holds DuckDB, not Python. dbt lets a macro whose name contains
"materialization" submit a Python job, and dbt-duckdb runs its text inside the
dbt process, with every file the process's user may read or write. So the plugin
also replaces that step with a refusal. It does so when dbt-duckdb creates its
plugins, before the first connection and so before any project SQL or macro that
needs one. It holds for the whole process, and a harness starts one dbt process
per command.
"""

from typing import Any, NoReturn

from dbt.adapters.duckdb.environments import Environment
from dbt.adapters.duckdb.plugins import BasePlugin
from dbt_common.exceptions import DbtRuntimeError
from duckdb import DuckDBPyConnection

MODULE = __name__


def refuse_python(*args: object, **kwargs: object) -> NoReturn:
    raise DbtRuntimeError(
        "a sealed compile runs no Python: take the Python job out of the macro"
    )


class Plugin(BasePlugin):
    def initialize(self, plugin_config: dict[str, Any]) -> None:
        Environment.run_python_job = refuse_python  # type: ignore[method-assign]
        allowed = plugin_config.get("allowed_directories")
        if not isinstance(allowed, list) or not all(
            isinstance(folder, str) and folder.endswith("/") for folder in allowed
        ):
            raise ValueError("allowed_directories is a list of folders ending in /")
        self.allowed = list(allowed)

    def configure_connection(self, conn: DuckDBPyConnection) -> None:
        conn.execute("set allowed_directories = ?", [self.allowed])
        conn.execute("set enable_external_access = false")
        conn.execute("set lock_configuration = true")
