"""The kit's version moves with kit.css (design kit, K2): a report's kit block is
recognised by its exact text, so a kit.css that changes under the same version
would leave older reports' blocks unrecognised, and a new version whose old text
is not in EARLIER would turn every existing report's block into CSS of its own."""

import json
from pathlib import Path

import pytest

from metrics_book.checks import registry
from metrics_book.kit import block as kit

ROOT = Path(__file__).resolve().parents[4]
# The sha256 of the kit block's lines between its markers (block._digest of
# block._body), for every kit version the core has carried. Add a line when the
# version changes and never change an earlier one; the entry of a version no release
# carried yet may change with kit.css.
SHIPPED = {
    "0.1.0": "e984056b1475aabc1831b59b6e9263ff79e9798d0642923c1ccd5e611d192418",
    "0.2.0": "d1ce4d4d94d7991de5121eac2a4138221ad68e1a6a100dd7ce134a55c8df42fb",
    "0.3.0": "2388d233646b36a1f6e51033ddc6c6d0591b1dba586a02e49c346f72097fe1cb",
    "0.4.0": "d04dc850eb1761174b7a13e888fb3a68e1f9f1443d2f03bb3f62a9575ef2c2e4",
    "0.5.0": "14678a9f9b3f3865620030ec1b251715b01d6e7521dc7c30d4907e72fbf29657",
    "0.5.1": "080ad7540d39e60980d676e6ba2d1df14509198fa3b224bd2864b0cb0a92ec2c",
    "0.6.0": "bcbbe1bf112ff7b0a0c07a4f23a617c58726fa2cf7190ced47169766aef18e3b",
    "0.6.1": "40aba2cae0ece06ef0702e0ada1ccfb827be0cb2e8d201bee0b902c213e7026d",
    "0.7.0": "cbb64f42ac806e2e48b4bb9d5cf0deae78bce7ea698c1332a65d5a5837ec42ea",
    "0.8.0": "55c4fef93919d98e834aa79a1925466ee180b5747579b012201d7d813714bd3b",
}
BUMP = (
    "kit.css changed: raise version in packages/kit/components.yml and "
    "packages/kit/package.json, put the old version's digest in EARLIER in "
    "apps/cli/src/metrics_book/kit/block.py, and add the new one to SHIPPED here"
)


def current() -> str:
    return kit._digest(kit._body(kit.css()))


def test_kit_css_changes_only_with_its_version() -> None:
    assert kit.version() in SHIPPED, BUMP
    assert SHIPPED[kit.version()] == current(), BUMP
    package = json.loads((ROOT / "packages/kit/package.json").read_text())
    assert package["version"] == kit.version()


def test_every_earlier_versions_block_is_in_earlier() -> None:
    earlier = {sha for version, sha in SHIPPED.items() if version != kit.version()}
    assert earlier <= kit.EARLIER, BUMP
    assert current() not in kit.EARLIER


def test_a_change_to_the_kit_reruns_the_asset_copy_check(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    registry.load_checks()
    [check] = [c for c in registry._checks if c.name == "python_package_assets"]
    monkeypatch.chdir(ROOT)
    for path in (
        "packages/kit/kit.css",
        "packages/kit/components.yml",
        "apps/cli/src/metrics_book/assets/kit/kit.css",
        "apps/cli/src/metrics_book/assets/kit/components.yml",
    ):
        assert check.applies_to(Path(path)), path
