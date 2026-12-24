"""Keys the specs name that are not built yet, each with what to use today.

The schemas refuse every one of them, as they refuse any key they do not know.
"Unknown key" reads as a typing mistake, so whoever read the spec would look for
one. A key leaves this table in the change that builds it. A handler's own
missing calls are said by the process it runs in (`handlers/child.py`).
"""

from jsonschema.exceptions import ValidationError

_SIGN_IN = (
    "Use one of auth: headers, basic, url, query, sign, client_credentials, jwt "
    "or refresh_token."
)
# By schema and the way to the key or the value; "*" stands for any list item.
_KEYS: dict[tuple[str, tuple[str, ...]], str] = {
    ("action", ("steps",)): "Leave steps out. In a handler, end with action.fail "
    "and a sentence that says what was already done.",
    ("action", ("saves",)): "Leave saves out. Write the record with an action of "
    "its own, target: {records: <type>}, and give back what to keep in result.",
    ("action", ("rows",)): "Leave rows out. Each press is one row: press, or run "
    "mb actions run, once for each.",
    ("action", ("fields", "*", "options_from")): "Write the choices under options "
    "with type: choice, or use type: text. An action with does: read shows the "
    "service's own list.",
    ("connection", ("check",)): "Leave check out. mb connections test <name> shows "
    "the request with no secret, and an action with does: read tries the real one.",
    ("connection", ("limits",)): "Write limits in the action's file.",
    ("connection", ("auth_origins",)): "Leave auth_origins out. A token's address "
    "goes in the method's own url and may be on another host.",
    ("connection", ("link_origins",)): "Leave link_origins out. A url in a result is "
    "on a connection's origin; give another back as type: text.",
    ("connection", ("auth", "script")): _SIGN_IN,
    ("connection", ("auth", "client_certificate")): _SIGN_IN,
}
# Words of an earlier design, with what stands for each.
_OTHERWISE: dict[tuple[str, tuple[str, ...]], tuple[str, str]] = {
    ("action", ("reads",)): (
        "reads is written from_row",
        "Write from_row: [<model>.<dimension>] for the columns of the row that the "
        'api reads for the handler, which gets them as action.row["<model>.'
        '<dimension>"]. reads: true belongs to an operation of a connection.',
    ),
    ("action", ("fields", "*", "current")): (
        "a field has no current",
        "Leave current out. Show today's value where the button stands; the person "
        "types the new one.",
    ),
}
_VALUES: dict[tuple[str, tuple[str, ...], str], str] = {
    ("action", ("fields", "*", "type"), "list"): "Use type: choice for one choice "
    "each press, or type: text that the handler splits.",
    ("action", ("fields", "*", "type"), "row"): "Use type: text for the row's key, "
    "or start the action from the row with entity: <model>.<dimension>.",
    ("action", ("result", "*", "type"), "file"): "Give the file's address back as "
    "type: url, on the connection's origin.",
}


def say_not_built(schema: str, error: ValidationError) -> ValidationError:
    """error, in the words of a key that is not built where it is about one."""
    where = tuple(
        "*" if isinstance(part, int) else str(part) for part in error.absolute_path
    )
    today: str | None = None
    name = said = ""
    short = "not built yet"
    if error.validator == "additionalProperties":
        # The one every reader of the error names: the first the schema lacks.
        known = error.schema.get("properties", {})
        key = next(key for key in error.instance if key not in known)
        today = _KEYS.get((schema, (*where, str(key))))
        if (other := _OTHERWISE.get((schema, (*where, str(key))))) is not None:
            said, today = other
            short = said
        name = ".".join((*where, str(key))) if where == ("auth",) else str(key)
    elif error.validator == "enum" and isinstance(error.instance, str):
        today = _VALUES.get((schema, where, error.instance))
        name = f"type: {error.instance}"
    if today is None:
        return error
    said = said or f"{name} is not built yet"
    # `mb check` takes a finding's rule from patternErrorMessage.
    error.schema = {
        **error.schema,
        # A sentence already says where, so the key is not named twice.
        "errorMessage": short,
        "patternErrorMessage": said,
        "suggestion": today,
    }
    return error
