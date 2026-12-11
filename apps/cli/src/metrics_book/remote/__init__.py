import sys

# httpx imports its own command line when it is imported, and with it click,
# rich and pygments: about a third of a remote read's start-up. mb never runs
# it, so the import is refused and httpx keeps the stub it has for when those
# are missing. Here, because every remote module imports this package first.
sys.modules.setdefault("httpx._main", None)  # type: ignore[arg-type]  # typeshed types the module cache's values as modules only, but None is its documented "refuse this import": https://docs.python.org/3/reference/import.html#the-module-cache

type JsonValue = (
    None | bool | int | float | str | list[JsonValue] | dict[str, JsonValue]  # noqa: RUF036
)
type JsonObject = dict[str, JsonValue]
