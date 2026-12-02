import base64
import hashlib
import json
import os
from pathlib import Path
from uuid import UUID

import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

from metrics_book.output.refusal import RefusalError
from metrics_book.remote.key_material import (
    client_assertion,
    default_key_path,
    generate_key,
    read_private_key,
    write_private_key,
)


def test_generated_public_half_verifies_an_assertion() -> None:
    key = generate_key()
    token_url = "https://metrics.example.com/api/auth/oauth2/token"
    first = client_assertion(key, "sa:loader", token_url, now=1000)
    second = client_assertion(key, "sa:loader", token_url, now=1000)
    header, payload, signature = first.split(".")
    public_x = key.public_jwk["x"]
    assert isinstance(public_x, str)
    public = Ed25519PublicKey.from_public_bytes(
        base64.urlsafe_b64decode(public_x + "=")
    )
    public.verify(
        base64.urlsafe_b64decode(signature + "=="),
        f"{header}.{payload}".encode(),
    )
    assert json.loads(base64.urlsafe_b64decode(header + "==")) == {
        "alg": "EdDSA",
        "kid": key.kid,
    }
    claims = json.loads(base64.urlsafe_b64decode(payload + "=="))
    assert (
        claims.items()
        >= {
            "iss": "sa:loader",
            "sub": "sa:loader",
            "aud": token_url,
            "iat": 1000,
            "exp": 1060,
        }.items()
    )
    other = json.loads(base64.urlsafe_b64decode(second.split(".")[1] + "=="))
    assert claims["jti"] != other["jti"]
    assert UUID(claims["jti"]).version == 4
    assert "=" not in first


@pytest.mark.parametrize("mode", [0o400, 0o600])
def test_round_trip_and_default_location(mode: int) -> None:
    key = generate_key()
    origin = "https://metrics.example.com"
    path = default_key_path(origin, "loader", key.kid)
    assert path == (
        Path.home()
        / ".config/mb/keys"
        / hashlib.sha256(origin.encode()).hexdigest()[:16]
        / f"loader-{key.kid}.json"
    )
    assert write_private_key(path, key) == ()
    assert path.stat().st_mode & 0o777 == 0o600
    path.chmod(mode)
    assert read_private_key(path) == key


@pytest.mark.parametrize("mask", [0o000, 0o777])
def test_new_key_file_is_0600_under_any_umask(mask: int) -> None:
    key = generate_key()
    path = default_key_path("https://metrics.example.com", "loader", key.kid)
    previous = os.umask(mask)
    try:
        write_private_key(path, key)
    finally:
        os.umask(previous)
    assert path.stat().st_mode & 0o777 == 0o600


def test_independent_p256_key_signs_jose_signature() -> None:
    private = ec.generate_private_key(ec.SECP256R1())
    numbers = private.private_numbers()

    def coordinate(value: int) -> str:
        return base64.urlsafe_b64encode(value.to_bytes(32, "big")).decode().rstrip("=")

    jwk = {
        "kty": "EC",
        "crv": "P-256",
        "alg": "ES256",
        "x": coordinate(numbers.public_numbers.x),
        "y": coordinate(numbers.public_numbers.y),
        "d": coordinate(numbers.private_value),
    }
    path = Path.home() / "p256.json"
    path.write_text(json.dumps(jwk))
    path.chmod(0o600)
    key = read_private_key(path)
    assert key.algorithm == "ES256"
    assert "y" in key.public_jwk
    header, payload, signature = client_assertion(
        key, "sa:loader", "https://metrics.example.com/api/auth/oauth2/token", now=1000
    ).split(".")
    raw = base64.urlsafe_b64decode(signature + "==")
    assert len(raw) == 64
    der = encode_dss_signature(int.from_bytes(raw[:32]), int.from_bytes(raw[32:]))
    private.public_key().verify(
        der, f"{header}.{payload}".encode(), ec.ECDSA(hashes.SHA256())
    )
    for changed in (
        {"alg": "EdDSA"},
        {"y": coordinate((numbers.public_numbers.y + 1) % (1 << 256))},
    ):
        path.write_text(json.dumps({**jwk, **changed}))
        with pytest.raises(RefusalError):
            read_private_key(path)


def test_known_synthetic_public_thumbprint() -> None:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    # A deterministic synthetic seed keeps the thumbprint independent of generation.
    private = Ed25519PrivateKey.from_private_bytes(bytes(range(32)))
    public_x = (
        base64.urlsafe_b64encode(private.public_key().public_bytes_raw())
        .decode()
        .rstrip("=")
    )
    jwk = {
        "kty": "OKP",
        "crv": "Ed25519",
        "x": public_x,
        "d": base64.urlsafe_b64encode(private.private_bytes_raw()).decode().rstrip("="),
    }
    path = Path.home() / "synthetic.json"
    path.write_text(json.dumps(jwk))
    path.chmod(0o600)
    key = read_private_key(path)
    canonical = '{"crv":"Ed25519","kty":"OKP","x":"' + public_x + '"}'
    expected = (
        base64.urlsafe_b64encode(hashlib.sha256(canonical.encode()).digest())
        .decode()
        .rstrip("=")
    )
    assert key.kid == expected
    assert key.public_jwk == {
        "kty": "OKP",
        "crv": "Ed25519",
        "x": public_x,
        "alg": "EdDSA",
        "use": "sig",
        "kid": expected,
    }
