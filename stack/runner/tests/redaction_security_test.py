"""A secret value a job's code prints or raises never reaches a record or mbr's
output."""

import base64
import json
import secrets
import sys
import textwrap
from pathlib import Path
from urllib.parse import quote

import psycopg
import pytest
import yaml
from runner_support import GIT_SHA, SECRET_NAME, SECRET_VALUE, mbr, write_job
from testkit import runner
from testkit.postgres import Database

from metrics_book.project import Project
from metrics_book.secrets import redact
from metrics_book_runner.cli import execute, take_and_run
from metrics_book_runner.context import JobContext, StepFailed, secret_values

PRINT_THE_SECRET = f"""
import os, sys
from urllib.parse import quote
value = os.environ[{SECRET_NAME!r}]
print("token is", value)
print("in a url", quote(value, safe=""))
sys.exit(int(sys.argv[1]))
"""


def recorded_tails(context: JobContext) -> list[str]:
    rows = context.connection.execute(
        "select log_tail from run_step where run_id = %s", (context.run_id,)
    ).fetchall()
    return [row[0] for row in rows]


def expected_encoded_tuple(value: str) -> tuple[str, ...]:
    standard = base64.b64encode(value.encode()).decode()
    urlsafe = base64.urlsafe_b64encode(value.encode()).decode()
    return tuple(
        dict.fromkeys(
            (value, standard, standard.rstrip("="), urlsafe, urlsafe.rstrip("="))
        )
    )


