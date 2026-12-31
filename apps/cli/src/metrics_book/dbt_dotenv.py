"""The setting that keeps dbt from reading a dotenv file.

It has a module of its own that imports nothing. `dbt_packages` needs it, and a command
imports that one in the middle of a file transaction. DuckDB loaded there loses a stop
signal, so nothing on this path may import it.
"""

# Each start of dbt by mb and the runner sets this. dbt otherwise loads the nearest
# dotenv file of its folder or any folder above it, when it is imported and again at
# each command, and such a file would add variables that the start left out on purpose.
NO_DOTENV = {"PYTHON_DOTENV_DISABLED": "1"}
