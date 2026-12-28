"""The core's app guides: the docs' "Using Metrics Book" pages as guide pages.

Each Markdown page in apps/docs/src/content/docs/use/ is written once, for
readers, and the docs site serves it. This module compiles it into a page of
kind guide that mb build lists in every project under help/<slug>
(docs/specs/2026-12-02-in-app-help.md, A1, A2 and R2). apps/cli/scripts/sync_assets.py
writes the result into metrics_book/assets/app_guides/, and its check fails
when a committed copy differs from its source.
"""

import hashlib
import json
import re
from collections.abc import Iterable
from pathlib import Path
from typing import Any

import yaml

from metrics_book.semantic_rules.links import holds_metric_address

# The codes of a refused `jobs:` entry. The compiler runs for the core's own
# sync_assets.py, never as an mb command, so they are not mb refusal codes.
APP_GUIDES_JOB_INVALID = "app_guides.job_invalid"
APP_GUIDES_JOB_SECTION_UNKNOWN = "app_guides.job_section_unknown"

SOURCE = Path("apps/docs/src/content/docs/use")
# A page's address in the app (apps/web/src/shell/sub-pages.tsx, pageAddress).
PAGE_PREFIX = "help"
# The Guides sections, in the app's order, with their titles (spec, R1).
SECTIONS = {
    "start": "Get started",
    "book": "Metrics Book",
    "read": "Read the numbers",
    "plan": "Plan ahead",
    "follow": "Keep track",
}
FEATURES = frozenset({"goals", "book"})
SLUG = re.compile(r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*")
FRONTMATTER = re.compile(r"\A---\n(?P<head>.*?)\n---\n(?P<body>.*)\Z", re.DOTALL)
LINK = re.compile(r"(?<!!)\[(?P<text>[^\]]+)\]\((?P<href>[^)\s]+)\)")
GUIDE_LINK = re.compile(r"/docs/use/(?P<slug>[a-z0-9-]+)/")
APP_LINK = re.compile(r"app:(?P<path>/(?!/)[A-Za-z0-9/_-]*)")
HEADER = (
    "# Compiled from {source} by apps/cli/scripts/sync_assets.py: edit the\n"
    "# source and run that script, never this file.\n"
)


class AppGuideError(ValueError):
    """A use/ page the compiler cannot turn into a guide page. A refusal of a
    `jobs:` entry also carries a stable code, the field, the measured value,
    the rule and a suggestion that would pass."""

    def __init__(
        self,
        message: str,
        *,
        code: str | None = None,
        field: str | None = None,
        value: object = None,
        rule: str | None = None,
        suggestion: str | None = None,
    ) -> None:
        super().__init__(
            message
            if suggestion is None
            else f"{message} [{code}] Suggestion: {suggestion}"
        )
        self.code = code
        self.field = field
        self.value = value
        self.rule = rule
        self.suggestion = suggestion


def _line(text: str, offset: int) -> int:
    return text.count("\n", 0, offset) + 1


def _frontmatter(name: str, text: str) -> tuple[dict[str, Any], str]:
    match = FRONTMATTER.match(text)
    if match is None:
        raise AppGuideError(f"{name}: starts without a --- frontmatter block")
    head = yaml.safe_load(match["head"])
    if not isinstance(head, dict):
        raise AppGuideError(f"{name}: the frontmatter is not a mapping")
    allowed = {
        "title",
        "description",
        "screens",
        "order",
        "section",
        "feature",
        "jobs",
    }
    if unknown := sorted(set(head) - allowed):
        raise AppGuideError(f"{name}: unknown frontmatter key {unknown[0]!r}")
    for key in ("title", "description"):
        if not isinstance(head.get(key), str) or not head[key].strip():
            raise AppGuideError(f"{name}: needs a {key}")
    screens = head.get("screens")
    if not isinstance(screens, list) or not all(
        isinstance(screen, str) and screen.startswith("/") for screen in screens
    ):
        raise AppGuideError(
            f"{name}: screens must be a list of app routes such as /goals, or []"
        )
    order = head.get("order")
    if not isinstance(order, int) or isinstance(order, bool) or order < 1:
        raise AppGuideError(f"{name}: order must be a whole number from 1")
    if head.get("section") not in SECTIONS:
        raise AppGuideError(
            f"{name}: section {head.get('section')!r} is not one of "
            + ", ".join(SECTIONS)
        )
    feature = head.get("feature")
    if feature is not None and feature not in FEATURES:
        raise AppGuideError(
            f"{name}: feature {feature!r} is not one the api knows; use "
            + ", ".join(sorted(FEATURES))
        )
    return head, match["body"]


def _rewrite_links(name: str, body: str, slugs: frozenset[str]) -> str:
    def rewrite(match: re.Match[str]) -> str:
        href = match["href"]
        if guide := GUIDE_LINK.fullmatch(href):
            if guide["slug"] not in slugs:
                raise AppGuideError(
                    f"{name}: line {_line(body, match.start())}: links "
                    f"{href}, which is not a use/ page"
                )
            return f"[{match['text']}](/pages/{PAGE_PREFIX}/{guide['slug']})"
        if app := APP_LINK.fullmatch(href):
            return f"[{match['text']}]({app['path']})"
        raise AppGuideError(
            f"{name}: line {_line(body, match.start())}: links {href}; a guide "
            "links only /docs/use/<slug>/ or app:/<screen>"
        )

    return LINK.sub(rewrite, body)


def _refuse_what_a_guide_cannot_show(name: str, prose: str) -> None:
    """A prose block shows text, lists, tables and quotes, and links that the
    compiler can point inside the app. Anything else is refused here."""
    if re.search(r"^\s*(```|~~~)", prose, re.MULTILINE):
        raise AppGuideError(f"{name}: has a code block, which a guide cannot show")
    if re.search(r"^\s*\[[^\]]+\]:", prose, re.MULTILINE):
        raise AppGuideError(
            f"{name}: has a reference-style link; write it inline as "
            "[words](/docs/use/<slug>/) or [words](app:/<screen>)"
        )
    if re.search(r"(?<![(\w])(https?://|www\.)", prose):
        raise AppGuideError(f"{name}: has a bare web address; a guide links no site")
    if re.search(r"^# ", prose, re.MULTILINE):
        raise AppGuideError(f"{name}: has an H1; the title comes from frontmatter")
    if re.search(r"!\[", prose):
        raise AppGuideError(f"{name}: has an image, which a guide cannot show")
    if re.search(r"<[A-Za-z/!]", prose):
        raise AppGuideError(f"{name}: has raw HTML")
    if "[[" in prose or holds_metric_address(prose):
        raise AppGuideError(f"{name}: links a metric; the core knows no metric")


def _sections(name: str, body: str) -> list[dict[str, Any]]:
    parts = re.split(r"^## (.+)$", body, flags=re.MULTILINE)
    if parts[0].strip():
        raise AppGuideError(f"{name}: has text before its first ## heading")
    sections = []
    for title, raw in zip(parts[1::2], parts[2::2], strict=True):
        text = raw.strip()
        if not text:
            raise AppGuideError(f"{name}: section {title.strip()!r} is empty")
        sections.append(
            {"title": title.strip(), "blocks": [{"prose": {"text": text + "\n"}}]}
        )
    if not sections:
        raise AppGuideError(f"{name}: has no ## sections")
    return sections


def anchor(title: str) -> str:
    """A section title's id in the app, as apps/web/src/pages/content.tsx
    (sectionAnchor) makes it: lower case, runs of other characters a dash."""
    return re.sub(r"[\W_]+", "-", title.lower()).strip("-")


def _anchors(sections: list[dict[str, Any]]) -> dict[str, str]:
    """Each section title's id, the first of a repeated title keeping the
    plain one, as sectionAnchors numbers repeats."""
    found: dict[str, str] = {}
    taken: set[str] = set()
    for section in sections:
        base = anchor(section["title"])
        name, n = base, 2
        while name in taken:
            name, n = f"{base}-{n}", n + 1
        taken.add(name)
        found.setdefault(section["title"], name)
    return found


def _jobs(
    name: str, head: dict[str, Any], sections: list[dict[str, Any]]
) -> list[dict[str, str]]:
    """The page's `jobs:`: a short job a reader comes to do, each pointing at
    the exact H2 of this page that covers it, with that section's anchor."""
    raw = head.get("jobs", [])
    keys = {"title", "line", "section"}
    anchors = _anchors(sections)
    jobs = []
    if not isinstance(raw, list):
        raise AppGuideError(
            f"{name}: jobs is not a list",
            code=APP_GUIDES_JOB_INVALID,
            field="jobs",
            value=raw,
            rule="jobs is a list of {title, line, section}",
            suggestion="write jobs: [{title: Set an alert, line: ..., section: ...}]",
        )
    for index, job in enumerate(raw):
        field = f"jobs[{index}]"
        if (
            not isinstance(job, dict)
            or set(job) != keys
            or not all(isinstance(job[key], str) and job[key].strip() for key in keys)
        ):
            raise AppGuideError(
                f"{name}: {field} is not a {{title, line, section}} of text",
                code=APP_GUIDES_JOB_INVALID,
                field=field,
                value=job,
                rule="a job has exactly a title, a line and a section, each text",
                suggestion="write {title: Set an alert, line: Hear when a number "
                "moves., section: <an H2 of this page>}",
            )
        if job["section"] not in anchors:
            raise AppGuideError(
                f"{name}: {field}.section {job['section']!r} is not an H2 of this page",
                code=APP_GUIDES_JOB_SECTION_UNKNOWN,
                field=f"{field}.section",
                value=job["section"],
                rule="a job names the exact ## heading of its page that covers it",
                suggestion="use one of: " + ", ".join(repr(title) for title in anchors),
            )
        jobs.append(
            {
                "title": job["title"],
                "line": job["line"],
                "anchor": anchors[job["section"]],
            }
        )
    return jobs


class _Dumper(yaml.SafeDumper):
    pass


def _text(dumper: yaml.SafeDumper, value: str) -> yaml.ScalarNode:
    style = "|" if "\n" in value else None
    return dumper.represent_scalar("tag:yaml.org,2002:str", value, style=style)


_Dumper.add_representer(str, _text)


def compile_guides(sources: Iterable[tuple[str, str]]) -> dict[str, str]:
    """{file name: text} of the compiled guides and their index.json, from
    (file name, Markdown) pairs such as ("goals.md", "---\\ntitle: ...")."""
    pages = sorted(sources)
    slugs = frozenset(name.removesuffix(".md") for name, _ in pages)
    for name, _ in pages:
        if not name.endswith(".md") or not SLUG.fullmatch(name[:-3]):
            raise AppGuideError(f"{name}: a guide is <slug>.md in lower-case-words")
    out: dict[str, str] = {}
    index = []
    orders: dict[int, str] = {}
    for name, text in pages:
        slug = name[:-3]
        head, body = _frontmatter(name, text)
        _refuse_what_a_guide_cannot_show(name, body)
        if (taken := orders.setdefault(head["order"], slug)) != slug:
            raise AppGuideError(f"{name}: order {head['order']} is also {taken}.md's")
        page = {
            "page": head["title"],
            "subtitle": head["description"],
            "kind": "guide",
            "audience": "everyone",
            "filters": [],
            "sections": _sections(name, _rewrite_links(name, body, slugs)),
        }
        jobs = _jobs(name, head, page["sections"])
        compiled = HEADER.format(source=SOURCE / name) + yaml.dump(
            page, Dumper=_Dumper, sort_keys=False, allow_unicode=True, width=10_000
        )
        out[f"{slug}.yml"] = compiled
        index.append(
            {
                "slug": slug,
                "path": f"{PAGE_PREFIX}/{slug}",
                "title": head["title"],
                "description": head["description"],
                "screens": head["screens"],
                "feature": head.get("feature"),
                "order": head["order"],
                "section": head["section"],
                # What a project's replacement records as reviewed: (decision 6).
                "digest": hashlib.sha256(compiled.encode()).hexdigest()[:16],
                # What the Guides overview lists under "Common jobs".
                "jobs": jobs,
            }
        )
    index.sort(key=lambda entry: entry["order"])
    out["index.json"] = json.dumps(index, indent=2, ensure_ascii=False) + "\n"
    return out


def compile_folder(folder: Path) -> dict[str, str]:
    """compile_guides over every .md file in folder."""
    return compile_guides(
        (path.name, path.read_text(encoding="utf-8"))
        for path in sorted(folder.glob("*.md"))
    )