def test_service_account_fields_and_pem_lines_are_redacted(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    name = "SOURCES__LOAD__CREDENTIALS"
    lines = [secrets.token_urlsafe(48) for _ in range(2)]
    key = (
        "-----BEGIN "
        + "PRIVATE KEY-----\n"
        + "\n".join(lines)
        + "\n-----END "
        + "PRIVATE KEY-----"
    )
    fields = dict(
        private_key=key,
        private_key_id=secrets.token_hex(16),
        client_email=secrets.token_hex(16) + "@example.invalid",
    )
    path = context.project.root / "secrets.yml"
    entries = yaml.safe_load(path.read_text())
    entries[0]["name"] = name
    path.write_text(yaml.safe_dump(entries))
    monkeypatch.setenv(name, json.dumps(fields))
    context.secret_values = secret_values(context.project, {name: json.dumps(fields)})
    script = (
        "import json, os\n"
        f"fields = json.loads(os.environ[{name!r}])\n"
        "for value in fields.values():\n"
        "    print(value)\n"
        "    print(json.dumps(value)[1:-1])\n"
        "    for line in value.splitlines(): print('line: ' + line)\n"
    )
    result = context.run_step("load", "dlt_pipeline", [sys.executable, "-c", script])
    assert recorded_tails(context) == [result.output_tail]
    assert "[redacted]" in result.output_tail
    assert not any(value in result.output_tail for value in (*fields.values(), *lines))
    assert not any(
        json.dumps(value)[1:-1] in result.output_tail for value in fields.values()
    )


def test_the_values_secrets_yml_names_are_the_ones_redacted(project: Project) -> None:
    environment = {SECRET_NAME: SECRET_VALUE, "UNNAMED": "not_a_secret_value"}

    assert secret_values(project, environment) == expected_encoded_tuple(SECRET_VALUE)
    assert secret_values(project, {}) == ()


def test_only_an_exact_plain_value_stops_counting_as_a_secret(
    project: Project,
) -> None:
    path = project.root / "secrets.yml"
    (entry,) = yaml.safe_load(path.read_text())
    other = "SOURCES__OTHER__TOKEN"
    plain = {**entry, "plain_values": ["first", "last"]}
    path.write_text(yaml.safe_dump([plain, {**entry, "name": other}]))

    # A model's name may hold the word: the build is not refused for it.
    assert secret_values(project, {SECRET_NAME: "first"}) == ()
    # Anything else in the same variable is a secret, a real key among them.
    for value in ("First", "first ", "first,last", "firs", SECRET_VALUE):
        assert secret_values(project, {SECRET_NAME: value})[0] == value
    # The list belongs to one name: the same text is a secret under another.
    assert secret_values(project, {SECRET_NAME: "first", other: "first"}) == (
        expected_encoded_tuple("first")
    )


@pytest.mark.parametrize(
    ("written", "password"),
    [
        ("pg-Secret9", "pg-Secret9"),
        # As a person encodes it, in lowercase, and as Python would not.
        ("p%40ss%2fw%c3%b8rd%21", "p@ss/w\u00f8rd!"),
        # SQLAlchemy reads these up to the @, and libpq the first one.
        ("pa?ss#Word", "pa?ss#Word"),
        ("pa/ss/Word", "pa/ss/Word"),
        ("/abcDEF123xyz", "/abcDEF123xyz"),
        ("0123456789abcdef", "0123456789abcdef"),
    ],
)
@pytest.mark.parametrize("encoded", [False, True])
def test_the_password_in_a_connection_url_is_redacted_by_itself(
    project: Project, written: str, password: str, encoded: bool
) -> None:
    url = f"postgresql://loader:{written}@db.example.com:5432/shop?sslmode=require"
    value = base64.b64encode(url.encode()).decode() if encoded else url
    values = secret_values(project, {SECRET_NAME: value})
    line = f"login failed: {written} | {password} | {quote(password, safe='')} | {url}"
    assert redact(line, values) == (
        "login failed: [redacted] | [redacted] | [redacted] | [redacted]"
    )


@pytest.mark.parametrize("password", ["", "x", "X-1", "first", "warehouse"])
def test_a_url_password_that_may_be_part_of_a_name_is_hidden_in_its_url_alone(
    project: Project, password: str
) -> None:
    # A build record that holds a secret value is refused, so a password a
    # model's name can contain would stop every build.
    url = f"postgresql://loader:{password}@db.example.com/shop"
    values = secret_values(project, {SECRET_NAME: url})
    assert password not in values
    assert redact(f"cannot reach {url}", values) == "cannot reach [redacted]"


@pytest.mark.parametrize(
    "url",
    [
        "https://shop.example.com/a:part-b@c",
        "https://shop.example.com:443/part-b@c",
        "https://[2001:db8::1]:443/part-b@c",
        "postgresql://loader@db.example.com/shop",
    ],
)
def test_a_url_without_a_password_adds_no_part_of_itself(
    project: Project, url: str
) -> None:
    values = secret_values(project, {SECRET_NAME: url})
    assert [value for value in values if value != url and value in url] == []


def test_pem_lines_are_redacted_without_json(project: Project) -> None:
    line = secrets.token_urlsafe(48)
    value = (
        "-----BEGIN " + "PRIVATE KEY-----\n" + line + "\n-----END " + "PRIVATE KEY-----"
    )
    assert line in secret_values(project, {SECRET_NAME: value})


def test_json_field_lines_are_redacted_without_pem_headers(project: Project) -> None:
    line = secrets.token_urlsafe(48)
    value = json.dumps({"private_key": line + "\nshort"})
    values = secret_values(project, {SECRET_NAME: value})
    assert line in values
    assert "short" not in values


@pytest.mark.parametrize(
    "part", ["value", "private_key", "private_key_id", "client_email", "opaque"]
)
@pytest.mark.parametrize("urlsafe", [False, True])
@pytest.mark.parametrize("padded", [False, True])
@pytest.mark.parametrize("width", [0, 64, 76])
def test_encoded_credentials_never_reach_stream_or_records(
    context: JobContext,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    part: str,
    urlsafe: bool,
    padded: bool,
    width: int,
) -> None:
    body = base64.b64encode(secrets.token_bytes(256)).decode()
    fields = {
        "private_key": "-----BEGIN "
        + "PRIVATE KEY-----\n"
        + textwrap.fill(body, 64)
        + "\n-----END "
        + "PRIVATE KEY-----\n",
        "private_key_id": "ÿ?" + secrets.token_hex(24),
        "client_email": secrets.token_hex(24) + "@example.invalid",
    }
    value = (
        "ÿ?" + secrets.token_urlsafe(48)
        if part == "opaque"
        else json.dumps(fields, ensure_ascii=False)
    )
    encode = base64.urlsafe_b64encode if urlsafe else base64.b64encode
    encoded = encode(
        (value if part in ("value", "opaque") else fields[part]).encode()
    ).decode()
    if not padded:
        encoded = encoded.rstrip("=")
    lines = (
        textwrap.wrap(encoded, width, break_on_hyphens=False) if width else [encoded]
    )
    payload = tmp_path / "payload.txt"
    payload.write_text("\n".join("credential: " + line for line in lines))
    context.secret_values = secret_values(context.project, {SECRET_NAME: value})
    result = context.run_step(
        "encoded",
        "dlt_pipeline",
        [
            sys.executable,
            "-c",
            "import pathlib,sys;print(pathlib.Path(sys.argv[1]).read_text())",
            str(payload),
        ],
    )
    stream = capsys.readouterr().out
    assert recorded_tails(context) == [result.output_tail]
    for observed in (stream, result.output_tail):
        assert "[redacted]" in observed
        assert all(line not in observed for line in lines if len(line) >= 4)


@pytest.mark.parametrize(
    "stored",
    [
        "base64_json",
        "urlsafe_json",
        "wrapped_json",
        "base64_pem",
        "literal_pem",
        "literal_field",
    ],
)
def test_decoded_credentials_are_redacted_in_real_steps(
    context: JobContext,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    stored: str,
) -> None:
    lines = [base64.b64encode(secrets.token_bytes(48)).decode() for _ in range(3)]
    pem = (
        "-----BEGIN "
        + "PRIVATE KEY-----\n"
        + "\n".join(lines)
        + "\n-----END "
        + "PRIVATE KEY-----\n"
    )
    fields = {
        "private_key": pem,
        "private_key_id": secrets.token_hex(24),
        "client_email": secrets.token_hex(24) + "@example.invalid",
    }
    value = json.dumps(fields)
    secrets_by_form = {
        "base64_json": base64.b64encode(value.encode()).decode().rstrip("="),
        "urlsafe_json": base64.urlsafe_b64encode(value.encode()).decode(),
        "wrapped_json": textwrap.fill(base64.b64encode(value.encode()).decode(), 76),
        "base64_pem": base64.b64encode(pem.encode()).decode(),
        "literal_pem": pem.replace("\n", r"\n"),
        "literal_field": json.dumps(
            {**fields, "private_key": pem.replace("\n", r"\n")}
        ),
    }
    payload = tmp_path / "payload.txt"
    pem_forms = ("base64_pem", "literal_pem", "literal_field")
    payload.write_text(pem if stored in pem_forms else value)
    context.secret_values = secret_values(
        context.project, {SECRET_NAME: secrets_by_form[stored]}
    )
    result = context.run_step(
        "decoded",
        "dlt_pipeline",
        [
            sys.executable,
            "-c",
            "import pathlib,sys;print(pathlib.Path(sys.argv[1]).read_text())",
            str(payload),
        ],
    )
    stream = capsys.readouterr().out
    for observed in (stream, result.output_tail, *recorded_tails(context)):
        assert "[redacted]" in observed
        assert all(line not in observed for line in lines)
        if stored not in pem_forms:
            assert fields["private_key_id"] not in observed
            assert fields["client_email"] not in observed


def test_live_stream_masks_a_secret_before_the_step_finishes(
    context: JobContext,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    value = secrets.token_urlsafe(48)
    context.secret_values = (value,)
    payload = tmp_path / "payload.txt"
    payload.write_text(value)
    result = context.run_step(
        "stream",
        "dlt_pipeline",
        [
            sys.executable,
            "-c",
            "import pathlib,sys;"
            "print(pathlib.Path(sys.argv[1]).read_text(),flush=True)",
            str(payload),
        ],
    )
    assert capsys.readouterr().out == "[redacted]\n"
    assert result.output_tail == "[redacted]\n"


@pytest.mark.parametrize("stored", ["pem", "escaped_pem", "json"])
@pytest.mark.parametrize("width", [0, 64, 76])
def test_key_body_wraps_are_masked_in_stream_and_records(
    context: JobContext,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    stored: str,
    width: int,
) -> None:
    body = base64.b64encode(secrets.token_bytes(256)).decode()
    pem = (
        "-----BEGIN "
        + "PRIVATE KEY-----\n"
        + textwrap.fill(body, 64)
        + "\n-----END "
        + "PRIVATE KEY-----\n"
    )
    value = {
        "pem": pem,
        "escaped_pem": pem.replace("\n", r"\n"),
        "json": json.dumps({"private_key": pem}),
    }[stored]
    lines = textwrap.wrap(body, width) if width else [body]
    payload = tmp_path / "payload.txt"
    payload.write_text("\n".join("key: " + line for line in lines))
    context.secret_values = secret_values(context.project, {SECRET_NAME: value})
    result = context.run_step(
        "body",
        "dlt_pipeline",
        [
            sys.executable,
            "-c",
            "import pathlib,sys;print(pathlib.Path(sys.argv[1]).read_text())",
            str(payload),
        ],
    )
    for observed in (
        capsys.readouterr().out,
        result.output_tail,
        *recorded_tails(context),
    ):
        assert "[redacted]" in observed
        assert all(line not in observed for line in lines)


@pytest.mark.parametrize("value", ['{"private_key": 123}', "[]", "{broken"])
def test_noncredential_json_is_left_whole(project: Project, value: str) -> None:
    assert secret_values(project, {SECRET_NAME: value}) == expected_encoded_tuple(value)


def test_a_secret_a_step_prints_never_reaches_log_tail(
    context: JobContext, project: Project, monkeypatch: pytest.MonkeyPatch
) -> None:
    pipeline_secret = "SOURCES__LOAD__TEST_TOKEN"
    secrets_path = project.root / "secrets.yml"
    entries = yaml.safe_load(secrets_path.read_text())
    entries[0]["name"] = pipeline_secret
    secrets_path.write_text(yaml.safe_dump(entries, sort_keys=False))
    monkeypatch.setenv(pipeline_secret, SECRET_VALUE)
    context.secret_values = (SECRET_VALUE,)
    child_script = f"""
import os, sys
from urllib.parse import quote
value = os.environ[{pipeline_secret!r}]
print("token is", value)
print("in a url", quote(value, safe=""))
sys.exit(int(sys.argv[1]))
"""
    argv = [sys.executable, "-c", child_script, "0"]
    result = context.run_step("load", "dlt_pipeline", argv)

    (tail,) = recorded_tails(context)
    assert tail == result.output_tail
    assert SECRET_VALUE not in tail
    assert quote(SECRET_VALUE, safe="") not in tail
    assert tail == "token is [redacted]\nin a url [redacted]\n"


def test_a_failing_step_s_error_and_tail_hold_no_secret(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    pipeline_secret = "SOURCES__LOAD__TEST_TOKEN"
    path = context.project.root / "secrets.yml"
    entries = yaml.safe_load(path.read_text())
    entries[0]["name"] = pipeline_secret
    path.write_text(yaml.safe_dump(entries, sort_keys=False))
    monkeypatch.setenv(pipeline_secret, SECRET_VALUE)
    script = PRINT_THE_SECRET.replace(repr(SECRET_NAME), repr(pipeline_secret))
    argv = [sys.executable, "-c", script, "1"]
    with pytest.raises(StepFailed) as raised:
        context.run_step("load", "dlt_pipeline", argv)

    assert SECRET_VALUE not in str(raised.value)
    assert SECRET_VALUE not in raised.value.output_tail
    (tail,) = recorded_tails(context)
    assert SECRET_VALUE not in tail
    assert tail == "token is [redacted]\nin a url [redacted]\n"


def test_a_secret_in_a_job_s_error_never_reaches_the_run(
    database: Database, project: Project
) -> None:
    raise_it = (
        f'raise RuntimeError("token " + os.environ[{SECRET_NAME!r}] + " refused")'
    )
    write_job(project.root, "load_shop", raise_it)

    outcome = execute(project, "load_shop", trigger="schedule", arguments={})

    with psycopg.connect(database.url("jobs_rw")) as connection:
        row = connection.execute("select error from run").fetchone()
    assert row == (outcome.error,)
    assert outcome.error == "RuntimeError: token [redacted] refused"


def test_a_secret_in_a_job_s_import_error_is_printed_and_recorded_redacted(
    database: Database, project: Project, jobs_runner: runner.Runner
) -> None:
    (project.root / "jobs").mkdir()
    (project.root / "jobs" / "load_shop.py").write_text(
        f"import os\nraise RuntimeError('token ' + os.environ[{SECRET_NAME!r}])\n"
    )
    import_error = (
        "the project's jobs/load_shop.py could not be imported: "
        "RuntimeError: token [redacted]"
    )

    # As the crontab asks: the request is kept, and its run records the error.
    asking = mbr("request", "load_shop", "--trigger", "schedule", "--by", "schedule")
    asked = asking.communicate(timeout=30)[0]
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        assert take_and_run(connection, project, GIT_SHA)
        row = connection.execute("select trigger, status, error from run").fetchone()
    jobs_runner.load(project.root)
    running = jobs_runner.console("run", "load_shop")
    ran = running.communicate(timeout=30)[0]

    assert asking.returncode == 0, asked
    assert row == ("schedule", "failed", import_error)
    assert running.returncode == 2
    # The console runs in the jobs image, where the process memory is protected.
    assert ran == import_error + "\n"
    assert SECRET_VALUE not in asked + ran


def test_a_secret_a_job_passes_to_sys_exit_is_recorded_redacted(
    database: Database, project: Project
) -> None:
    # sys.exit() raises SystemExit, which is no Exception: it must end the run,
    # recorded and redacted, not the runner.
    write_job(
        project.root,
        "load_shop",
        f"import sys\nsys.exit('token ' + os.environ[{SECRET_NAME!r}])",
    )

    outcome = execute(project, "load_shop", trigger="manual", arguments={})

    with psycopg.connect(database.url("jobs_rw")) as connection:
        row = connection.execute("select status, error from run").fetchone()
    assert row == ("failed", "SystemExit: token [redacted]")
    assert outcome.error == "SystemExit: token [redacted]"


def test_a_secret_a_job_passes_to_sys_exit_at_import_is_recorded_redacted(
    database: Database, project: Project, jobs_runner: runner.Runner
) -> None:
    (project.root / "jobs").mkdir()
    (project.root / "jobs" / "load_shop.py").write_text(
        f"import os, sys\nsys.exit('token ' + os.environ[{SECRET_NAME!r}])\n"
    )

    jobs_runner.load(project.root)
    running = jobs_runner.console("run", "load_shop")
    ran = running.communicate(timeout=30)[0]

    assert running.returncode == 2
    assert SECRET_VALUE not in ran
    assert "SystemExit: token [redacted]" in ran
