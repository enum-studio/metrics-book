"""`mb quality`: where the project's quality score is lost, most gain first."""

import json
from pathlib import Path
from typing import Annotated, Any

import typer

from metrics_book.commands import JsonOption, project_unusable
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, find_root
from metrics_book.quality import score
from metrics_book.quality.build import manifest_for, quality_document
from metrics_book.quality.questions import ask_questions, questions_text
from metrics_book.remote.client import execute_read
from metrics_book.remote.options import UrlOption

TYPES = ("metric", "model", "dataset", "source", "page")
PAGE_SIZE = 200
# Pages followed before the reply is called endless.
MAX_PAGES = 500
CODES = (
    codes.PROJECT_UNUSABLE,
    codes.REPOSITORY_NOT_FOUND,
    codes.QUALITY_MANIFEST_UNAVAILABLE,
    codes.QUALITY_RESPONSE_INVALID,
    codes.USAGE,
    codes.CONVENTIONS_INVALID,
    *codes.REMOTE_CODES,
)


def _usage(field: str, value: str, rule: str, suggestion: str) -> Any:
    return refuse(
        codes.USAGE, rule, field=field, value=value, suggestion=suggestion, exit_code=2
    )


def _invalid(field: str, rule: str) -> Any:
    return refuse(
        codes.QUALITY_RESPONSE_INVALID,
        rule,
        field=field,
        suggestion="Upgrade mb to the version the deployment runs, then retry.",
    )


def _local(
    manifest_path: Path | None, kind: str | None, area: str | None, fixable: bool
) -> Result:
    try:
        root = find_root()
    except ProjectError as error:
        raise project_unusable(error) from error
    if manifest_path is not None:
        try:
            manifest = json.loads(manifest_path.read_text())
        except (OSError, ValueError) as error:
            raise _usage(
                "manifest",
                str(manifest_path),
                "A readable dbt manifest.json.",
                "Run dbt parse in transform/ and pass target/manifest.json.",
            ) from error
        if not isinstance(manifest, dict):
            raise _usage(
                "manifest",
                str(manifest_path),
                "A JSON object.",
                "Pass the manifest.json dbt parse wrote.",
            )
    else:
        manifest = manifest_for(root)
    document = quality_document(root, manifest, count_blocks=True)
    scored = score.resource_scores(document)
    roll = score.rollup(document, scored)
    ranked = _narrow(score.gaps(document, scored), kind, area, fixable)
    unmeasured = [
        c
        for resource in document["resources"]
        for c in resource["checks"]
        if c["earned"] is None
    ]
    details = {
        "mode": "local",
        **roll,
        "resources": [
            r
            for r in scored
            if (kind is None or r["kind"] == kind)
            and (area is None or r["area"] == area)
        ],
        "gaps": ranked,
        "not_measured_locally": {
            "checks": len(unmeasured),
            "points": sum(c["points"] for c in unmeasured),
            "who": sorted({c["who"] for c in unmeasured}),
            "detail": "Tests, freshness and business owners are measured by the "
            "runner and the app; mb quality over the API shows them.",
        },
        "templates": {
            type_: {
                "file": value["file"],
                "project_sections": [
                    s["name"] for s in value["sections"] if s["origin"] == "project"
                ],
            }
            for type_, value in document["templates"].items()
        },
    }
    return Result(details=details)


def _narrow(
    found: list[dict[str, Any]], kind: str | None, area: str | None, fixable: bool
) -> list[dict[str, Any]]:
    kept = []
    for gap in found:
        resource = gap["resource"]
        if kind is not None and resource["kind"] != kind:
            continue
        if area is not None and resource.get("area") != area:
            continue
        checks = [c for c in gap["checks"] if not fixable or c["who"] == "git"]
        if checks:
            kept.append({**gap, "checks": checks})
    return kept


def _remote(
    url: str | None, kind: str | None, area: str | None, fixable: bool
) -> Result:
    """Every page of GET /api/v1/quality, the gaps in the order the API ranks them
    (gain, then kind, then key); the pages keep that order."""
    base = {"limit": str(PAGE_SIZE)}
    if kind is not None:
        base["type"] = kind
    if area is not None:
        base["area"] = area
    if fixable:
        base["who"] = "git"
    gaps: list[dict[str, Any]] = []
    first: dict[str, Any] | None = None
    cursor: str | None = None
    seen: set[str] = set()
    request_id = None
    for _ in range(MAX_PAGES):
        parameters = {**base, **({"cursor": cursor} if cursor else {})}
        reply = execute_read("get_quality", url=url, parameters=parameters)
        page = reply.details["data"]
        request_id = reply.details.get("request_id", request_id)
        if not isinstance(page, dict) or not isinstance(page.get("gaps"), list):
            raise _invalid("gaps", "The quality reply holds a list of gaps.")
        first = first or page
        for gap in page["gaps"]:
            if not isinstance(gap, dict) or not isinstance(gap.get("resource"), dict):
                raise _invalid("gaps", "Every gap names its resource.")
            gaps.append(_enrich(gap))
        cursor = page.get("next_cursor")
        if cursor is None:
            break
        if not isinstance(cursor, str) or cursor in seen:
            raise _invalid("next_cursor", "A cursor is a new string on every page.")
        seen.add(cursor)
    else:
        raise _invalid("next_cursor", f"The reply ends within {MAX_PAGES} pages.")
    assert first is not None
    gaps = _narrow(gaps, kind, area, fixable)
    details: dict[str, object] = {
        "mode": "remote",
        **{k: first[k] for k in ("project", "types", "areas") if k in first},
        "gaps": gaps,
        "computed_at": first.get("computed_at"),
        "next_cursor": None,
    }
    if request_id is not None:
        details["request_id"] = request_id
    return Result(details=details)


