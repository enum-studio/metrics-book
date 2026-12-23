"""What a handler may import: modules that compute, and reach nothing.

They are loaded before the process loses its files, so nothing else can be loaded
later. This list is what an author sees; the walls are in `confine.py`.
"""

ALLOWED: tuple[str, ...] = (
    "__future__",
    "base64",
    "binascii",
    "calendar",
    "collections",
    "collections.abc",
    "copy",
    "csv",
    "dataclasses",
    "datetime",
    "decimal",
    "enum",
    "fractions",
    "functools",
    "hashlib",
    "hmac",
    "html",
    "io",
    "itertools",
    "json",
    "math",
    "operator",
    "random",
    "re",
    "statistics",
    "string",
    "textwrap",
    "time",
    "typing",
    "unicodedata",
    "urllib.parse",
    "uuid",
    "xml.sax.saxutils",
)

# What the interpreter itself imports in a handler's name, to read a date or a very
# long number.
INTERNAL = ("_pylong", "_strptime", "warnings")


def importable(name: str, parts: tuple[str, ...] | None = None) -> bool:
    """Whether `import name`, or `from name import parts`, stays inside the list."""
    if name in ALLOWED:
        return True
    return bool(parts) and all(f"{name}.{part}" in ALLOWED for part in parts or ())
