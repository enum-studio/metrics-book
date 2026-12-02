import re
import subprocess
import sys
import tempfile
from collections.abc import Callable
from pathlib import Path

from metrics_book.agent_evals.harness import same_metrics, task_verdict
from metrics_book.anfra_check.check import stage
from metrics_book.anfra_check.reports import declarations
from metrics_book.semantic_rules.aml import read_repo


def check(
    root: Path = Path("."),
    seed: Path = Path("/seed"),
    work_directory: Path | None = None,
    validator: Callable[[list[str], Path], bool] | None = None,
) -> bool:
    home = Path.home() / ".anfra"
    if validator is None:
        home.mkdir()
        (home / "sidecars").symlink_to("/opt/anfra-runtime/sidecars")
    semantic = root / "semantic"
    if not same_metrics(semantic, (seed / "semantic")):
        return False
    with tempfile.TemporaryDirectory(dir=work_directory) as work:
        repo = Path(work)
        stage(semantic, repo)

        def valid(arguments: list[str]) -> bool:
            if validator is not None:
                return validator(arguments, repo)
            return (
                subprocess.run(
                    ["/usr/local/bin/anfra", *arguments],
                    cwd=repo,
                    capture_output=True,
                    check=False,
                ).returncode
                == 0
            )

        found = False
        dataset_metrics = {
            b.name: {f.name for f in b.fields if f.kind == "metric"}
            for b in read_repo(semantic)
            if b.kind == "dataset"
        }
        for report in (semantic / "apps").rglob("*.html"):
            original = seed / "semantic" / report.relative_to(semantic)
            if original.exists() and original.read_bytes() == report.read_bytes():
                continue
            comparison = False
            queries, problems = declarations(report.read_text())
            if problems or not queries:
                return False
            for query in queries:
                if query.kind == "filter":
                    continue
                current = previous = False
                text = re.sub(r"//[^\n]*|/\*.*?\*/", "", query.text, flags=re.S)
                contract = query.kind == "query" and query.dataset == "ecommerce_sales"
                measures = re.search(r"measures\s*\{([^}]*)\}", text)
                remaining = measures[1].strip() if measures else ""
                names = dataset_metrics.get(query.dataset, set())
                while remaining:
                    measure = re.match(
                        r"(?:\w+\s*:\s*)?("
                        + "|".join(sorted(names))
                        + r")(\s*\|\s*relative_period\(\s*"
                        r"[\w.]+\s*,\s*interval\(-(?:1 year|12 months)\)\s*\))?"
                        r"\s*(?:,\s*|$)",
                        remaining,
                    )
                    if measure is None:
                        return False
                    if measure[1] == "total_net_sales_excl_vat":
                        current |= not measure[2]
                        previous |= bool(measure[2])
                    remaining = remaining[measure.end() :]
                if not contract or not valid(
                    ["query", "validate", "--dataset", query.dataset, query.text]
                ):
                    return False
                comparison |= (
                    current
                    and previous
                    and bool(re.search(r"dimensions\s*\{[^}]*\.sales_channel", text))
                )
            found |= comparison
    return found


if __name__ == "__main__":
    task_verdict(check, "sales_report", Path(sys.argv[1]))
