"""The Python check in the guide, as a reader copies it, against the vectors that
@metrics-book/app runs its own check on."""

import json
import re
from pathlib import Path
from typing import Any

import jwt
import pytest

REPOSITORY = Path(__file__).resolve().parents[4]
GUIDE = REPOSITORY / "apps/docs/src/content/docs/guides/apps-with-a-backend.md"
FILE = json.loads((REPOSITORY / "packages/app/vectors.json").read_text())
ACCEPTED = [vector for vector in FILE["vectors"] if vector["valid"]]
REFUSED = [vector for vector in FILE["vectors"] if not vector["valid"]]


class ServedKeys(jwt.PyJWKClient):
    """The client as the guide makes it, given the file's keys for its fetch."""

    def fetch_data(self) -> Any:
        return FILE["keys"]


@pytest.fixture(scope="module")
def guide() -> dict[str, Any]:
    [code] = re.findall(r"^```python\n(.+?)^```", GUIDE.read_text(), re.M | re.S)
    found: dict[str, Any] = {}
    exec(compile(code, str(GUIDE), "exec"), found)
    assert (found["STACK"], found["APP"]) == (FILE["stack"], FILE["origin"])
    return found


def ask(guide: dict[str, Any], vector: dict[str, Any]) -> Any:
    keys = ServedKeys("https://metrics.example.com/api/auth/jwks")
    return guide["person"](f"Bearer {'.'.join(vector['parts'])}", keys)


@pytest.mark.parametrize("vector", ACCEPTED, ids=lambda each: each["name"])
def test_it_accepts(guide: dict[str, Any], vector: dict[str, Any]) -> None:
    claims = ask(guide, vector)

    person = vector["person"]
    assert claims["sub"] == person["id"]
    assert claims["permissions"] == person["permissions"]
    assert claims["attributes"] == person["attributes"]


@pytest.mark.parametrize("vector", REFUSED, ids=lambda each: each["name"])
def test_it_refuses(guide: dict[str, Any], vector: dict[str, Any]) -> None:
    with pytest.raises(guide["Refused"]) as refused:
        ask(guide, vector)

    assert refused.value.status == 401
    assert refused.value.body["error"] == "invalid_token"


@pytest.mark.parametrize("header", [None, "", "Bearer", "Bearer ", "Basic a.b.c", "x"])
def test_it_refuses_a_request_without_a_token(
    guide: dict[str, Any], header: str | None
) -> None:
    with pytest.raises(guide["Refused"]) as refused:
        guide["person"](header)

    assert refused.value.status == 401


def test_it_refuses_a_permission_the_person_lacks(guide: dict[str, Any]) -> None:
    claims = {"permissions": ["see_orders"]}
    guide["need"](claims, "see_orders")

    with pytest.raises(guide["Refused"]) as refused:
        guide["need"](claims, "edit_orders")

    assert refused.value.status == 403
    assert refused.value.body["permission"] == "edit_orders"
