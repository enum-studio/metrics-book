type JsonValue = (
    None | bool | int | float | str | list[JsonValue] | dict[str, JsonValue]  # noqa: RUF036
)
type JsonObject = dict[str, JsonValue]
