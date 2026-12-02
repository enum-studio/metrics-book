"""Caller-local private JWKs and short-lived service-account assertions.

Project confinement prevents accidental key storage in a repository. It does
not defend against another process running as this user, which can read the key
file directly; directory reparenting by that process is outside this boundary.
"""

import base64
import hashlib
import json
import os
import re
import stat
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal
from uuid import uuid4

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.remote import JsonObject
from metrics_book.remote.private_dir import open_private_dir

_LIMIT = 65536


@dataclass(frozen=True)
class SigningKey:
    algorithm: Literal["EdDSA", "ES256"]
    kid: str
    public_jwk: JsonObject
    private_jwk: JsonObject = field(repr=False)


def _failure() -> RefusalError:
    return refuse(
        codes.AUTH_KEY,
        "The private key must be one valid Ed25519 or P-256 private JWK in a "
        "current-user-owned 0400/0600 regular file, at most 64 KiB, outside "
        "git and projects, with an absolute path and no symlink components.",
        field="MB_PRIVATE_KEY_FILE",
        suggestion="Use mb sa keygen <name> to create a new external key file; "
        "set MB_PRIVATE_KEY_FILE to its absolute path. For an existing file, "
        "check ownership and chmod 600. Choose a new output path if it exists.",
    )


def _encode(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def _decode(value: str) -> bytes:
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", value):
        raise ValueError("Invalid coordinate")
    decoded = base64.urlsafe_b64decode(value + "=")
    if _encode(decoded) != value:
        raise ValueError("Noncanonical coordinate")
    return decoded


def parse_private_jwk(value: object) -> SigningKey:
    if not isinstance(value, dict) or not all(
        isinstance(k, str) and isinstance(v, str) for k, v in value.items()
    ):
        raise ValueError("Expected a private JWK")
    jwk = {k: v for k, v in value.items() if isinstance(k, str) and isinstance(v, str)}
    family = (jwk["kty"], jwk["crv"])
    algorithm: Literal["EdDSA", "ES256"]
    members: tuple[str, ...]
    if family == ("OKP", "Ed25519"):
        algorithm = "EdDSA"
        private = ed25519.Ed25519PrivateKey.from_private_bytes(_decode(jwk["d"]))
        if private.public_key().public_bytes_raw() != _decode(jwk["x"]):
            raise ValueError("Mismatched public key")
        members = ("crv", "kty", "x")
    elif family == ("EC", "P-256"):
        algorithm = "ES256"
        scalar = int.from_bytes(_decode(jwk["d"]), "big")
        numbers = (
            ec.derive_private_key(scalar, ec.SECP256R1()).public_key().public_numbers()
        )
        if (numbers.x, numbers.y) != (
            int.from_bytes(_decode(jwk["x"]), "big"),
            int.from_bytes(_decode(jwk["y"]), "big"),
        ):
            raise ValueError("Mismatched public key")
        members = ("crv", "kty", "x", "y")
    else:
        raise ValueError("Unsupported key family")
    if jwk.get("alg", algorithm) != algorithm or jwk.get("use", "sig") != "sig":
        raise ValueError("Mismatched signing algorithm")
    if set(jwk) - {*members, "d", "alg", "use", "kid"}:
        raise ValueError("Unexpected key members")
    public: JsonObject = {name: jwk[name] for name in members}
    thumbprint = _encode(hashlib.sha256(_json(public)).digest())
    kid = jwk.get("kid", thumbprint)
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", kid) or jwk["d"] in kid:
        raise ValueError("Invalid key identifier")
    public.update(alg=algorithm, use="sig", kid=kid)
    return SigningKey(algorithm, kid, public, {**public, "d": jwk["d"]})


def _json(value: JsonObject) -> bytes:
    return json.dumps(value, separators=(",", ":"), sort_keys=True).encode("utf-8")


def generate_key() -> SigningKey:
    private = ed25519.Ed25519PrivateKey.generate()
    return parse_private_jwk(
        {
            "kty": "OKP",
            "crv": "Ed25519",
            "alg": "EdDSA",
            "use": "sig",
            "x": _encode(private.public_key().public_bytes_raw()),
            "d": _encode(private.private_bytes_raw()),
        }
    )


def _safe_file(info: os.stat_result) -> None:
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_uid != os.getuid()
        or stat.S_IMODE(info.st_mode) not in (0o400, 0o600)
        or info.st_size > _LIMIT
    ):
        raise _failure()


