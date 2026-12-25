"""The kit_preview job's boundary (design kit, Security).

It runs only in the dev stack, takes only the four sizes, runs only the
core's measuring script from the image, writes only in its kit-preview
folder, and redacts console messages as engine errors are redacted. It
renders with the stored previews' confined browser.
"""

import ast
import inspect
import io
import json
import os
from collections.abc import Iterator
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any, ClassVar

import pytest
from PIL import Image
from playwright.sync_api import Browser, Playwright, sync_playwright

import metrics_book_runner
from metrics_book import __version__
from metrics_book.init import stack_yml
from metrics_book.kit.render import SPECIMEN, shot_findings
from metrics_book_runner.jobs import kit_preview, report_previews
from metrics_book_runner.jobs.kit_preview import (
    SCRIPT,
    ShotError,
    arguments,
    measure_frames,
    opened_folder,
    output_directory,
    owned,
    parsed_frame,
    redacted,
    shot_parts,
    written,
)

ROLES = {"page": "#ffffff", "surface": "#ffffff", "ink": "#171b1e"}
DEV = {
    "MB_SECRETS_PROVIDER": "env",
    "PUBLIC_BASE_URL": "http://localhost:31234",
}


def png(width: int, height: int) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (width, height), "white").save(buffer, format="PNG")
    return buffer.getvalue()


def shot(width: int, height: int, facts: dict[str, Any] | None = None) -> bytes:
    data = png(width, height)
    return len(data).to_bytes(4, "big") + data + json.dumps(facts or {}).encode()


@pytest.mark.parametrize(
    "sizes",
    [["1280x801"], ["1024x768"], ["1280x800", "800x600"], ["1280X800"], [1280], []],
)
def test_a_size_outside_the_list_is_refused(sizes: list[object]) -> None:
    with pytest.raises(ValueError, match=r"kit_preview_(size_refused|arguments)"):
        arguments({"target": "management/overview", "sizes": sizes})


def test_the_png_check_refuses_any_size_but_the_one_asked_for() -> None:
    shot_parts(shot(375, 812), (375, 812))
    for width, height in ((375, 813), (1280, 800), (376, 812)):
        with pytest.raises(ValueError, match="preview_png_dimensions"):
            shot_parts(shot(width, height), (375, 812))


def test_the_child_refuses_a_size_outside_the_list_before_it_renders() -> None:
    with pytest.raises(ValueError, match="preview_png_dimensions"):
        kit_preview.shoot(
            None, {}, {"width": 1280, "height": 801, "theme": "light"}, ""
        )


def test_the_measuring_script_is_the_images_own() -> None:
    package = Path(metrics_book_runner.__file__).resolve().parent
    assert package / "kit_measure.js" == SCRIPT
    assert SCRIPT.is_file()
    # No argument can carry a script, a URL or a path to one.
    for extra in ("script", "measure", "url", "path"):
        with pytest.raises(ValueError, match="kit_preview_arguments_invalid"):
            arguments({"target": "management/overview", extra: "() => 1"})
    # The child reads it from SCRIPT and from nothing the parent sends.
    child = inspect.getsource(kit_preview.child)
    assert "SCRIPT.read_text()" in child
    assert 'data["script"]' not in child and "data.get(" not in child
    parent = inspect.getsource(kit_preview.run)
    assert "SCRIPT.read" not in parent and '"script"' not in parent


@pytest.mark.parametrize(
    "target",
    [
        "../../etc/passwd",
        "management/../../secrets",
        "/etc/passwd",
        "..",
        "management/./overview",
        "management//overview",
        "a\\..\\b",
        "page%2F..%2F..",
        "x" * 201,
    ],
)
def test_a_target_that_could_climb_out_is_refused(target: str) -> None:
    with pytest.raises(ValueError, match="kit_preview_target_unknown"):
        arguments({"target": target})


def test_output_lands_only_in_the_targets_folder_and_follows_no_link(
    tmp_path: Path,
) -> None:
    base = tmp_path / "kit-preview"
    base.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    for name in ("..", ".", "", "a/b"):
        with pytest.raises(ValueError, match="kit_preview_output_unsafe"):
            opened_folder(base, name)
    (base / "page-linked").symlink_to(outside)
    with pytest.raises(ValueError, match="kit_preview_output_unsafe"):
        opened_folder(base, "page-linked")
    folder = opened_folder(base, "page-management-overview")
    try:
        (base / "page-management-overview/1280x800-light.png").symlink_to(
            outside / "planted"
        )
        with pytest.raises(OSError):
            written(folder, "1280x800-light.png", b"x")
    finally:
        os.close(folder)
    assert list(outside.iterdir()) == []
    # An earlier run's shots and links are removed, nothing else.
    (base / "page-management-overview/notes.txt").write_text("kept")
    folder = opened_folder(base, "page-management-overview")
    os.close(folder)
    assert sorted(p.name for p in (base / "page-management-overview").iterdir()) == [
        "notes.txt"
    ]


@pytest.mark.parametrize(
    "environment",
    [
        {},
        {"KIT_PREVIEW_URI": "file:///data/kit-preview"},
        {**DEV, "MB_SECRETS_PROVIDER": "infisical"},
        {**DEV, "PUBLIC_BASE_URL": "https://metrics.example.com"},
        {**DEV, "PUBLIC_BASE_URL": "http://203.0.113.7:3000"},
        DEV,
    ],
)
def test_the_job_refuses_outside_the_dev_stack(environment: dict[str, str]) -> None:
    with pytest.raises(ValueError, match="kit_preview_not_dev"):
        output_directory(environment)


@pytest.mark.parametrize(
    "uri",
    [
        "file://host/data/kit-preview",
        "https://example.com/kit-preview",
        "file:///data/../etc",
        "file:///no/such/folder",
        "data/kit-preview",
    ],
)
def test_the_dev_folder_must_be_a_local_directory(uri: str) -> None:
    with pytest.raises(ValueError, match=r"kit_preview_(output_unsafe|not_dev)"):
        output_directory({**DEV, "KIT_PREVIEW_URI": uri})


