"""Ask an anfra image which DuckDB it runs, and whether the wrong join of
duckdb/duckdb#29456 reaches it.

    uv run python stack/probe/join_statistics_probe.py IMAGE [WRITER ...]

DuckDB 2.0 takes a sum over a left join for 0 where the right side is a table whose
statistics rule out every row its filter wants, so a condition on that sum answers
wrong and a limit is dropped. `disabled_optimizers=statistics_propagation` avoids it.
Each WRITER is a DuckDB version that writes one serving file of made-up tables, so
this also shows which files the image opens. Prints one JSON object. Exits 1 when it
could not run, 2 when a setting was refused, a question got no answer or an answer
with the step off was wrong.
"""

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import run_probe as base
import yaml

IMAGES = yaml.safe_load((base.REPO_ROOT / "stack" / "compose.yml").read_text())
OFF = "disabled_optimizers=statistics_propagation"
# What the runner's own paths carry beside it (warehouses/anfra_limits.py).
LIMITS = "memory_limit=256MiB&temp_directory=/tmp/scratch&max_temp_directory_size=64MiB"
WRITE = """
import sys
import duckdb

with duckdb.connect(sys.argv[1]) as con:
    con.execute("create schema marts")
    con.execute('''create table marts.dim_customers as
        select 'c' || i as customer_id, ['DK', 'SE', 'NO'][i % 3 + 1] as country_code
        from range(300) as t (i)''')
    con.execute('''create table marts.fct_orders as
        select 'o' || i as order_id, 'c' || (i % 300) as customer_id,
            date '2026-01-01' + (i % 300)::int as order_placed_date,
            (i % 7)::decimal(18, 4) as net_sales_excl_vat_eur,
            false as is_cancelled_order, false as is_test_order
        from range(50000) as t (i)''')
"""
SALES = '"marts"."fct_orders" o left join (select * from "marts"."dim_customers" where '
JOIN = ") c on c.customer_id = o.customer_id"
# No customer is of ZZ, past the last country the table's statistics hold.
SQL = {
    "sum over 0": f"select o.customer_id from {SALES} country_code = 'ZZ'{JOIN} "
    "group by 1 having sum(o.net_sales_excl_vat_eur) > 0",
    "limit": f"select count(*) from (select o.order_id from {SALES} "
    f"country_code = 'ZZ'{JOIN} limit 5)",
    "a side with rows": f"select o.customer_id from {SALES} country_code = 'DK'{JOIN} "
    "group by 1 having sum(o.net_sales_excl_vat_eur) > 0",
}
COUNTRY = "dim_customers.country_code"
METRIC = "total_net_sales_excl_vat"
ZZ = f"where({COUNTRY} == 'ZZ')"
AQL = {
    "metric filter": f"explore {{ measures {{ {METRIC} }} "
    f"dimensions {{ {COUNTRY} }} filters {{ {METRIC} > 0 }} }}",
    "metric filter, absent country": f"explore {{ measures {{ {METRIC} }} dimensions "
    f"{{ {COUNTRY} }} filters {{ {METRIC} > 0, {COUNTRY} == 'ZZ' }} }}",
    "filtered metric beside a metric filter": f"explore {{ measures {{ {METRIC}, "
    f"zz: {METRIC} | {ZZ} }} dimensions {{ fct_orders.customer_id }} "
    f"filters {{ {METRIC} > 0 }} }}",
    "case on a metric": f"explore {{ measures {{ hit: case(when: {METRIC} > 0, "
    f"then: 1, else: 0), zz: {METRIC} | {ZZ} }} dimensions {{ {COUNTRY} }} }}",
    "filtered metric alone": f"explore {{ measures {{ zz: {METRIC} | {ZZ} }} "
    "dimensions { fct_orders.customer_id } }",
}


def rows(answered: tuple[int, Any]) -> Any:
    status, answer = answered
    if status != 200:
        return {"error": str(answer["error"]["message"])[:400]}
    return sorted(json.dumps(row) for row in answer["result"]["records"])


def short(found: Any) -> Any:
    return found if isinstance(found, dict) else {"rows": len(found), "of": found[:2]}