def _unique_members(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate members")
    return result


def read_private_key(path: Path) -> SigningKey:
    """Read only the explicit MB_PRIVATE_KEY_FILE path, refusing unsafe files."""
    try:
        with open_private_dir(path, create=False) as (directory, _):
            _safe_file(os.stat(path.name, dir_fd=directory, follow_symlinks=False))
            descriptor = os.open(
                path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory
            )
            with os.fdopen(descriptor, "rb") as source:
                _safe_file(os.fstat(source.fileno()))
                data = source.read(_LIMIT + 1)
            if len(data) > _LIMIT:
                raise _failure()
        return parse_private_jwk(json.loads(data, object_pairs_hook=_unique_members))
    except RefusalError:
        raise _failure() from None
    except (OSError, ValueError, KeyError, OverflowError, RecursionError):
        # No parser excerpts, paths or library errors cross the credential boundary.
        raise _failure() from None


def write_private_key(path: Path, key: SigningKey) -> tuple[Path, ...]:
    """Create a private file and report any existing key directories tightened."""
    try:
        data = _json(parse_private_jwk(key.private_jwk).private_jwk)
        with open_private_dir(path, create=True) as (directory, tightened):
            descriptor = os.open(
                path.name,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                0o600,
                dir_fd=directory,
            )
            try:
                with os.fdopen(descriptor, "wb") as target:
                    os.fchmod(target.fileno(), 0o600)
                    target.write(data)
                    target.flush()
                    os.fsync(target.fileno())
                os.fsync(directory)
            except OSError:
                os.unlink(path.name, dir_fd=directory)
                raise
        return tightened
    except RefusalError:
        raise _failure() from None
    except (OSError, ValueError, KeyError, OverflowError):
        raise _failure() from None


def default_key_path(origin: str, name: str, kid: str) -> Path:
    if not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", name) or not re.fullmatch(
        r"[A-Za-z0-9_-]{1,128}", kid
    ):
        raise _failure()
    origin_hash = hashlib.sha256(origin.encode("utf-8")).hexdigest()[:16]
    return Path.home() / ".config/mb/keys" / origin_hash / f"{name}-{kid}.json"


def client_assertion(
    key: SigningKey, client_id: str, token_url: str, *, now: int
) -> str:
    try:
        validated = parse_private_jwk(key.private_jwk)
        if (key.algorithm, key.kid, key.public_jwk) != (
            validated.algorithm,
            validated.kid,
            validated.public_jwk,
        ):
            raise ValueError("Inconsistent signing key")
        header = _encode(_json({"alg": key.algorithm, "kid": key.kid}))
        payload = _encode(
            _json(
                {
                    "iss": client_id,
                    "sub": client_id,
                    "aud": token_url,
                    "iat": now,
                    "exp": now + 60,
                    "jti": str(uuid4()),
                }
            )
        )
        message = f"{header}.{payload}".encode("ascii")
        scalar = key.private_jwk["d"]
        if not isinstance(scalar, str):
            raise ValueError("Invalid private key")
        raw = _decode(scalar)
        if key.algorithm == "EdDSA":
            signature = ed25519.Ed25519PrivateKey.from_private_bytes(raw).sign(message)
        else:
            private = ec.derive_private_key(int.from_bytes(raw, "big"), ec.SECP256R1())
            r, s = decode_dss_signature(
                private.sign(message, ec.ECDSA(hashes.SHA256()))
            )
            signature = r.to_bytes(32, "big") + s.to_bytes(32, "big")
        return f"{header}.{payload}.{_encode(signature)}"
    except (ValueError, KeyError, OverflowError):
        raise _failure() from None
