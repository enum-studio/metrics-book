"""Answers about the checkout that hold while one plan of checks is made.

Making a plan asks each check whether it applies to each file, and most checks
ask the same question of the same folders: is there a stack.yml here, which
dbt project holds this file. `remembered` answers each question once while a
plan is made and asks the disk again for every plan after it, so a file a test
or a command adds between plans is seen.
"""

import os
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from functools import wraps
from pathlib import Path

_memos: list[dict[object, object]] = []
# How many plans are being made, one inside another.
_open = [0]


def remembered[**P, T](function: Callable[P, T]) -> Callable[P, T]:
    """function, answered once per arguments while a plan is made and asked
    afresh at any other time."""
    memo: dict[object, object] = {}
    _memos.append(memo)

    @wraps(function)
    def answer(*arguments: P.args, **keywords: P.kwargs) -> T:
        if not _open[0]:
            return function(*arguments, **keywords)
        # A relative path means another file in another directory.
        key = (os.getcwd(), arguments, tuple(sorted(keywords.items())))
        if key in memo:
            return memo[key]  # type: ignore[return-value]
        value = memo[key] = function(*arguments, **keywords)
        return value

    return answer


@contextmanager
def planning() -> Iterator[None]:
    """Remembers the answers of `remembered` functions until the outermost plan
    ends, then forgets them."""
    _open[0] += 1
    try:
        yield
    finally:
        _open[0] -= 1
        if not _open[0]:
            for memo in _memos:
                memo.clear()


@remembered
def holds_file(folder: Path, name: str) -> bool:
    """Whether folder/name is a file, or a link to one."""
    return (folder / name).is_file()


@remembered
def holds_entry(folder: Path, name: str) -> bool:
    """Whether anything is at folder/name, a broken link included."""
    return os.path.lexists(folder / name)


@remembered
def holds_link(folder: Path, name: str) -> bool:
    """Whether folder/name is a link, whatever it points to."""
    return (folder / name).is_symlink()