def _enrich(gap: dict[str, Any]) -> dict[str, Any]:
    """Each missing check in the refusal format, from what the API reports."""
    resource = gap["resource"]
    checks = []
    for check in gap.get("checks", []):
        if not isinstance(check, dict) or check.get("dimension") not in (
            score.CODE_OF_DIMENSION
        ):
            raise _invalid("gaps.checks", "Every check names its dimension.")
        checks.append(
            {
                **check,
                **score.gap_check(resource, check, check.get("missing_points", 0)),
                "missing_points": check.get("missing_points", 0),
            }
        )
    return {**gap, "checks": checks}


def _text(result: Result) -> str:
    data = result.details
    project = data["project"]
    assert isinstance(project, dict)
    lines = [
        f"Quality {project['score']} ({project['band']}), "
        f"documentation {project['documentation_score']}"
        + (" over the in-git checks" if data["mode"] == "local" else "")
    ]
    types = data["types"]
    assert isinstance(types, dict)
    for name, row in types.items():
        lines.append(f"  {name}: {row['score']} ({row['count']}, {row['poor']} poor)")
    gaps = data["gaps"]
    assert isinstance(gaps, list)
    lines.append(f"Fix first ({len(gaps)} resources):")
    for gap in gaps[:20]:
        first = gap["checks"][0]
        lines.append(
            f"  +{gap.get('gain', '?')} {gap['resource']['key']}: {first['check']} "
            f"({first['who']}) {first['suggestion']}"
        )
    if data["mode"] == "local":
        lines.append("Tests, freshness and business owners: not measured locally.")
    return "\n".join(lines)


@refusing("quality", CODES)
def command(
    local: Annotated[
        bool,
        typer.Option(
            "--local",
            help="Score documentation and in-git checks from the working tree, "
            "with no sign-in.",
        ),
    ] = False,
    fixable: Annotated[
        bool,
        typer.Option("--fixable", help="Keep only gaps fixed through a pull request."),
    ] = False,
    kind: Annotated[
        str | None,
        typer.Option(
            "--type", help="Only metric, model, dataset, source or page resources."
        ),
    ] = None,
    area: Annotated[
        str | None, typer.Option("--area", help="Only metrics in this area.")
    ] = None,
    manifest: Annotated[
        Path | None,
        typer.Option(
            "--manifest",
            help="With --local, read this dbt manifest.json instead of running "
            "dbt parse.",
        ),
    ] = None,
    questions: Annotated[
        bool,
        typer.Option(
            "--questions",
            help="Ask each block's own questions of the search of mb dev on this "
            "machine, and say where each block came. No score is read.",
        ),
    ] = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Show where the quality score is lost, ranked by what each fix adds.

    Over the API (the default) it reads GET /api/v1/quality with your read
    sign-in and follows next_cursor, so the list is complete. With --local it
    scores the working tree: documentation against the project's templates and
    the checks that live in git; tests, freshness and business owners show as
    not measured locally.

    A gap's gain is its missing points times its resource's weight within its
    type, over the type's total weight, times the type's share of the project
    (metrics 40, dbt models 25, datasets 20, sources 15 and pages 15 of 115), to
    two decimals. The project score divides by the shares of the types it has. A
    page is a report: it scores on what its about: answers. With --local, a page
    also has one check more, on the share of its data blocks that have every
    section asked of them, so its local score can differ from the one the api
    serves, which counts no blocks. The check names the first blocks that lack a
    section; mb check names each.
    Each gap groups its missing checks by resource, and each check carries the
    refusal fields: code, field, value, rule, suggestion, plus who fixes it
    (git: a pull request; app: a person in the app; measured: fix the data) and
    the file to edit. Start an agent's work from mb quality --fixable --json.

    A project sets its documentation templates under documentation: in
    conventions.yml.

    With --questions it shows whether search can tell the project's blocks
    apart. It asks only a stack on this machine, mb dev: run mb dev up, sign in
    there with mb login, and pass --url. Sign in as someone who sees every page;
    it refuses where a question is not served to you. It asks every question
    with kinds=block, says for each where its own block came (1 to 5, or not in
    the top 5), and whether search matched by meaning or by words only, as it
    does without an embedding key. It makes one search per question, so it
    waits where the api says to. It prints and stores nothing else, and the
    score is as it was. A pass does not show that people ask that way.

    Example: mb quality --fixable --type metric --json
    """
    if kind is not None and kind not in TYPES:
        raise _usage(
            "type",
            kind,
            f"A type is one of {', '.join(TYPES)}.",
            f"Use --type {TYPES[0]}.",
        )
    if manifest is not None and not local:
        raise _usage(
            "manifest", str(manifest), "--manifest belongs to --local.", "Add --local."
        )
    if questions:
        if local or fixable or kind is not None or area is not None:
            raise _usage(
                "questions",
                "true",
                "--questions asks the api's search and reads no score, so it "
                "takes only --url and --json.",
                "Use mb quality --questions alone.",
            )
        try:
            root = find_root()
        except ProjectError as error:
            raise project_unusable(error) from error
        asked = ask_questions(root, url)
        emit("quality", asked, json_output=json_output, text=questions_text(asked))
    result = (
        _local(manifest, kind, area, fixable)
        if local
        else _remote(url, kind, area, fixable)
    )
    emit("quality", result, json_output=json_output, text=_text(result))
