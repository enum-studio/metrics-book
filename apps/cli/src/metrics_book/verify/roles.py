import re

READ_ONLY_ROLES = ("ops_reader", "viewer")
# Built-in roles granted for a function, not for data. Role `<tag>_reader`
# unmasks policy tag `<tag>` (access/policies/policy_tag.yaml), so no policy tag
# may be named such that its reader role is one of these: a tag called ops would
# be unmasked by everyone holding ops_reader.
FUNCTIONAL_ROLES = ("ops_reader",)
_DOMAIN_VIEWER = re.compile(r"[a-z][a-z0-9_]*_viewer")


def writing_roles(roles: tuple[str, ...] | list[str]) -> list[str]:
    """Filter conventional role names; the API person check guards custom grants."""
    return sorted(
        role
        for role in roles
        if role not in READ_ONLY_ROLES and not _DOMAIN_VIEWER.fullmatch(role)
    )
