import re


def set_top_level(text: str, key: str, value: str) -> str | None:
    """stack.yml's text with the top-level key's version or number set to value,
    the rest of the file as it was; None when there is not exactly one such line."""
    result, count = re.subn(
        rf"^((?:{key}|\"{key}\"|'{key}'):[ \t]*)"
        r"(?:\"[0-9.]+\"|'[0-9.]+'|[0-9.]+)(?=[ \t]*(?:#|\r?$))",
        rf"\g<1>{value}",
        text,
        count=1,
        flags=re.MULTILINE,
    )
    return result if count == 1 else None
