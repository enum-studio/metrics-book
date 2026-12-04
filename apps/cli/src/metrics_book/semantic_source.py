"""Bind an alert query to the exact AML served by its anfra image."""

import hashlib
import os
import stat
import sys
from collections import defaultdict
from collections.abc import Callable
from pathlib import Path

from metrics_book.semantic_rules.aml import (
    AmlBlock,
    Parsed,
    Parser,
    files_under,
    resolve,
    tokenize,
)

PREFIX = "mb_source_"
MAX_AML_BYTES = 32 * 1024 * 1024


def _read(path: Path) -> bytes:
    with os.fdopen(
        os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
    ) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_AML_BYTES:
            raise ValueError(f"{path}: expected an AML file of at most 32 MiB")
        data = stream.read(MAX_AML_BYTES + 1)
        if len(data) > MAX_AML_BYTES:
            raise ValueError(f"{path}: expected an AML file of at most 32 MiB")
        return data


def read_semantic_source(
    root: Path, read_file: Callable[[Path], bytes] = _read
) -> tuple[str, tuple[AmlBlock, ...]]:
    digest = hashlib.sha256()
    files: list[Parsed] = []
    for path in files_under(root, missing_ok=True):
        parts = path.relative_to(root).parts
        if path.suffix.lower() != ".aml" or any(
            part.startswith(".") or part.endswith(".key") for part in parts
        ):
            continue
        data = read_file(path)
        relative = "/".join(parts).encode()
        digest.update(
            len(relative).to_bytes(8) + relative + hashlib.sha256(data).digest()
        )
        if path.suffix != ".aml":
            # anfra serves these files; the published catalog parses lowercase AML.
            # The API refuses a query naming the prefix anywhere, in any case,
            # so a name that only contains it could never be asked for.
            if PREFIX.encode() in data.lower():
                raise ValueError(
                    f"{path}: {PREFIX} is reserved for alert source checks"
                )
            continue
        parsed = Parser(path, tokenize(data.decode(), path)).read()
        for name in (
            name
            for block, _ in parsed.blocks
            for name in (block.name, *(field.name for field in block.fields))
        ):
            if PREFIX in name.casefold():
                raise ValueError(
                    f"{path}: {name} contains {PREFIX}, which is reserved for "
                    "alert source checks. Rename it without that prefix."
                )
        files.append(parsed)
    declared = {
        name: item for file in files for name, item in file.relationships.items()
    }
    blocks = [block for file in files for block in resolve(file, declared)]
    return digest.hexdigest(), tuple(blocks)


def prepare_serving_source(root: Path) -> str:
    digest, blocks = read_semantic_source(root)
    positions: dict[Path, list[int]] = defaultdict(list)
    for block in blocks:
        if block.kind == "dataset":
            positions[block.path].append(block.closing_offset)
    marker = (
        f"\n  metric {PREFIX}{digest} {{ label: 'Alert source check' type: 'number' "
        "hidden: true definition: @aql 1 ;; }\n"
    )
    for path, offsets in positions.items():
        text = _read(path).decode()
        for offset in reversed(offsets):
            text = text[:offset] + marker + text[offset:]
        path.write_bytes(text.encode())
    return digest


if __name__ == "__main__":
    root = Path(sys.argv[2])
    match sys.argv[1]:
        case "prepare":
            print(prepare_serving_source(root))
        case "digest":
            print(read_semantic_source(root)[0])
        case _:
            sys.exit("expected prepare or digest")
