"""A printed statement, read back from the PDF the export job makes.

The CSS rules of print mode (apps/web/src/pages/print.css) are pinned by a unit
test; this one pins the result. The probe page, written by
apps/web/scripts/report-preview-server.ts, is a statement with trends, pivots and a
table, and spacers that set where the pages break. The export runs in the jobs
image's Chromium and the PDF's own text is read: no control of any block is on
paper, and no section heading ends a page.
"""

import re
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote

from jobs.pdf_text import pdf_text, squash

ROOT = Path(__file__).resolve().parents[4]
# A shoe the sample shop sells in every month, so each block has rows to print.
PAGE = "print_probe/prd_0222"
# Every section of the probe page, in order.
TITLES = [
    "Filler A",
    "Trend one",
    "Filler B",
    "Pivot one",
    "Filler C",
    "Trend two",
    "Pivot two",
    "Filler D",
    "Trend three",
    "Filler E",
    "Frame one",
    "Filler F",
    "Frame two",
    "Filler G",
    "Frame three",
    "Filler H",
    "Frame four",
    "Orders of this product",
]
# What a reader presses on a screen: the second metric's tab (the first metric
# is the one drawn), the table's and the pivot's download, search and sort.
CONTROLS = [
    "Number of orders",
    "Download CSV",
    "Search rows",
    "Sort rows",
    "Show every point",
]


def export_pdf(
    preview_stack,
    monkeypatch,
    image_render_child,
    page: str,
    filters: dict[str, list[str]] | None = None,
    opened_as: str | None = None,
) -> bytes:
    """The PDF of `page`; `opened_as` is a key, as stored, that takes the place
    of the page's own once the export is queued."""
    import httpx
    import psycopg

    from metrics_book_runner.jobs import page_exports

    origin = str(preview_stack["origin"])
    database = (
        f"127.0.0.1:{preview_stack['database_port']}/{preview_stack['database_name']}"
    )
    monkeypatch.setenv("REPORT_PREVIEW_API_URL", origin)
    monkeypatch.setenv(
        "REPORT_PREVIEW_ASSETS_URI",
        (ROOT / ".metrics_book/state/preview-assets").as_uri(),
    )
    monkeypatch.setattr(page_exports, "render_child", image_render_child)
    with (
        httpx.Client(
            base_url=origin, trust_env=False, timeout=60, headers={"origin": origin}
        ) as person,
        psycopg.connect(
            f"postgresql://jobs_rw:jobs_rw_test@{database}", autocommit=True
        ) as worker,
    ):
        signed = person.post(
            "/api/auth/dev/sign-in", json={"email": "dev@metrics-book.test"}
        )
        assert signed.status_code == 200, signed.text
        queued = person.post(
            f"/api/v1/pages/{quote(page)}/export",
            json={"format": "pdf", "filters": filters or {}},
        )
        assert queued.status_code == 202, queued.text
        export_id = str(queued.json()["export_id"])
        if opened_as is not None:
            _, own = page.split("/", 1)
            # As the app writes a key in a path (page-filters.ts, keySegment).
            segment = opened_as.replace("%", "%25").replace("/", "%2F")
            with psycopg.connect(
                f"postgresql://migrator:migrator_test@{database}", autocommit=True
            ) as owner:
                changed = owner.execute(
                    "update page_export set page=replace(page,%s,%s),"
                    "parameter=replace(parameter,%s,%s),required_filters="
                    "replace(required_filters::text,%s,%s)::jsonb where id=%s",
                    (own, segment, own, opened_as, own, opened_as, export_id),
                )
                assert changed.rowcount == 1
        page_exports.run(
            SimpleNamespace(
                args={"export_id": export_id},
                connection=worker,
                git_sha=str(preview_stack["git_sha"]),
                record_step=lambda *_, **__: None,
            )
        )
    with psycopg.connect(
        f"postgresql://migrator:migrator_test@{database}", autocommit=True
    ) as owner:
        row = owner.execute(
            "select status,file from page_export where id=%s", (export_id,)
        ).fetchone()
    assert row is not None and row[0] == "done", row
    return bytes(row[1])


