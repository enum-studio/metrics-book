"""Images carry the checked declaration without making host output authoritative."""

from pathlib import Path


def test_catalog_is_built_inside_jobs_and_copied_as_root(repo_root: Path) -> None:
    api = (repo_root / "stack/project/api.Dockerfile").read_text()
    jobs = (repo_root / "stack/project/jobs.Dockerfile").read_text()
    assert "FROM jobs AS sync_catalog" in api
    assert "python -m metrics_book.sync_catalog" in api
    assert "--from=sync_catalog --chown=0:0 --chmod=u=rwX,go=rX" in api
    assert "syncs.ym[l]" in jobs
    assert "COPY --chown=1000:1000 access /project/access" in jobs
    assert "--chown=1003:1003 --chmod=0700" in jobs
    assert (
        "transform/target"
        in (repo_root / "stack/project/jobs.Dockerfile.dockerignore").read_text()
    )


def test_main_wires_public_services_and_lifecycle(repo_root: Path) -> None:
    main = (repo_root / "apps/api/src/main.ts").read_text()
    assert "syncReview: sync.review" in main
    assert "syncRequests: sync.requests" in main
    # Whole and in one piece, however the formatter breaks the line.
    assert (
        'awaitsync.start((listen)=>patience.step("syncrequests",listen))'
        ".catch(refuseToStart);"
    ) in "".join(main.split())
    assert "sync.close()" in main
