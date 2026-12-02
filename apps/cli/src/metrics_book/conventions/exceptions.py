import json
from collections.abc import Iterable
from dataclasses import dataclass, field

from metrics_book.conventions.load import ExceptionRecord


@dataclass
class Exceptions:
    records: tuple[ExceptionRecord, ...] = ()
    matched: set[ExceptionRecord] = field(default_factory=set)

    def rules(
        self, target: str, rules: Iterable[str], *, path: bool = False
    ) -> frozenset[str]:
        return frozenset(item.rule for item in self._matching(target, rules, path))

    def waives(self, rule: str | None, target: str, *, path: bool = False) -> bool:
        found = self._matching(target, (rule,) if rule is not None else (), path)
        self.matched.update(found)
        return bool(found)

    def _matching(
        self, target: str, rules: Iterable[str], path: bool
    ) -> set[ExceptionRecord]:
        rules = frozenset(rules)
        return {
            item
            for item in self.records
            if item.rule in rules and (item.path if path else item.name) == target
        }

    def lines(self) -> list[str]:
        return [
            json.dumps(
                {
                    "exception_matched": {
                        "rule": item.rule,
                        **(
                            {"name": item.name}
                            if item.name is not None
                            else {"path": item.path}
                        ),
                    }
                }
            )
            for item in self.records
            if item in self.matched
        ]