def test_a_printed_statement_has_no_controls_and_no_heading_at_a_page_foot(
    preview_stack, monkeypatch, image_render_child, tmp_path
) -> None:
    pdf = export_pdf(preview_stack, monkeypatch, image_render_child, PAGE)
    (tmp_path / "statement.pdf").write_bytes(pdf)
    pages = [squash("".join(runs)) for runs in pdf_text(pdf)]
    # The page counter paints first on every page; drop it and read the content.
    content = [re.sub(r"^Page\d+of\d+", "", page) for page in pages]
    assert len(content) >= 3, content
    everything = "".join(content)
    # The page drew: a block that failed to draw would leave its title alone.
    for title in TITLES:
        assert squash(title) in everything, title
    # A block of every kind printed its data, not only its heading.
    assert "Shippingcountrycode" in everything
    for control in CONTROLS:
        assert squash(control) not in everything, control
    titles = [squash(title) for title in TITLES]
    # No page ends on a heading: it goes to the next page with its block.
    for number, page in enumerate(content, start=1):
        assert not any(page.endswith(title) for title in titles), number
    # The probe's spacers make a block that does not fit: at least one page
    # starts on a heading that was carried there with its block, so the rule ran.
    assert any(page.startswith(title) for page in content[1:] for title in titles), [
        page[:40] for page in content
    ]


def test_a_dashboard_pdf_keeps_the_table_with_its_heading_and_omits_csv(
    preview_stack, monkeypatch, image_render_child, tmp_path
) -> None:
    pdf = export_pdf(
        preview_stack, monkeypatch, image_render_child, "dashboard_print_probe"
    )
    (tmp_path / "dashboard.pdf").write_bytes(pdf)
    pages = [squash("".join(runs)) for runs in pdf_text(pdf)]
    all_text = "".join(pages)
    assert "Dashboardprintprobe" in all_text
    assert "Dashboardintroduction" in all_text
    assert "Orderhistory" in all_text
    for control in [*CONTROLS, "All (", "↓", "↑"]:
        assert squash(control) not in all_text, control

    title = "Orderdetails"
    header = "OrderOrderedon"
    # The sample shop gives each order a twelve-digit key: its day, then its
    # number that day. Read its date too, so a key alone at a page break cannot
    # pass for a complete row.
    row = re.compile(r"ord_(\d{12})\d{1,2}[A-Z][a-z]{2,3}\d{4}")
    headed = next(page for page in pages if title in page)
    assert header in headed.split(title, 1)[1]
    assert row.search(headed.split(header, 1)[1])
    table_pages = [page for page in pages if "ord_" in page or header in page]
    assert len(table_pages) >= 2
    orders = []
    for page in table_pages:
        assert page.count(header) == 1
        rows = row.findall(page.split(header, 1)[1])
        assert len(rows) == page.count("ord_") > 0
        orders.extend(rows)
    assert len(orders) == 120
    assert orders == sorted(set(orders))


def test_an_entity_prints_under_a_key_that_holds_a_slash_and_a_percent_sign(
    preview_stack, monkeypatch, image_render_child
) -> None:
    # The stored page, the renderer's request list and the render credential's
    # each decode the key. The sample shop has no key with these characters, and
    # the api queues no export for a key no row has, so the export is queued for
    # a real product and takes this key before it is drawn.
    pdf = export_pdf(
        preview_stack,
        monkeypatch,
        image_render_child,
        "key_probe/prd_0222",
        opened_as="AE:50% 1/2",
    )
    text = squash("".join("".join(runs) for runs in pdf_text(pdf)))
    assert "AE:50%1/2" in text, text
    # No order has this key, and a print leaves out a section that read nothing.
    # Orders here would belong to other products.
    assert "Ordersofthiskey" not in text, text


def test_a_pdf_says_why_a_block_is_empty_and_names_the_tile_that_does_not_apply(
    preview_stack, monkeypatch, image_render_child, tmp_path
) -> None:
    pdf = export_pdf(
        preview_stack,
        monkeypatch,
        image_render_child,
        "empty_probe/prd_0222",
        {"channel": ["none-such"]},
    )
    (tmp_path / "empty.pdf").write_bytes(pdf)
    text = squash("".join("".join(runs) for runs in pdf_text(pdf)))
    # The left-out tile is named once, in the line, and nowhere as a tile.
    assert squash("Doesn't apply here: Never sold here") in text, text
    assert text.count(squash("Never sold here")) == 1, text
    # A tile without a rule keeps its place, and the trend says why it is empty.
    assert squash("Sold elsewhere") in text, text
    assert squash("No value") in text, text
    trend = text.split(squash("Trend of this product"), 1)[1]
    assert squash("No data for these filters") in trend, text
    # Nobody can press a button on paper.
    assert squash("Clear filters") not in text, text