def prepare(probe: base.Probe, writers: list[str]) -> None:
    probe.marts.mkdir()
    sources: dict[str, Any] = {}
    for number, version in enumerate(writers):
        file = probe.marts / f"serve_{number}.duckdb"
        python = ("uv", "run", "--no-project", "--python", "3.13")
        command = [*python, "--with", f"duckdb=={version}", "python", "-c", WRITE]
        subprocess.run([*command, str(file)], check=True)
        for name, options in {"on": "", "off": f"&{LIMITS}&{OFF}"}.items():
            # A copy each: DuckDB refuses one file under two sets of options.
            copied = file.with_stem(f"{name}_{number}")
            shutil.copyfile(file, copied)
            base.publish(copied)
            path = f"{copied}?access_mode=read_only{options}"
            source = {"type": "duckdb", "connection": {"path": path}}
            sources[f"{name}_{number}"] = source
    # What the project's models read.
    sources["serve"] = sources["off_0"]
    shutil.copytree(base.HERE / "project", probe.project)
    subprocess.run(["chmod", "-R", "a+rX", str(probe.project)], check=True)
    probe.config.mkdir()
    target = probe.config / "data_sources.yml"
    target.write_text(yaml.safe_dump({"data_sources": sources}))
    base.publish(target)
    (probe.project / ".anfra" / "data_sources.yml").symlink_to(target)


def ask(url: str, writers: list[str]) -> tuple[dict[str, Any], bool]:
    found: dict[str, Any] = {"files": {}, "compiled": {}}
    right = True
    # A step the optimizer cannot take cannot be wrong: the answer to compare with.
    compiled: dict[str, str] = {}
    for name, query in AQL.items():
        status, answer = base.aql(url, query)
        if status != 200:
            found["compiled"][name] = {"error": str(answer["error"]["message"])[:400]}
            continue
        compiled[name] = answer["sql"]
        found["compiled"][name] = {"sql": answer["sql"]}
    for number, version in enumerate(writers):
        on, off = f"on_{number}", f"off_{number}"
        setting = "select current_setting('disabled_optimizers')"
        held = rows(base.sql(url, setting, off))
        right = right and held == [json.dumps(["statistics_propagation"])]
        version_held = rows(base.sql(url, "select version()", on))
        right = right and isinstance(version_held, list)
        file = {"version": version_held, "off": held}
        answers = {}
        for name, query in {**SQL, **compiled}.items():
            default, switched = (rows(base.sql(url, query, each)) for each in (on, off))
            answers[name] = {
                "same": default == switched,
                "default": short(default),
                "off": short(switched),
            }
        # An answer that is missing on either side compares nothing.
        right = right and not any(
            "error" in answer[side]
            for answer in answers.values()
            for side in ("default", "off")
        )
        expected = {"sum over 0": 300, "a side with rows": 300, "limit": 1}
        for name, count in expected.items():
            right = right and answers[name]["off"].get("rows") == count
        # anfra may write a whole number as text.
        limited = answers["limit"]["off"].get("of")
        right = right and limited in ([json.dumps(["5"])], [json.dumps([5])])
        found["files"][f"written by {version}"] = {**file, "answers": answers}
    return found, right


def main(argv: list[str]) -> int:
    if not argv:
        print(__doc__, file=sys.stderr)
        return 1
    image, writers = argv[0], argv[1:] or ["1.5.6", "2.0.1"]
    state = base.REPO_ROOT / ".metrics_book/state"
    state.mkdir(parents=True, exist_ok=True)
    folder = tempfile.mkdtemp(prefix="anfra-probe-", dir=state)
    probe = base.Probe(Path(folder).resolve())
    try:
        base.remove_leftovers()
        base.start_helpers(probe, IMAGES["services"]["postgres"]["image"])
        prepare(probe, writers)
        url = base.start_anfra(probe, base.ANFRA, image, "ro")
        found, right = ask(url, writers)
    except (base.ProbeError, subprocess.CalledProcessError) as error:
        logs = base.docker("logs", "--tail", "40", base.ANFRA, check=False)
        print(f"{logs.stdout}{logs.stderr}\n{error}", file=sys.stderr)
        return 1
    finally:
        base.remove_leftovers()
        shutil.rmtree(probe.workdir)
    print(json.dumps({"image": image, **found}, indent=1))
    return 0 if right else 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
