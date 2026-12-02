from pathlib import Path

import pytest
from testkit.names import DNS_LABEL, checkout_id, label

SHA_CHECKOUT = Path("/srv/checkouts/a644e08e6f7879fa18bf1386ee16282be5b964e6")


def test_a_commit_named_checkout_fits_one_label_with_room_for_parts() -> None:
    identity = checkout_id(SHA_CHECKOUT)
    assert identity.startswith("a644e08e6f78_")
    assert len(identity) == 21
    assert len(label("mb_p12", identity, "relay_amd64_warehouse_gateway")) <= DNS_LABEL


def test_checkouts_sharing_a_prefix_stay_apart() -> None:
    other = SHA_CHECKOUT.with_name("a644e08e6f78ffffffffffffffffffffffffffff")
    assert checkout_id(SHA_CHECKOUT) != checkout_id(other)


def test_separator_and_limit_shape_a_namespace() -> None:
    namespace = label(
        "mb", checkout_id(SHA_CHECKOUT, "-"), "gw11", separator="-", limit=40
    )
    assert namespace.startswith("mb-a644e08e6f78-")
    assert "_" not in namespace


def test_a_name_past_the_limit_is_refused() -> None:
    assert len(label("x" * DNS_LABEL)) == DNS_LABEL
    with pytest.raises(ValueError, match="64 characters"):
        label("x" * DNS_LABEL, "")