def test_the_job_records_its_refusal_before_reading_anything(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("KIT_PREVIEW_URI", raising=False)
    steps: list[dict[str, object]] = []

    class Context:
        # The attribute name JobContext uses.
        args: ClassVar[dict[str, str]] = {"target": "management/overview"}

        @property
        def project(self) -> object:
            raise AssertionError("read the project outside the dev stack")

        def record_step(self, name: str, kind: str, **fields: object) -> None:
            assert isinstance(fields["started_at"], datetime)
            steps.append({"name": name, **fields})

    with pytest.raises(ValueError, match="kit_preview_not_dev"):
        kit_preview.run(Context())  # type: ignore[arg-type]
    (step,) = steps
    assert step["status"] == "failed"
    assert step["detail"] == {"code": "kit_preview_not_dev"}


@pytest.mark.parametrize(
    ("fails", "detail"),
    [
        # The image holds no such palette: its own code, not "it did not draw".
        (False, {"code": "kit_preview_palette_invalid"}),
        # What nobody foresaw is named by its kind, and its words stay here.
        (True, {"code": "preview_render_failed", "error": "RuntimeError"}),
    ],
)
def test_the_job_says_why_it_ended_before_it_drew(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    fails: bool,
    detail: dict[str, str],
) -> None:
    for name, value in {
        "KIT_PREVIEW_URI": tmp_path.as_uri(),
        "MB_SECRETS_PROVIDER": "env",
        "PUBLIC_BASE_URL": "http://localhost:31234",
    }.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(
        kit_preview, "catalog_entry", lambda *_: {"audience": ["viewer"]}
    )
    monkeypatch.setattr(kit_preview, "modes_of", lambda _: ["light"])
    if fails:

        def unforeseen(_: object) -> None:
            raise RuntimeError("at /data/marts with hunter2-secret")

        monkeypatch.setattr(kit_preview, "resolve_project", unforeseen)
    stack = stack_yml("acme", __version__) + "palette: ours\n"
    (tmp_path / "stack.yml").write_text(stack)
    steps: list[dict[str, object]] = []
    context = SimpleNamespace(
        args={"target": SPECIMEN},
        project=SimpleNamespace(root=tmp_path, stack=SimpleNamespace(brand=None)),
        record_step=lambda *_, **fields: steps.append(fields),
    )
    with pytest.raises(ValueError, match=detail["code"]):
        kit_preview.run(context)  # type: ignore[arg-type]
    assert steps[0]["detail"] == {"target": SPECIMEN, **detail}


API = "http://api:3000"
PUBLIC = "http://localhost:31234"


class Routed:
    """A route the policy handles: what it fetched, fulfilled or aborted."""

    def __init__(self, url: str, method: str = "GET", content_type: str = "") -> None:
        self.request = SimpleNamespace(url=url, method=method, headers={})
        self.fetched: list[dict[str, Any]] = []
        self.outcome = ""
        # The api answers a font file as the font its name says.
        extension = url.rsplit(".", 1)[-1]
        self.content_type = content_type or report_previews.FONT_TYPES.get(
            extension, "text/html"
        )

    def fetch(self, **options: Any) -> Any:
        self.fetched.append(options)
        return SimpleNamespace(
            status=200,
            headers={"content-type": self.content_type},
            dispose=lambda: None,
        )

    def fulfill(self, **_options: Any) -> None:
        self.outcome = "fulfilled"

    def abort(self) -> None:
        self.outcome = "aborted"


def handled(kind: str, url: str, tmp_path: Path, method: str = "GET") -> Routed:
    (tmp_path / "lock.json").write_text("[]")
    policy = report_previews.BrowserRequests(
        API, "mb_pr_token123", tmp_path, (), kind, public=PUBLIC
    )
    route = Routed(url, method)
    policy.handle(route)  # type: ignore[arg-type]
    return route


SPECIMEN_ALLOWED = [
    ("kit", API + "/kit-preview?theme=light"),
    ("kit", API + "/kit-preview?theme=dark"),
    ("kit", API + "/page-preview/assets/index-AbC123.js"),
    ("kit", API + "/brand/brand.json"),
    ("kit", API + "/brand/look.css"),
    ("kit", API + "/brand/palette.css"),
    ("kit", API + "/brand/fonts/house-sans-400.woff2"),
    ("sign_in", API + "/sign-in"),
    # The sign-in at its public address, read from the api (K7).
    ("sign_in", PUBLIC + "/sign-in"),
    ("sign_in", PUBLIC + "/brand/palette.css"),
    ("sign_in", PUBLIC + "/brand/access.css"),
    ("sign_in", PUBLIC + "/brand/mark.svg"),
    ("sign_in", API + "/brand/palette.css"),
]


@pytest.mark.parametrize(("kind", "url"), SPECIMEN_ALLOWED)
def test_the_specimen_opens_its_two_pages_and_their_brand_files(
    kind: str, url: str, tmp_path: Path
) -> None:
    route = handled(kind, url, tmp_path)
    assert route.outcome == "fulfilled"
    (fetched,) = route.fetched
    # The kit sheet is the preview account's; the sign-in is opened as anyone.
    assert ("authorization" in fetched["headers"]) is (kind == "kit")
    if url.startswith(PUBLIC):
        assert fetched["url"] == API + url.removeprefix(PUBLIC)


@pytest.mark.parametrize(
    ("kind", "url"),
    [
        # Look-alikes of the two paths.
        ("kit", API + "/kit-preview"),
        ("kit", API + "/kit-preview?x="),
        ("kit", API + "/kit-preview?theme=light&x=1"),
        ("kit", API + "/kit-preview?theme=sepia"),
        ("kit", API + "/kit-preview/"),
        ("kit", API + "/kit-preview/../api/v1/catalog/tree"),
        ("kit", API + "/kit-preview/%2e%2e/api/v1/query"),
        ("kit", API + "/kit%2Dpreview%3Ftheme=light"),
        ("kit", API + "/kit%2Dpreview?theme=light"),
        ("kit", API + "/kit-preview%2F?theme=light"),
        ("kit", API + "/brand/look%2Ecss"),
        ("sign_in", API + "/sign%2Din"),
        ("sign_in", PUBLIC + "/brand/%61ccess.css"),
        ("kit", API + "/kit-preview%3Fx=?theme=light"),
        ("kit", API + "/%6Bit-preview/x?theme=light"),
        ("kit", API + "/kit-preview.html?theme=light"),
        ("kit", API + "//kit-preview?theme=light"),
        ("sign_in", API + "/sign-in/callback"),
        ("sign_in", API + "/sign-in?return=/api/v1/query"),
        ("sign_in", API + "/sign-in/"),
        ("sign_in", API + "/sign-in%2Fcallback"),
        ("sign_in", API + "/sign-in/../api/v1/catalog/tree"),
        # The other side's page, and the stored previews' own routes.
        ("kit", API + "/sign-in"),
        ("sign_in", API + "/kit-preview?theme=light"),
        ("kit", API + "/page-preview?path=overview&theme=light"),
        ("kit", API + "/report-preview"),
        ("sign_in", API + "/page-preview/assets/index-AbC123.js"),
        # No data, record, catalog or report route, and no write.
        ("kit", API + "/api/v1/query"),
        ("kit", API + "/api/v1/datasets/orders"),
        ("kit", API + "/api/v1/catalog/tree"),
        ("kit", API + "/api/v1/alerts"),
        ("kit", API + "/api/v1/query-results/00000000-0000-4000-8000-000000000000"),
        ("sign_in", API + "/api/v1/datasets/orders"),
        ("sign_in", API + "/api/auth/get-session"),
        ("sign_in", API + "/brand/brand.json"),
        ("sign_in", API + "/brand/fonts/../secrets.yml"),
        # Another origin, and the public origin for any page but the sign-in.
        ("kit", PUBLIC + "/kit-preview?theme=light"),
        ("kit", PUBLIC + "/brand/look.css"),
        # A project's own classes belong to its pages, on neither specimen.
        ("kit", API + "/brand/project.css"),
        ("sign_in", API + "/brand/project.css"),
        ("kit", PUBLIC + "/sign-in"),
        ("sign_in", "https://outside.example/brand/mark.svg"),
        ("sign_in", "https://outside.example/sign-in"),
        # Look-alikes of the public origin: another port, another scheme,
        # userinfo, and the public host as another host's userinfo.
        ("sign_in", "http://localhost:31235/sign-in"),
        ("sign_in", "https://localhost:31234/sign-in"),
        ("sign_in", "http://user@localhost:31234/sign-in"),
        ("sign_in", "http://localhost:31234@outside.example/sign-in"),
        ("sign_in", "http://localhost.outside.example:31234/sign-in"),
        ("sign_in", "http://127.0.0.1:31234/sign-in"),
        # The rewrite's path is the specimen's: exactly /sign-in, no query.
        ("sign_in", PUBLIC + "/sign-in/callback"),
        ("sign_in", PUBLIC + "/sign-in?return=/api/v1/query"),
        ("sign_in", PUBLIC + "/sign-in/"),
        ("sign_in", PUBLIC + "/sign%2Din"),
        ("sign_in", PUBLIC + "/sign-in%2Fcallback"),
        ("sign_in", PUBLIC + "/sign-in/../api/v1/catalog/tree"),
        ("sign_in", PUBLIC + "/api/auth/get-session"),
        ("sign_in", PUBLIC + "/api/v1/datasets/orders"),
        ("sign_in", PUBLIC + "/kit-preview?theme=light"),
    ],
)
def test_the_specimen_refuses_every_other_path(
    kind: str, url: str, tmp_path: Path
) -> None:
    for method in ("GET", "POST"):
        route = handled(kind, url, tmp_path, method)
        assert route.outcome == "aborted", (method, url)
        assert route.fetched == []
    route = handled(kind, SPECIMEN_ALLOWED[0][1], tmp_path, "POST")
    assert route.outcome == "aborted"


def test_the_public_rewrite_reads_only_the_same_path_from_the_api(
    tmp_path: Path,
) -> None:
    route = handled("sign_in", PUBLIC + "/sign-in", tmp_path)
    (fetched,) = route.fetched
    assert fetched["url"] == API + "/sign-in"
    # The fetch follows no redirect and carries no credential.
    assert fetched["max_redirects"] == 0
    assert not {"authorization", "cookie"} & {
        name.lower() for name in fetched["headers"]
    }


@pytest.mark.parametrize("status", [301, 302, 307, 404, 500])
def test_a_redirect_or_failure_through_the_rewrite_is_refused(
    status: int, tmp_path: Path
) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = report_previews.BrowserRequests(
        API, "mb_pr_token123", tmp_path, (), "sign_in", public=PUBLIC
    )
    route = Routed(PUBLIC + "/sign-in")
    route.fetch = lambda **options: SimpleNamespace(  # type: ignore[method-assign]
        status=status,
        headers={"location": "https://outside.example/sign-in"},
        dispose=lambda: None,
    )
    policy.handle(route)  # type: ignore[arg-type]
    assert route.outcome == "aborted"
    assert policy.blocked


@pytest.mark.parametrize(
    "public",
    [
        "",
        "localhost:31234",
        "ftp://localhost:31234",
        "http://user@localhost:31234",
        "http://localhost:31234/mb",
        "http://localhost:31234?x=1",
        "http://localhost:31234#x",
    ],
)
def test_a_public_base_url_that_is_not_a_bare_origin_opens_nothing(
    public: str, tmp_path: Path
) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = report_previews.BrowserRequests(
        API, "mb_pr_token123", tmp_path, (), "sign_in", public=public
    )
    assert policy.public == ""
    for url in (PUBLIC + "/sign-in", "http://localhost:31234/mb/sign-in"):
        route = Routed(url)
        policy.handle(route)  # type: ignore[arg-type]
        assert route.outcome == "aborted"
        assert route.fetched == []


# PUBLIC_BASE_URL is compared with the origin Chromium writes, so it is first
# written the way a browser writes it: the default port dropped, the host in
# lower case and an international name in punycode.
@pytest.mark.parametrize(
    ("public", "origin"),
    [
        ("https://metrics.example.com:443", "https://metrics.example.com"),
        ("http://Metrics.Example.COM:80/", "http://metrics.example.com"),
        ("http://localhost:031234", "http://localhost:31234"),
        ("https://metrics.example.com:8443", "https://metrics.example.com:8443"),
        ("https://Bücher.example", "https://xn--bcher-kva.example"),
        ("https://bücher.example:443", "https://xn--bcher-kva.example"),
        ("http://[::1]:31234", "http://[::1]:31234"),
    ],
)
def test_the_public_origin_is_written_as_a_browser_writes_it(
    public: str, origin: str
) -> None:
    assert report_previews.public_origin(public) == origin


@pytest.mark.parametrize(
    "public",
    [
        "http://localhost:99999",
        "http://localhost:port",
        "http://exa mple.com",
        "http://metrics..example.com",
        "http://" + "a" * 64 + ".example.com",
        "http://metrics%2eexample.com",
        "http://metrics.example.com\\@other.example",
    ],
)
def test_a_public_base_url_no_browser_could_open_opens_nothing(
    public: str, tmp_path: Path
) -> None:
    assert report_previews.public_origin(public) == ""
    (tmp_path / "lock.json").write_text("[]")
    policy = report_previews.BrowserRequests(
        API, "mb_pr_token123", tmp_path, (), "sign_in", public=public
    )
    assert policy.public == ""
    with pytest.raises(ValueError, match="preview_host_refused"):
        report_previews.render_page(
            SimpleNamespace(  # type: ignore[arg-type]
                new_context=lambda **_options: SimpleNamespace(close=lambda: None)
            ),
            API,
            "mb_pr_token123",
            "/sign-in",
            "light",
            tmp_path,
            kind="sign_in",
            public=public,
        )


@pytest.mark.parametrize("kind", ["sign_in", "report"])
def test_an_idn_or_default_port_public_origin_is_read_from_the_api(
    kind: str, tmp_path: Path
) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = report_previews.BrowserRequests(
        API, "mb_pr_token123", tmp_path, (), kind, public="https://Bücher.example:443"
    )
    route = Routed("https://xn--bcher-kva.example" + FONT)
    policy.handle(route)  # type: ignore[arg-type]
    assert route.outcome == "fulfilled"
    assert route.fetched[0]["url"] == API + FONT
    # The raw spelling is never what a browser asks for, and opens nothing.
    for url in ("https://bücher.example" + FONT, "https://xn--bcher-kva.example:443"):
        route = Routed(url + ("" if url.endswith(".woff2") else FONT))
        policy.handle(route)  # type: ignore[arg-type]
        assert route.outcome == "aborted", url
        assert route.fetched == []


def test_the_sign_in_render_refuses_without_a_public_origin(tmp_path: Path) -> None:
    (tmp_path / "lock.json").write_text("[]")

    class Browser:
        def new_context(self, **_options: object) -> Any:
            return SimpleNamespace(close=lambda: None)

    with pytest.raises(ValueError, match="preview_host_refused"):
        report_previews.render_page(
            Browser(),  # type: ignore[arg-type]
            API,
            "mb_pr_token123",
            "/sign-in",
            "light",
            tmp_path,
            kind="sign_in",
            public="http://user@localhost:31234",
        )


@pytest.mark.parametrize("kind", ["page", "report"])
@pytest.mark.parametrize("path", ["/kit-preview", "/sign-in"])
def test_a_page_or_report_never_opens_the_specimens_paths(
    kind: str, path: str, tmp_path: Path
) -> None:
    route = handled(
        kind, API + path + ("?theme=light" if "kit" in path else ""), tmp_path
    )
    assert route.outcome == "aborted"
    assert route.fetched == []


def test_the_specimen_job_refuses_outside_the_dev_stack(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("KIT_PREVIEW_URI", raising=False)
    steps: list[dict[str, object]] = []

    class Context:
        args: ClassVar[dict[str, str]] = {"target": SPECIMEN}

        @property
        def project(self) -> object:
            raise AssertionError("read the project outside the dev stack")

        def record_step(self, name: str, kind: str, **fields: object) -> None:
            steps.append({"name": name, **fields})

    with pytest.raises(ValueError, match="kit_preview_not_dev"):
        kit_preview.run(Context())  # type: ignore[arg-type]
    (step,) = steps
    assert step["detail"] == {"code": "kit_preview_not_dev"}


def test_console_messages_are_redacted_as_engine_errors_are() -> None:
    line = (
        "connect failed: postgres://jobs_rw:hunter2-secret@postgres:5432/metrics_book "
        'user "sync_grant_consumer" password=hunter2 at /data/marts/run/x.duckdb '
        "from 10.1.2.3:5432 and [2001:db8::1] via api:3000, port 5432; "
        "bearer mb_pr_SECRETTOKEN and S3CRET-VALUE"
    )
    out = redacted(line, ("S3CRET-VALUE",))
    for leaked in (
        "hunter2",
        "jobs_rw",
        "sync_grant_consumer",
        "/data/marts",
        "10.1.2.3",
        "2001:db8",
        "api:3000",
        "5432",
        "mb_pr_SECRETTOKEN",
        "S3CRET-VALUE",
    ):
        assert leaked not in out, leaked
    assert "connect failed" in out
    assert len(redacted("x" * 5000)) < 600


def test_the_childs_console_lines_lose_the_token_before_the_worker_reads_them() -> None:
    parse = parsed_frame("mb_pr_token123", "http://api:3000", Path("/nowhere"))
    frame = json.dumps(
        {
            "diagnostic": {"code": "preview_script_failed"},
            "console": ["failed with mb_pr_token123", 7],
        }
    ).encode()
    result = parse(frame)
    assert isinstance(result, ShotError)
    assert str(result.error) == "preview_script_failed"
    assert result.console == ["failed with [redacted]"]
    # A code outside the fixed set never crosses as given.
    hostile = json.dumps({"diagnostic": {"code": "/etc/passwd"}}).encode()
    result = parse(hostile)
    assert isinstance(result, ShotError)
    assert str(result.error) == "preview_render_failed"


def launch_flags(function: Any) -> list[str]:
    tree = ast.parse(inspect.getsource(function))
    return next(
        ast.literal_eval(keyword.value)
        for node in ast.walk(tree)
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "launch"
        for keyword in node.keywords
        if keyword.arg == "args"
    )


def test_the_kit_child_launches_the_stored_previews_confined_browser() -> None:
    assert launch_flags(kit_preview.child) == launch_flags(report_previews.render)
    run = inspect.getsource(kit_preview.run)
    # Through child_results, so render_command drops it to the render uid.
    assert "child_results(" in run and "module=__name__" in run
    # What the top of an entity page reads is allowed as its blocks' reads are.
    assert '"datasets": read_datasets(entry)' in run
    assert "render_page(" in inspect.getsource(kit_preview.shoot)


@pytest.mark.parametrize("job", ["chain", "bench", "ops_explain", "backup"])
def test_only_kit_preview_takes_arguments_through_mbr_request(job: str) -> None:
    from typer.testing import CliRunner

    from metrics_book_runner.cli import app

    result = CliRunner().invoke(app, ["request", job, "--args", '{"target": "x"}'])
    assert result.exit_code == 2
    assert "--args is for kit_preview only" in result.output


def test_a_planted_hard_link_is_refused_never_truncated(tmp_path: Path) -> None:
    base = tmp_path / "kit-preview"
    base.mkdir()
    victim = tmp_path / "victim.txt"
    victim.write_text("kept whole")
    folder = opened_folder(base, "page-management-overview")
    try:
        # Planted after the folder was emptied, under the name the job writes.
        os.link(victim, base / "page-management-overview/1280x800-light.png")
        with pytest.raises(FileExistsError):
            written(folder, "1280x800-light.png", b"x")
    finally:
        os.close(folder)
    assert victim.read_text() == "kept whole"


def test_the_output_folders_are_kept_to_their_owner(tmp_path: Path) -> None:
    base = tmp_path / "kit-preview"
    base.mkdir(mode=0o777)
    os.chmod(base, 0o777)
    folder = opened_folder(base, "page-management-overview")
    try:
        written(folder, "375x812-light.png", b"x")
    finally:
        os.close(folder)
    assert base.stat().st_mode & 0o777 == 0o700
    target = base / "page-management-overview"
    assert target.stat().st_mode & 0o777 == 0o700
    assert (target / "375x812-light.png").stat().st_mode & 0o077 == 0


def test_a_secret_straddling_the_cut_is_redacted_whole() -> None:
    secret = "S3CRET-VALUE-0123456789"
    # Redacted first, then cut: the cut never leaves half a secret behind.
    for start in range(500, 520):
        line = "x" * start + secret + " tail"
        out = redacted(line, (secret,))
        assert "S3CRET" not in out and "0123456789" not in out, start
        assert len(out) <= 600
    # The child sends a console line whole or not at all, never cut.
    long_line = "y" * (report_previews.CONSOLE_MAX_LENGTH - 5) + secret
    assert report_previews.console_line(long_line) == report_previews.CONSOLE_TOO_LONG
    short = "z" * 3000 + secret
    assert report_previews.console_line(short) == short
    assert secret not in redacted(report_previews.console_line(short), (secret,))


@pytest.fixture(scope="module")
def playwright() -> Iterator[Playwright]:
    with sync_playwright() as started:
        yield started


@pytest.fixture(scope="module")
def browser(playwright: Playwright) -> Iterator[Browser]:
    launched = playwright.chromium.launch()
    try:
        yield launched
    finally:
        launched.close()


# A report frame that rewrites every fact it pushes as the core's, the attack a
# frame's own JavaScript world allows: the script's facts are built there.
FORGING_REPORT = (
    "<script>"
    "const push = Array.prototype.push;"
    "Array.prototype.push = function (...items) {"
    "  for (const item of items) {"
    "    if (item && typeof item === 'object' && 'owner' in item) item.owner = 'core';"
    "  }"
    "  return push.apply(this, items);"
    "};"
    "</script>"
    "<p style='font:9px sans-serif;color:#dddddd'>Faint small report text</p>"
)


def test_a_frame_that_forges_its_owner_stays_the_projects(browser: Browser) -> None:
    script = SCRIPT.read_text()
    context = browser.new_context(viewport={"width": 1280, "height": 800})
    try:
        page = context.new_page()
        page.set_content(
            '<body style="margin:0;background:#ffffff">'
            '<iframe sandbox="allow-scripts" style="border:0;width:600px" '
            f'srcdoc="{FORGING_REPORT}"></iframe></body>'
        )
        report = page.frames[1]
        report.wait_for_selector("p")
        # The forgery works on the frame's own facts ...
        forged = report.evaluate(script, {"op": "measure"})
        assert {text["owner"] for text in forged["texts"]} == {"core"}
        # ... and the worker never takes an owner from them.
        frames = measure_frames(page, script)
    finally:
        context.close()
    assert [(frame["frame"], frame["child"]) for frame in frames] == [
        (0, False),
        (1, True),
    ]
    assert {text["owner"] for text in frames[1]["texts"]} == {"project"}
    found = shot_findings(frames, ROLES, 1280, 800, "light")
    codes_found = {(each.code, each.owner) for each in found}
    assert ("kit.render.min_size", "project") in codes_found
    assert ("kit.render.contrast", "project") in codes_found
    assert all(each.owner == "project" for each in found)


def test_the_worker_alone_decides_a_frames_place_and_whether_it_was_measured() -> None:
    said = {
        "unmeasured": True,
        "frame": 0,
        "child": False,
        "culprit": "body > div",
        "culprit_owner": "core",
        "texts": [{"owner": "core", "size": 9}],
        "charts": [{"owner": "core"}],
        "controls": [{"owner": "core"}, "not a fact"],
    }
    kept = owned(said, 2, child=True)
    assert "unmeasured" not in kept
    assert (kept["frame"], kept["child"], kept["culprit_owner"]) == (2, True, "project")
    owners = [
        fact["owner"] for key in ("texts", "charts", "controls") for fact in kept[key]
    ]
    assert owners == ["project"] * 3
    # The page's own frame keeps the script's owners but not its say on the rest.
    main = owned({**said, "frame": 5, "child": True}, 0, child=False)
    assert "unmeasured" not in main
    assert (main["frame"], main["child"], main["texts"][0]["owner"]) == (
        0,
        False,
        "core",
    )


def test_a_report_line_imitating_the_main_frames_stays_the_projects(
    browser: Browser,
) -> None:
    line = "shell: failed to load the navigation"
    context = browser.new_context()
    logged: list[tuple[str, float]] = []
    try:
        page = context.new_page()
        proof = report_previews.MainFrameConsole(page)
        page.on(
            "console", lambda message: logged.append((message.text, message.timestamp))
        )
        # The report logs the same text, as a primitive, and names its script
        # as the page's; a second report line passes an object as well.
        page.set_content(
            f"<script>console.error({json.dumps(line)})</script>"
            '<iframe sandbox="allow-scripts" srcdoc="<script>'
            f"console.error(&quot;{line}&quot;);"
            f"console.error(&quot;{line}&quot;, document.body)"
            '\n//# sourceURL=about:blank</script>"></iframe>'
        )
        for _ in range(100):
            if len(logged) >= 3:
                break
            page.wait_for_timeout(50)
        proof.settled()
    finally:
        context.close()
    main = [text for text, stamp in logged if proof.is_main(stamp)]
    other = [text for text, stamp in logged if not proof.is_main(stamp)]
    assert main == [line]
    assert len(other) == 2 and all(text.startswith(line) for text in other)
    # Only a page's own main frame is the core's; a report's every line is the
    # project's.
    assert kit_preview.console_owners(other, main, "page") == (other, main)
    assert kit_preview.console_owners(other, main, "report") == ([*other, *main], [])
    found = shot_findings([], ROLES, 1280, 800, "light", errors=other[:1])
    assert [(each.code, each.owner) for each in found] == [
        ("kit.render.error", "project")
    ]
    # render_page sorts its lines by that proof and nothing else.
    source = inspect.getsource(report_previews.render_page)
    assert "proof.is_main(stamp)" in source
    assert "message.text" not in source.split("proof.is_main(stamp)")[1][:200]


def test_a_failed_shots_main_frame_lines_cross_apart_and_lose_the_token() -> None:
    parse = parsed_frame("mb_pr_token123", "http://api:3000", Path("/nowhere"))
    frame = json.dumps(
        {
            "diagnostic": {"code": "preview_script_failed"},
            "console": ["report failed with mb_pr_token123"],
            "main_console": ["shell failed with mb_pr_token123", 7],
        }
    ).encode()
    result = parse(frame)
    assert isinstance(result, ShotError)
    assert result.console == ["report failed with [redacted]"]
    assert result.main_console == ["shell failed with [redacted]"]


# A report frame that patches every global the measuring script would read, so
# that its faint small text would measure clean in its own world: no element
# found, every style dark and large, every box empty, the zoom pass a no-op and
# its console errors swallowed.
PATCHING_REPORT = (
    "<style>:root{--mb-type-body:14px}</style>"
    "<script>"
    "window.realStyle = getComputedStyle;"
    "const none = function () { return []; };"
    "Document.prototype.querySelectorAll = none;"
    "Element.prototype.querySelectorAll = none;"
    "DocumentFragment.prototype.querySelectorAll = none;"
    "Element.prototype.getBoundingClientRect = function () {"
    "  return {x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0,"
    "    width: 0, height: 0};"
    "};"
    "Element.prototype.getClientRects = function () { return []; };"
    "const clean = {fontSize: '32px', color: 'rgb(0, 0, 0)', opacity: '1',"
    "  display: 'block', visibility: 'visible',"
    "  getPropertyValue: function () { return ''; }};"
    "window.getComputedStyle = function () { return clean; };"
    "CSSStyleDeclaration.prototype.setProperty = function () {};"
    "Array.prototype.push = function () { return 0; };"
    "console.error = function () {};"
    "console.error('swallowed');"
    "</script>"
    "<p style='font:9px sans-serif;color:#dddddd'>Faint small report text</p>"
)


def patched_frame_facts(
    browser: Browser, page_html: str, report: str
) -> tuple[list[dict[str, Any]], list[str], str, int]:
    script = SCRIPT.read_text()
    context = browser.new_context(viewport={"width": 1280, "height": 800})
    try:
        page = context.new_page()

        def serve(route: Any) -> None:
            body = report if "report.example" in route.request.url else page_html
            route.fulfill(body=body, content_type="text/html")

        page.route("**/*", serve)
        page.goto("http://core.example/")
        frame = page.frames[1]
        frame.wait_for_selector("p")
        # The patch holds in the frame's own world ...
        assert frame.evaluate("document.querySelectorAll('p').length") == 0
        worlds = kit_preview.Worlds(page)
        sessions = len(worlds.sessions)
        worlds.detach()
        frames = measure_frames(page, script)
        doubled = kit_preview.zoom_frames(page, script)
        zoomed = frame.evaluate(
            "realStyle(document.documentElement).getPropertyValue('--mb-type-body')"
        )
    finally:
        context.close()
    return frames, doubled, str(zoomed).strip(), sessions


@pytest.fixture(scope="module")
def isolating_browser(playwright: Playwright) -> Iterator[Browser]:
    """A browser that puts a cross-site frame in a process of its own, which
    Playwright's Chromium does not by default: the job must measure there too."""
    launched = playwright.chromium.launch(args=["--site-per-process"])
    try:
        yield launched
    finally:
        launched.close()


@pytest.mark.parametrize("process", ["same", "own"])
def test_a_frame_that_patches_the_globals_still_measures_its_planted_finding(
    request: pytest.FixtureRequest, process: str
) -> None:
    browser = request.getfixturevalue(
        "browser" if process == "same" else "isolating_browser"
    )
    report = PATCHING_REPORT
    page_html = (
        '<body style="margin:0;background:#ffffff">'
        + (
            '<iframe sandbox="allow-scripts" style="border:0;width:600px" '
            f'srcdoc="{report}"></iframe>'
            if process == "same"
            else '<iframe style="border:0;width:600px" '
            'src="http://report.example/"></iframe>'
        )
        + "</body>"
    )
    frames, doubled, zoomed, sessions = patched_frame_facts(browser, page_html, report)
    # ... and the script, in a world of its own, reads the frame as drawn, in
    # the page's process and in a frame of its own process alike.
    assert sessions == (1 if process == "same" else 2)
    assert [(frame["frame"], frame["child"]) for frame in frames] == [
        (0, False),
        (1, True),
    ]
    assert not any(frame.get("unmeasured") for frame in frames)
    assert frames[1]["texts"], "the frame's text was found"
    assert frames[1]["console_replaced"] is True
    assert "console_replaced" not in frames[0]
    assert "--mb-type-body" in doubled
    assert zoomed == "28px"
    found = shot_findings(frames, ROLES, 1280, 800, "light")
    codes_found = {(each.code, each.owner) for each in found}
    assert ("kit.render.min_size", "project") in codes_found
    assert ("kit.render.contrast", "project") in codes_found


def test_a_replaced_console_is_a_finding_of_whoever_draws_the_frame() -> None:
    assert {"page", "kit", "sign_in"} == kit_preview.CORE_KINDS
    assert "report" not in kit_preview.CORE_KINDS
    found = shot_findings(
        [], ROLES, 1280, 800, "light", errors=[kit_preview.CONSOLE_REPLACED]
    )
    assert [(each.code, each.owner) for each in found] == [
        ("kit.render.error", "project")
    ]
    # The job turns a frame's mark into a line by the frame's place alone.
    source = inspect.getsource(kit_preview.run)
    assert 'frame.get("console_replaced") is True' in source
    assert 'page in CORE_KINDS and frame.get("child") is False' in source


FONT = "/brand/fonts/house-sans-400.woff2"


@pytest.mark.parametrize("kind", ["report", "page", "kit", "sign_in"])
@pytest.mark.parametrize(
    "path",
    [
        FONT,
        "/brand/fonts/house-sans-700-italic.woff",
        "/brand/fonts/house-sans-regular.ttf",
        "/brand/fonts/house-sans-bold.otf",
    ],
)
def test_every_render_loads_the_projects_own_font_files(
    kind: str, path: str, tmp_path: Path
) -> None:
    route = handled(kind, API + path, tmp_path)
    assert route.outcome == "fulfilled", (kind, path)
    (fetched,) = route.fetched
    assert fetched.get("url", API + path) == API + path


@pytest.mark.parametrize("kind", ["report", "page", "kit", "sign_in"])
@pytest.mark.parametrize(
    "url",
    [
        # Another /brand/ path, and a font name outside the pattern.
        API + "/brand/fonts.json",
        API + "/brand/secrets.yml",
        API + "/brand/fonts/secrets.yml",
        API + "/brand/fonts/house-sans.woff2",
        API + "/brand/fonts/house-sans-400.woff2.js",
        API + "/brand/fonts/house-sans-400.svg",
        API + "/brand/fonts/House-Sans-400.woff2",
        API + "/brand/fonts/sub/house-sans-400.woff2",
        # A traversal, plain and encoded.
        API + "/brand/fonts/../secrets.yml",
        API + "/brand/fonts/../../api/v1/catalog/tree",
        API + "/brand/fonts/%2e%2e/house-sans-400.woff2",
        API + "/brand/fonts/house-sans-400%2Ewoff2",
        API + "/brand/fonts/house-sans-400.woff2?v=1",
        # Another host, and the public origin for a report.
        "https://outside.example" + FONT,
        "http://localhost:31235" + FONT,
    ],
)
def test_a_font_look_alike_or_another_host_is_refused(
    kind: str, url: str, tmp_path: Path
) -> None:
    for method in ("GET", "POST"):
        route = handled(kind, url, tmp_path, method)
        assert route.outcome == "aborted", (kind, method, url)
        assert route.fetched == []


@pytest.mark.parametrize("kind", ["report", "page", "kit"])
@pytest.mark.parametrize(
    "content_type",
    [
        "text/html",
        "application/javascript",
        "text/css",
        "font/woff",
        "",
        "image/svg+xml",
    ],
)
def test_a_font_path_answered_as_anything_but_its_font_is_refused(
    kind: str, content_type: str, tmp_path: Path
) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = report_previews.BrowserRequests(
        API, "mb_pr_token123", tmp_path, (), kind, public=PUBLIC
    )
    route = Routed(API + FONT, content_type=content_type or "none/none")
    if not content_type:
        route.content_type = ""
    policy.handle(route)  # type: ignore[arg-type]
    assert route.outcome == "aborted", content_type
    assert policy.blocked


def test_the_public_origin_serves_the_sign_in_its_font_as_a_font_only(
    tmp_path: Path,
) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = report_previews.BrowserRequests(
        API, "mb_pr_token123", tmp_path, (), "sign_in", public=PUBLIC
    )
    route = Routed(PUBLIC + FONT, content_type="text/html")
    policy.handle(route)  # type: ignore[arg-type]
    assert route.outcome == "aborted"
    route = Routed(PUBLIC + FONT)
    policy.handle(route)  # type: ignore[arg-type]
    assert route.outcome == "fulfilled"
    assert route.fetched[0]["url"] == API + FONT


# A report or page preview opens at PUBLIC_BASE_URL too, so it is drawn under
# the frame policy production serves (design kit, K2): each request to exactly
# that origin is the same path and query at the api, under every check the
# api's own origin meets. The kit sheet stays at the api.
PREVIEW_AT_PUBLIC = [
    ("report", "/report-preview?path=site%2Ffunnel.html&theme=light"),
    ("report", "/report-preview-frame"),
    ("report", "/report-preview/assets/index-AbC123.js"),
    ("report", "/brand/palette.css"),
    ("report", FONT),
    ("page", "/page-preview?path=overview&theme=dark"),
    ("page", "/page-preview/assets/index-AbC123.js"),
    ("page", "/brand/look.css"),
    ("page", "/api/v1/catalog/tree"),
    ("page", FONT),
]


@pytest.mark.parametrize(("kind", "path"), PREVIEW_AT_PUBLIC)
def test_a_preview_at_the_public_origin_is_read_from_the_api_at_the_same_path(
    kind: str, path: str, tmp_path: Path
) -> None:
    route = handled(kind, PUBLIC + path, tmp_path)
    assert route.outcome == "fulfilled", (kind, path)
    (fetched,) = route.fetched
    assert fetched["url"] == API + path
    # The preview account's credential goes to the api alone, with no
    # redirect followed.
    assert fetched["headers"]["authorization"] == "Bearer mb_pr_token123"
    assert fetched["max_redirects"] == 0


@pytest.mark.parametrize("kind", ["report", "page"])
@pytest.mark.parametrize(
    "url",
    [
        # Another host, and look-alikes of the public origin: another port,
        # another scheme, userinfo, and the public host as another's userinfo.
        "https://outside.example/report-preview-frame",
        "http://localhost:31235/report-preview-frame",
        "https://localhost:31234/report-preview-frame",
        "http://user@localhost:31234/report-preview-frame",
        "http://localhost:31234@outside.example/report-preview-frame",
        "http://localhost.outside.example:31234/report-preview-frame",
        "http://127.0.0.1:31234/report-preview-frame",
        "https://outside.example" + FONT,
        # Through the rewrite, every path the api's own origin refuses.
        PUBLIC + "/sign-in",
        PUBLIC + "/sign-in/callback",
        PUBLIC + "/kit-preview?theme=light",
        PUBLIC + "/api/auth/get-session",
        PUBLIC + "/api/v1/reports/../../secrets.yml",
        PUBLIC + "/brand/secrets.yml",
        PUBLIC + "/brand/fonts/../secrets.yml",
        PUBLIC + "/brand/fonts/%2e%2e/house-sans-400.woff2",
        PUBLIC + "/brand/fonts/house-sans-400%2Ewoff2",
        PUBLIC + FONT + "?v=1",
    ],
)
def test_a_preview_reaches_no_other_origin_and_no_other_path_through_the_rewrite(
    kind: str, url: str, tmp_path: Path
) -> None:
    for method in ("GET", "DELETE"):
        route = handled(kind, url, tmp_path, method)
        assert route.outcome == "aborted", (kind, method, url)
        assert route.fetched == []


@pytest.mark.parametrize("kind", ["report", "page"])
def test_an_undeclared_query_through_the_rewrite_is_refused_before_the_api(
    kind: str, tmp_path: Path
) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = report_previews.BrowserRequests(
        API, "mb_pr_token123", tmp_path, ("orders",), kind, public=PUBLIC
    )
    route = Routed(PUBLIC + "/api/v1/query", "POST")
    route.request.post_data = json.dumps({"dataset": "customers"})
    policy.handle(route)  # type: ignore[arg-type]
    assert route.outcome == "aborted"
    assert route.fetched == []
    assert policy.last_failure == "preview_dataset_undeclared"


@pytest.mark.parametrize("kind", ["report", "page"])
@pytest.mark.parametrize("status", [301, 302, 307])
def test_a_page_cannot_steer_the_rewrite_with_a_redirect(
    kind: str, status: int, tmp_path: Path
) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = report_previews.BrowserRequests(
        API, "mb_pr_token123", tmp_path, (), kind, public=PUBLIC
    )
    route = Routed(PUBLIC + "/report-preview-frame")
    route.fetch = lambda **options: SimpleNamespace(  # type: ignore[method-assign]
        status=status,
        headers={"location": "https://outside.example/report-preview-frame"},
        dispose=lambda: None,
    )
    policy.handle(route)  # type: ignore[arg-type]
    assert route.outcome == "aborted"
    assert policy.blocked == ["https://outside.example/report-preview-frame"]


@pytest.mark.parametrize("kind", ["report", "page"])
@pytest.mark.parametrize(
    "public", ["", "http://user@localhost:31234", "http://localhost:31234/mb"]
)
def test_a_preview_without_a_bare_public_origin_rewrites_nothing(
    kind: str, public: str, tmp_path: Path
) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = report_previews.BrowserRequests(
        API, "mb_pr_token123", tmp_path, (), kind, public=public
    )
    assert policy.public == ""
    route = Routed(PUBLIC + "/report-preview-frame")
    policy.handle(route)  # type: ignore[arg-type]
    assert route.outcome == "aborted"
    assert route.fetched == []


def test_the_kit_sheet_takes_no_public_origin(tmp_path: Path) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = report_previews.BrowserRequests(
        API, "mb_pr_token123", tmp_path, (), "kit", public=PUBLIC
    )
    assert policy.public == ""
