"""Refresh the vendor function lists used by dbt_dialect."""

import re
from datetime import UTC, datetime
from pathlib import Path
from urllib.request import Request, urlopen

REFERENCES = {
    "snowflake": (
        "https://docs.snowflake.com/en/sql-reference/functions-all",
        [r'href="[^"]*?/functions/([a-z0-9_\-]+)"'],
    ),
    "bigquery": (
        "https://cloud.google.com/bigquery/docs/reference/standard-sql/functions-all",
        [
            r"<code[^>]*>\s*(?:<a [^>]*>)?\s*"
            r"([A-Z][A-Z0-9_\.]{1,60})\s*(?:</a>)?\s*</code>",
            r'href="[^"]*#([a-z][a-z0-9_]{1,60})"',
        ],
    ),
}
OUTPUT = (
    Path(__file__).resolve().parents[1] / "src/metrics_book/dbt_rules/dialect_functions"
)


def main() -> None:
    OUTPUT.mkdir(exist_ok=True)
    for dialect, (url, patterns) in REFERENCES.items():
        request = Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urlopen(request, timeout=60) as response:
            html = response.read().decode()
        names = {
            name.replace("-", "_").upper()
            for pattern in patterns
            for name in re.findall(pattern, html)
        }
        names = {name for name in names if re.fullmatch(r"[A-Z][A-Z0-9_\.]+", name)}
        if not names:
            raise ValueError(f"{url}: no function names found")
        path = OUTPUT / f"{dialect}.txt"
        # Keep documented exceptions when refreshing the extracted list.
        extra = path.read_text().partition("# extra\n")[2] if path.exists() else ""
        path.write_text(
            f"# {url}\n# Retrieved {datetime.now(UTC).date()}\n"
            + "\n".join(sorted(names))
            + "\n"
            + ("# extra\n" + extra if extra else "")
        )
        print(f"{dialect}: {len(names)} extracted names")


if __name__ == "__main__":
    main()
