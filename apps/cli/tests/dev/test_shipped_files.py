"""The Dockerfiles and the dev overlay in the core; sync_assets.py keeps mb's copies."""

import re
import runpy
import shutil
import subprocess
from collections.abc import Callable
from fnmatch import fnmatchcase
from pathlib import Path
from posixpath import normpath

import pytest
import testkit
import yaml
from apps.cli.scripts.sync_assets import SERVICES

from metrics_book.definition_digest import (
    DIRECTORIES,
    FILES,
    definition_covered,
    definition_digest,
    definition_excluded,
    definition_files,
)
from metrics_book.init.agent_configs import UV_VERSION
from metrics_book.templates.generated import GENERATED

GO_SPACE = (
    " \t\n\v\f\r\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004"
    "\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
)


@pytest.mark.parametrize(
    "path", ["stack/project/jobs.Dockerfile", "stack/agent_evals/Dockerfile"]
)
def test_package_builder_uses_a_signed_fixed_debian_snapshot(
    repo_root: Path, path: str
) -> None:
    text = (repo_root / path).read_text()
    builder = (
        text.split("AS dbt_packages\n", 1)[1].split("FROM scratch", 1)[0]
        if path.startswith("stack/project")
        else text.split("WORKDIR /opt/eval-tools")[0]
    )
    assert "https://snapshot.debian.org/archive/debian/20261101T000000Z/" in builder
    assert "Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg" in builder
    assert "git=1:2.47.3-0+deb13u1" in builder
    assert "Check-Valid-Until: no" not in builder
    assert "trusted=yes" not in builder and "AllowUnauthenticated" not in builder


def test_project_anfra_image_serves_the_settings_mb_check_stages(
    repo_root: Path,
) -> None:
    from metrics_book.anfra_check.check import CORE_ANFRA_SETTINGS

    text = (repo_root / "stack/project/anfra.Dockerfile").read_text()
    written = re.findall(r"printf '([^']*)' > /repo/\.anfra/config\.yml", text)
    assert [each.replace("\\n", "\n") for each in written] == [CORE_ANFRA_SETTINGS]
    # The API's anfra test fixture serves the same settings.
    fixture = (repo_root / "apps/api/test/anfra-fixture.ts").read_text()
    shown = re.findall(
        r'^export const CORE_ANFRA_SETTINGS = "([^"]*)";$', fixture, re.M
    )
    assert [each.replace("\\n", "\n") for each in shown] == [CORE_ANFRA_SETTINGS]
    # So does the probe that measures each anfra release.
    probe = (repo_root / "stack/probe/project/.anfra/config.yml").read_text()
    assert yaml.safe_load(probe) == yaml.safe_load(CORE_ANFRA_SETTINGS)


def test_checks_and_tests_compile_with_the_engine_the_stack_serves_with(
    repo_root: Path,
) -> None:
    setting = "ANFRA_NODE_ENV_ANFRA_AML_ENGINE=rust"
    for starts_anfra in (
        "stack/project/anfra.Dockerfile",
        "apps/cli/src/metrics_book/anfra_check/container.py",
        "templates/ecommerce/semantic/scripts/dev_anfra.py",
        "stack/testkit/src/testkit/anfra.py",
        "stack/probe/run_probe.py",
        "apps/api/test/anfra-fixture.ts",
    ):
        assert setting in (repo_root / starts_anfra).read_text(), starts_anfra


def test_anfra_security_pins_use_signed_immutable_sources(repo_root: Path) -> None:
    text = (repo_root / "stack/project/anfra.Dockerfile").read_text()
    main = "https://snapshot.debian.org/archive/debian/20261119T000000Z/"
    security = "https://snapshot.debian.org/archive/debian-security/20261215T210359Z/"
    assert main in text and security in text
    # CVE-2026-107494 and CVE-2026-124709, fixed HIGH in the base's OpenSSL.
    assert "libssl3t64=3.5.10-1~deb13u1" in text
    assert "openssl-provider-legacy=3.5.10-1~deb13u1" in text
    # CVE-2026-136270, fixed HIGH in the base's glibc.
    assert "libc6=2.41-12+deb13u6 libc-bin=2.41-12+deb13u6" in text
    # CVE-2026-124851, fixed HIGH in the base's zstd library.
    assert "libzstd1=1.5.7+dfsg-1+deb13u1" in text
    # CVE-2026-150246, fixed HIGH in the base's passwd and login.defs.
    assert "passwd=1:4.17.5-0+deb13u1 login.defs=1:4.17.5-0+deb13u1" in text
    # The base has no CA bundle: the step borrows the jobs image's for this RUN only.
    assert (
        "USER 0\nRUN --mount=type=bind,from=jobs,"
        "source=/etc/ssl/certs/ca-certificates.crt,"
        "target=/tmp/ca-certificates.crt \\\n"
        "  rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*"
        " /etc/apt/apt.conf.d/* /etc/apt/apt.conf \\\n"
        "  && printf "
    ) in text
    assert text.count("Acquire::https::CaInfo=/tmp/ca-certificates.crt") == 2
    assert text.count("Acquire::https::Verify-Peer=true") == 2
    assert text.count("Acquire::https::Verify-Host=true") == 2
    # apt reads configuration keys without regard to case.
    folded = text.lower()
    assert folded.count("verify-peer=") == folded.count("verify-peer=true") == 2
    assert folded.count("verify-host=") == folded.count("verify-host=true") == 2
    assert text.count("APT_CONFIG=/dev/null apt-get") == 2
    assert "http://" not in text.split("USER 0\nRUN --mount")[1].split("USER 1000")[0]
    assert text.count("Types: deb\\n") == 2
    assert text.count("Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg") == 2
    assert text.count("Check-Valid-Until: no") == 1
    assert text.index("Check-Valid-Until: no") > text.index(security)
    assert "trusted=yes" not in text and "Trusted:" not in text
    assert "AllowUnauthenticated" not in text
    assert "AllowInsecureRepositories" not in text and "allow-insecure" not in text


# What each Dockerfile copies from the project, and where to.
COPIED = {
    "api": [
        ("<<EOF", "/project/secret_names/api"),
        ("semantic/apps", "/project/semantic/apps"),
        ("terms", "/project/terms"),
        ("access/assignments.ym[l]", "/project/access/assignments.yml"),
        ("access/service_accounts.yml", "/project/access/service_accounts.yml"),
        ("access/apps.ym[l]", "/project/access/apps.yml"),
        ("stack.yml", "/project/stack.yml"),
        ("secrets", "/project/secrets"),
    ],
    "jobs": [
        # The dbt_packages stage, which reads no model.
        (
            "--parents transform/dbt_project.ym[l] transform/vars.ym[l] "
            "transform/packages.ym[l] transform/dependencies.ym[l] "
            "transform/package-lock.ym[l]",
            "/project/",
        ),
        ("<<EOF", "/state/.initialized"),
        # The dbt_files stage, which dbt parses and compiles.
        ("transform", "/project/transform"),
        # The compile_inputs stage.
        ("--parents stack.yml access/domains.ym[l]", "/project/"),
        # The image itself, from here on.
        ("pipelines", "/project/pipelines"),
        ("transform", "/project/transform"),
        ("<<EOF", "/project/secret_names/jobs"),
        ("<<EOF", "/project/secret_names/serve_init"),
        ("stack.yml warehouse_drops.ym[l]", "/project/"),
        ("stack.yml", "/project/stack.yml"),
        ("secrets.yml", "/project/secrets.yml"),
        ("jobs", "/project/jobs"),
        ("semantic", "/project/semantic"),
        ("terms", "/project/terms"),
        (
            "--parents stack.yml shell.ym[l] page[s] block[s] action[s] "
            "record[s] connection[s] alert[s] goal[s]",
            "/project/",
        ),
        ("access", "/project/access"),
        (
            "--parents stack.yml syncs.ym[l] .github/CODEOWNER[S] "
            "CODEOWNER[S] docs/CODEOWNER[S]",
            "/project/",
        ),
        ("secrets", "/project/secrets"),
        ("<<EOF", "/project/access/anonymous.yml"),
        # Only the quality_catalog stage reads conventions.yml.
        ("--parents stack.yml conventions.ym[l]", "/project/"),
        ("<<EOF", "/project/answers_questions"),
    ],
    "anfra": [
        ("semantic/", "/tmp/semantic/"),
        ("stack.yml", "/project/stack.yml"),
        ("<<EOF", "/project/secret_names/anfra"),
        ("secrets", "/project/secrets"),
    ],
    "cerbos": [
        ("access/policies/", "/config/policies/"),
        (".metrics_book/stack/cerbos/config.yaml", "/config/config.yaml"),
    ],
}


@pytest.mark.parametrize("service", SERVICES)
def test_each_project_image_takes_its_base_from_an_argument(
    repo_root: Path, service: str
) -> None:
    text = (repo_root / f"stack/project/{service}.Dockerfile").read_text()

    # A FROM reads only the ARGs before the first FROM. The image is the last
    # stage, except that api and jobs end in a choice between two of their own
    # stages, which the project stage is the first of.
    before_any_stage, *stages = re.split(r"^FROM ", text, flags=re.M)
    assert re.search(r"^ARG BASE_IMAGE$", before_any_stage, re.M)
    image = [stage for stage in stages if stage.startswith("${BASE_IMAGE}")]
    if service == "anfra":
        assert [stage.splitlines()[0] for stage in image] == [
            "${BASE_IMAGE} AS sidecars",
            "${BASE_IMAGE} AS project",
        ]
    else:
        assert image[-1].splitlines()[0] in (
            "${BASE_IMAGE}",
            "${BASE_IMAGE} AS project",
        )
    if service in ("api", "jobs"):
        assert stages[-1] == "project_${INFISICAL}_infisical\n"
    elif service == "anfra":
        assert stages[-4].startswith("${BASE_IMAGE} AS sidecars\nUSER 1000:1000\n")
        assert "RUN --network=none " in stages[-4]
        assert (
            "COPY --from=sidecars --chown=1000:1000 --chmod=u=rX,go= "
            "/tmp/anfra-rust/ /opt/anfra-rust/\n"
        ) in stages[-3]
        assert stages[-2].startswith("project AS railway\nCOPY --from=data_source ")
        assert stages[-1].startswith(
            "project AS compose\nCOPY --from=sidecars --chown=0:0 --chmod=0555 "
        )
        assert "\nUSER 0\nRUN ln -s " in stages[-1]
    else:
        assert stages[-1].startswith("${BASE_IMAGE}\n")
    # No stage pins an image of its own, but jobs' pip stage: the runtime's own
    # base (stack/tests/image_tools_pin_security_test.py holds it to that), so
    # the pip that installs a project's lock carries its bytecode.
    pinned = [
        line for line in re.findall(r"^FROM .*$", text, re.M) if "@sha256" in line
    ]
    runtime = (
        (repo_root / "stack/runner/Dockerfile").read_text().rsplit("\nFROM ", 1)[1]
    )
    base = runtime.split("\n", 1)[0]
    assert pinned == (
        [f"FROM --platform=$BUILDPLATFORM {base} AS pip"] if service == "jobs" else []
    )


@pytest.mark.parametrize("service", SERVICES)
def test_each_project_image_builds_as_a_non_root_user(
    repo_root: Path, service: str
) -> None:
    compose = yaml.safe_load((repo_root / "stack/compose.yml").read_text())
    text = (repo_root / f"stack/project/{service}.Dockerfile").read_text()

    users = re.findall(r"^USER (\S+)$", text, re.M)

    expected = (
        "1000:1000" if service == "jobs" else compose["services"][service]["user"]
    )
    if service == "anfra":
        assert users == ["1000:1000", "1000:1000", "0", "1000:1000", "0", "1000:1000"]
        assert "&& find /tmp/out -type f -exec chmod 0444 {} +" in text
        assert "COPY --from=data_source --chown=0:0 /tmp/out/ /repo/.anfra/" in text
        assert (
            "  && APT_CONFIG=/dev/null apt-get -o Acquire::https::Verify-Peer=true"
            " -o Acquire::https::Verify-Host=true \\\n"
            "    -o Acquire::https::CaInfo=/tmp/ca-certificates.crt update \\\n"
            "  && APT_CONFIG=/dev/null apt-get -o Acquire::https::Verify-Peer=true"
            " -o Acquire::https::Verify-Host=true \\\n"
            "    -o Acquire::https::CaInfo=/tmp/ca-certificates.crt install -y \\\n"
            "    --no-install-recommends apt=3.0.4 libapt-pkg7.0=3.0.4 "
            "zlib1g=1:1.3.dfsg+really1.3.1-1+deb13u1 \\\n"
            "    libssl3t64=3.5.10-1~deb13u1 "
            "openssl-provider-legacy=3.5.10-1~deb13u1 \\\n"
            "    libc6=2.41-12+deb13u6 libc-bin=2.41-12+deb13u6 "
            "libzstd1=1.5.7+dfsg-1+deb13u1 \\\n"
            "    passwd=1:4.17.5-0+deb13u1 login.defs=1:4.17.5-0+deb13u1 \\\n"
            "  && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb"
            " /var/cache/apt/*.bin \\\n"
            "  && mkdir /repo/.anfra \\\n"
            "  && printf 'aql:\\n  compiler:\\n    version: v2\\n'"
            " > /repo/.anfra/config.yml \\\n"
            "  && chown -R 0:0 /repo && chmod -R a-w /repo\nUSER 1000:1000\n" in text
        )
        assert (
            "USER 0\nRUN ln -s "
            "/data/anfra_config/data_sources.yml /repo/.anfra/data_sources.yml \\\n"
            "  && install -d -o 1000 -g 1000 -m 0700 /data/anfra_scratch\n"
            "USER 1000:1000\n" in text
        )
        stages = re.split(r"^FROM ", text, flags=re.M)[1:]
        final_users: dict[str, str] = {}
        for stage in stages:
            header, _, body = stage.partition("\n")
            image, _, name = header.partition(" AS ")
            inherited = final_users.get(image, "1000:1000")
            stage_users = re.findall(r"^USER (\S+)$", body, re.M)
            final_users[name] = stage_users[-1] if stage_users else inherited
            assert re.fullmatch(r"[1-9][0-9]*:[1-9][0-9]*", final_users[name])
            assert final_users[name] == expected
        assert set(final_users) == {
            "jobs",
            "data_source",
            "semantic_source",
            "sidecars",
            "project",
            "railway",
            "compose",
        }
    elif service == "jobs":
        by_stage = {
            header.split(" AS ")[-1]: re.findall(r"^USER (\S+)$", body, re.M)
            for stage in re.split(r"^FROM ", text, flags=re.M)[1:]
            for header, _, body in [stage.partition("\n")]
        }
        assert {name: used for name, used in by_stage.items() if used} == {
            # It starts as root, then builds as 1000.
            "dbt_packages": ["0:0", expected],
            # It reads the whole context as root and hands on an empty folder.
            "checked_inputs": ["0:0", expected],
            # parsed_models and compiled_models build on it, so dbt runs as 1000.
            "dbt_files": [expected],
            "compile_inputs": [expected],
            # It steps up to install pinned packages as root, and to make
            # /project/access root's.
            "project": [expected, "0:0", expected, "0:0", expected],
            "packaged": ["0:0", expected],
        }
        assert not re.search(r"^(FROM |COPY --from=)checked_inputs\b", text, re.M)
        builder = text.split(
            "FROM --platform=$BUILDPLATFORM ${DBT_PACKAGES_IMAGE} AS dbt_packages\n", 1
        )[1].split("FROM scratch", 1)[0]
        assert builder.index("USER 1000:1000") < builder.index("dbt deps")
        assert (
            "USER 0:0\nRUN chown -R 0:0 /project/access && "
            "chmod -R go-w /project/access\n"
            "USER 1000:1000\n" in text
        )
        assert users[-1] == expected
        assert re.fullmatch(r"[1-9][0-9]*:[1-9][0-9]*", users[-1])
    else:
        assert users == [expected]
        assert re.fullmatch(r"[1-9][0-9]*:[1-9][0-9]*", users[0])
    # The stage that unpacks the Infisical CLI runs as the base image's user too.
    assert "USER root" not in text


@pytest.mark.parametrize("service", ["api", "jobs"])
def test_the_api_and_jobs_images_carry_the_projects_commit_and_root(
    repo_root: Path, service: str
) -> None:
    text = (repo_root / f"stack/project/{service}.Dockerfile").read_text()

    assert "ARG GIT_SHA" in text
    assert "ENV GIT_SHA=${GIT_SHA}" in text
    assert "PROJECT_ROOT=/project" in text


def test_the_jobs_image_parses_dbt_for_the_warehouse_type_it_is_given(
    repo_root: Path,
) -> None:
    text = (repo_root / "stack/project/jobs.Dockerfile").read_text()

    assert "ARG WAREHOUSE_TYPE" in text
    assert "dbt parse --project-dir /project/transform" in text
    assert re.search(r"duckdb\) target=", text)
    assert re.search(r"postgres\) target=", text)
    assert "no stand-in dbt profile for a $WAREHOUSE_TYPE warehouse" in text
    assert "profiles.yml" in text


@pytest.mark.parametrize("service", SERVICES)
def test_each_image_copies_what_the_issue_names_into_the_place_it_names(
    repo_root: Path, service: str
) -> None:
    text = (repo_root / f"stack/project/{service}.Dockerfile").read_text()

    copied = re.findall(
        r"^COPY (?!--from)(?:--(?:chown|chmod)=\S+ )*(.+) (\S+)$", text, re.M
    )

    assert copied == COPIED[service]
    if service == "anfra":
        assert (
            "RUN python -m metrics_book.semantic_source prepare /tmp/semantic" in text
        )
        assert "COPY --from=semantic_source --chown=0:0 /tmp/semantic/ /repo/" in text
    if service == "api":
        assert (
            "COPY --from=dataset_catalog --chown=0:0 --chmod=u=rwX,go=rX "
            "/datasets.json /project/catalog/datasets.json" in text
        )
        for name in ("pages", "reports", "secrets"):
            assert (
                "COPY --from=dataset_catalog --chown=0:0 --chmod=u=rwX,go=rX "
                f"/{name}.json /project/catalog/{name}.json" in text
            )
        assert "PAGE_CATALOG" not in text and "REPORT_CATALOG" not in text


@pytest.mark.parametrize("path", [*FILES, *DIRECTORIES])
def test_jobs_image_copies_every_reviewed_definition(
    repo_root: Path, path: str
) -> None:
    text = (repo_root / "stack/project/jobs.Dockerfile").read_text()
    project = text.split("FROM ${BASE_IMAGE} AS project\n", 1)[1].split(
        "FROM project AS sync_catalog\n", 1
    )[0]
    copies = re.findall(r"^COPY (.+) (\S+)$", project.replace("\\\n", ""), re.M)
    for arguments, destination in copies:
        tokens = arguments.split()
        if any(token.startswith("--from=") for token in tokens):
            continue
        sources = [token for token in tokens if not token.startswith("--")]
        if not any(fnmatchcase(path, source) for source in sources):
            continue
        if destination == f"/project/{path}" or (
            destination == "/project/" and (path in FILES or "--parents" in tokens)
        ):
            return
    pytest.fail(f"Reviewed definition {path} is missing from the jobs project stage")


@pytest.mark.parametrize(
    "path",
    ["shell.yml", "pages", "blocks", "actions", "records", "connections", "alerts"],
)
def test_jobs_page_definitions_are_optional_and_read_only(
    repo_root: Path, path: str
) -> None:
    text = (repo_root / "stack/project/jobs.Dockerfile").read_text()
    project = text.split("FROM ${BASE_IMAGE} AS project\n", 1)[1].split(
        "FROM project AS sync_catalog\n", 1
    )[0]
    copies = re.findall(r"^COPY (.+) /project/$", project.replace("\\\n", ""), re.M)
    assert any(
        "--parents" in tokens
        and "--chmod=u=rwX,go=rX" in tokens
        and not any(token.startswith("--chown=") for token in tokens)
        and "stack.yml" in tokens
        and any(source != path and fnmatchcase(path, source) for source in tokens)
        for arguments in copies
        for tokens in [arguments.split()]
    ), path


def stages_of(text: str) -> dict[str, str]:
    """Each stage of a Dockerfile by name, its instructions without comments."""
    code = re.sub(r"^#.*\n", "", text, flags=re.M)
    return {
        header.split(" AS ")[-1]: body
        for stage in re.split(r"^FROM ", code, flags=re.M)[1:]
        for header, _, body in [stage.partition("\n")]
    }


# What mb build passes anew for each commit.
PER_COMMIT = re.compile(
    r"GIT_SHA|SYNC_ENABLED|SYNC_DEFINITION_DIGEST|ANSWERS_QUESTIONS"
)


def test_what_changes_with_each_commit_comes_after_every_cached_step(
    repo_root: Path,
) -> None:
    """A step below a value runs again whenever the value changes, so one above pip
    or dbt would make each deploy pay for both."""
    jobs = stages_of((repo_root / "stack/project/jobs.Dockerfile").read_text())
    for name in ("dbt_packages", "dbt_files", "parsed_models", "compiled_models"):
        # Unsetting the core image's own GIT_SHA is no read of it.
        body = re.sub(r"unset GIT_SHA|env -u GIT_SHA", "", jobs[name])
        assert not PER_COMMIT.search(body), name
    api = stages_of((repo_root / "stack/project/api.Dockerfile").read_text())
    for project in (jobs["project"], api["project"]):
        found = PER_COMMIT.search(project)
        assert found
        assert not re.search(r"^(COPY|RUN|ADD) ", project[found.start() :], re.M)


def glob_regex(pattern: str) -> re.Pattern[str]:
    """A .dockerignore pattern as Docker reads it: ** crosses folders, * does not."""
    if pattern.endswith("**") and not re.search(r"[*?[\\]", pattern[:-2]):
        return re.compile(re.escape(pattern[:-2]) + r"[\s\S]*")
    if pattern.startswith("**") and not re.search(r"[*?[\\]", pattern[2:]):
        suffix = pattern[2:]
        regex = r"[\s\S]*" + re.escape(suffix)
        if suffix.startswith("/"):
            regex += "|" + re.escape(suffix[1:])
        return re.compile(regex)
    regex = ""
    position = 0
    while position < len(pattern):
        if pattern.startswith("**/", position):
            regex += "(?:.*/)?"
            position += 3
        elif pattern.startswith("**", position):
            regex += ".*"
            position += 2
        elif pattern[position] == "*":
            regex += "[^/]*"
            position += 1
        elif pattern[position] == "?":
            regex += "[^/]"
            position += 1
        elif pattern[position] == "[":
            end = pattern.index("]", position)
            regex += pattern[position : end + 1]
            position = end + 1
        else:
            regex += re.escape(pattern[position])
            position += 1
    return re.compile(regex)


def ignore_lines(text: str) -> list[str]:
    return [line.removesuffix("\r") for line in text.split("\n")]


def context_rules(dockerignore: list[str]) -> list[tuple[bool, str]]:
    rules = []
    for index, raw_line in enumerate(dockerignore):
        line = raw_line.removeprefix("\ufeff") if index == 0 else raw_line
        if line.startswith("#"):
            continue
        line = line.strip(GO_SPACE)
        if line:
            pattern = normpath(line.removeprefix("!").strip(GO_SPACE)).strip("/")
            rules.append((line.startswith("!"), pattern))
    return rules


def in_context(dockerignore: list[str], path: str) -> bool:
    """Whether a file reaches the build.

    The last pattern that matches the path, or a folder above it, decides. That
    is why `!secrets` alone lets every file in secrets/ through.
    """
    parts = path.split("/")
    chain = ["/".join(parts[: count + 1]) for count in range(len(parts))]
    included = True
    for negated, pattern in context_rules(dockerignore):
        regex = glob_regex(pattern)
        if any(regex.fullmatch(candidate) for candidate in chain):
            included = negated
    return included


def in_context_walker(dockerignore: list[str], path: str) -> bool:
    """Carry MatchesUsingParentResults state, conservatively visiting every child."""
    rules = context_rules(dockerignore)
    parent = [False] * len(rules)
    parts = path.split("/")
    for count in range(1, len(parts) + 1):
        candidate = "/".join(parts[:count])
        excluded = False
        current = [False] * len(rules)
        for index, (negated, pattern) in enumerate(rules):
            match = parent[index]
            if not match:
                if negated != excluded:
                    continue
                match = bool(glob_regex(pattern).fullmatch(candidate))
            current[index] = match
            if match:
                excluded = not negated
        parent = current
    return not excluded


ContextMatcher = Callable[[list[str], str], bool]
MATCHERS = (in_context, in_context_walker)


# A project's files, with the ones that must never reach an image among them.
PLANTED = [
    "stack.yml",
    "compose.yml",
    "compose.warehouse_gateway.yml",
    ".metrics_book/stack/runner/src/metrics_book_runner/warehouse_gateway.py",
    "README.md",
    "semantic/apps/dashboard.html",
    "semantic/models/orders.aml",
    "terms/revenue.md",
    "terms/.git/config",
    "terms/nested/.git/objects/ab/cd",
    "access/assignments.yml",
    "access/service_accounts.yml",
    "access/policies/orders.yaml",
    "access/policies/.git/config",
    "access/policies/sub/.git/config",
    "access/tests/orders_test.yaml",
    "pipelines/shopify.py",
    "transform/models/orders.sql",
    "jobs/nightly.yml",
    "secrets/.gitkeep",
    "secrets/.sops.yaml",
    "secrets/api.enc.yaml",
    "secrets/jobs.enc.yaml",
    "secrets/serve_init.enc.yaml",
    "secrets/anfra.enc.yaml",
    "secrets/anfra.enc.yaml/.git/config",
    "semantic/.anfra/data_sources.yml",
    "semantic/.anfra/x.aml",
    "semantic/.github/creds.aml",
    "semantic/target/model.aml",
    "semantic/node_modules/model.aml",
    "semantic/apps/node_modules/report.html",
    "secrets/keys.txt",
    "secrets/jobs.enc.yaml.bak",
    "secrets/old/jobs.enc.yaml",
    ".env.local",
    "secrets/.env.local",
    "semantic/apps/.env",
    "access/policies/prod.key",
    ".metrics_book/stack/cerbos/config.yaml",
    ".metrics_book/stack/cerbos/extra.yaml",
    ".metrics_book/stack/postgres/init/01_roles.sh",
    ".metrics_book/stack/postgres/init/.git/config",
    ".metrics_book/stack/postgres/unrelated.sql",
]
# What each image's build gets of them: what it copies, and of the secrets only
# the encrypted file of each container that runs from it (serve_init runs the
# jobs image).
CONTEXTS = {
    "api": [
        "stack.yml",
        "semantic/apps/dashboard.html",
        "terms/revenue.md",
        "access/assignments.yml",
        "access/service_accounts.yml",
        "secrets/api.enc.yaml",
    ],
    "jobs": [
        "stack.yml",
        "access/assignments.yml",
        "access/service_accounts.yml",
        "access/policies/orders.yaml",
        "access/tests/orders_test.yaml",
        "semantic/apps/dashboard.html",
        "semantic/models/orders.aml",
        "terms/revenue.md",
        "pipelines/shopify.py",
        "jobs/nightly.yml",
        "transform/models/orders.sql",
        "secrets/jobs.enc.yaml",
        "secrets/serve_init.enc.yaml",
    ],
    "anfra": [
        "stack.yml",
        "semantic/models/orders.aml",
        "secrets/anfra.enc.yaml",
    ],
    "cerbos": ["access/policies/orders.yaml", ".metrics_book/stack/cerbos/config.yaml"],
    "postgres": [".metrics_book/stack/postgres/init/01_roles.sh"],
}


def test_the_matcher_reads_a_folder_pattern_as_all_of_its_files() -> None:
    assert in_context(["*", "!secrets"], "secrets/keys.txt")
    assert not in_context(["*", "!secrets", "secrets/*"], "secrets/keys.txt")
    assert in_context(
        ["*", "!secrets", "secrets/*", "!secrets/a.enc.yaml"], "secrets/a.enc.yaml"
    )
    assert not in_context(["*", "!a", "**/.env*"], "a/.env.local")
    assert not in_context(["*", "!a", "**/.env*"], "a/b/.env")


@pytest.mark.parametrize("service", ["jobs", "api", "anfra"])
@pytest.mark.parametrize("matcher", MATCHERS)
def test_semantic_context_admits_only_consumed_files(
    repo_root: Path, matcher: ContextMatcher, service: str
) -> None:
    ignore_path = repo_root / f"stack/project/{service}.Dockerfile.dockerignore"
    rules = ignore_lines(ignore_path.read_text(newline=""))
    for name in (
        "sa.json",
        "nested/sa.json",
        "reader.pem",
        "reader.key/nested/model.aml",
        "apps/reader.key/nested/report.html",
        "reader.p12",
        "token.txt",
        "x.yml/sa.json",
        "metric_tree.yml/sa.json",
        ".github/creds.yml",
        "apps/a.html/key.pem",
        "x.aml/sa.json",
        "x.aml/a\nb.aml",
        "x.AML/a\nb.AML",
        "apps/a.html/a\nb.html",
        "apps/a.html/deeper/a\nb.html",
        "x.AML/sa.json",
        "metric_tree.schema.json/sa.json",
        "_meta.yaml/sa.json",
        "golden_queries/x.yml/sa.json",
        "apps/dashboard.yml",
        "models/orders.yml",
        ".github/creds.aml",
        ".github/a\nb.aml",
        ".github/nested/a\nb.aml",
        "target/nested/model.aml",
        "apps/target/nested/a\nb.html",
        "apps/target/a\nb.html",
        "apps/.github/creds.html",
    ):
        assert not matcher(rules, f"semantic/{name}"), (service, name)
    semantic = repo_root / "templates/ecommerce/semantic"
    for path in semantic.rglob("*"):
        if path.is_file() and not any(
            part in GENERATED for part in path.relative_to(semantic).parts
        ):
            relative = path.relative_to(semantic).as_posix()
            expected = path.suffix == ".aml" or relative == "metric_tree.schema.json"
            if service == "api":
                expected = relative.startswith("apps/") and path.suffix == ".html"
            elif service == "jobs":
                expected = (
                    path.suffix == ".aml"
                    or (
                        relative.startswith("apps/")
                        and (path.suffix == ".html" or path.name == "_meta.yaml")
                    )
                    or relative == "metric_tree.yml"
                    or (
                        relative.startswith("metric_tree/")
                        and path.name == "metric_tree.yml"
                    )
                    or (relative.startswith("areas/") and path.suffix == ".yml")
                    or relative == "metric_values.yml"
                )
            assert matcher(rules, f"semantic/{relative}") == expected, (
                service,
                relative,
            )
    for folder in (*sorted(GENERATED), ".anfra"):
        for name in (f"{folder}/model.aml", f"apps/{folder}/report.html"):
            assert not matcher(rules, f"semantic/{name}"), (service, name)
    for suffix in ("aml", "amL", "aMl", "aML", "Aml", "AmL", "AMl", "AML"):
        assert matcher(rules, f"semantic/models/orders.{suffix}") == (
            service == "anfra" or (service == "jobs" and suffix == "aml")
        )


@pytest.mark.parametrize("matcher", MATCHERS)
def test_the_jobs_image_takes_the_metric_tree_from_either_place(
    repo_root: Path, tmp_path: Path, matcher: ContextMatcher
) -> None:
    places = {
        "semantic/metric_tree.yml",
        "semantic/metric_tree/own/metric_tree.yml",
    }
    for relative in places:
        path = tmp_path / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("roots: []\nedges: []\n")
    rules = ignore_lines(
        (repo_root / "stack/project/jobs.Dockerfile.dockerignore").read_text(newline="")
    )
    assert {relative for relative in places if matcher(rules, relative)} == places
    assert {
        path.relative_to(tmp_path).as_posix()
        for path in definition_files(tmp_path, "semantic")
    } == places


@pytest.mark.parametrize(
    "source", ["templates/ecommerce", "examples/ecommerce", "init"]
)
@pytest.mark.parametrize("matcher", MATCHERS)
def test_jobs_context_preserves_definition_digest(
    repo_root: Path, matcher: ContextMatcher, tmp_path: Path, source: str
) -> None:
    tree = tmp_path / "tree"
    if source == "init":
        testkit.project(tree, "digest_context")
    else:
        shutil.copytree(
            repo_root / source, tree, ignore=shutil.ignore_patterns(*GENERATED)
        )
    rules = ignore_lines(
        (repo_root / "stack/project/jobs.Dockerfile.dockerignore").read_text(newline="")
    )
    filtered = tmp_path / "filtered"
    filtered.mkdir()
    for path in tree.rglob("*"):
        relative = path.relative_to(tree).as_posix()
        if path.is_file() and definition_covered(relative) and matcher(rules, relative):
            destination = filtered / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, destination)
    before = definition_digest(tree)
    assert definition_digest(filtered) == before
    for root in (tree, filtered):
        (root / "semantic").mkdir(exist_ok=True)
        (root / "semantic/notes.md").write_text("Development notes\n")
        assert definition_digest(root) == before


@pytest.mark.parametrize("matcher", MATCHERS)
def test_jobs_context_admits_only_page_and_write_definitions(
    repo_root: Path, tmp_path: Path, matcher: ContextMatcher
) -> None:
    rules = ignore_lines(
        (repo_root / "stack/project/jobs.Dockerfile.dockerignore").read_text()
    )
    admitted = {
        "shell.yml",
        "pages/overview.yml",
        "pages/partners/[partner].yml",
        "blocks/chart.js",
        *(
            f"{root}/contact.yml"
            for root in ("actions", "records", "connections", "alerts")
        ),
    }
    refused = {
        f"{root}/{name}"
        for root in ("pages", "blocks", "actions", "records", "connections", "alerts")
        for name in ("note.md", "binary.bin", "script.py", "nested/note.txt")
    } | {
        "shell.yml/note.txt",
        "pages/overview.yml/note.txt",
        "blocks/chart.js/note.txt",
        "blocks/nested/chart.js",
        "blocks/chart.mjs",
        "blocks/chart.ts",
        "blocks/chart.tsx",
        "actions/nested/contact.yml",
        "records/nested/contact.yml",
        "connections/nested/contact.yml",
        "alerts/nested/contact.yml",
    }
    for relative in admitted | refused:
        path = tmp_path / relative
        # Matching directories must never re-admit arbitrary descendants.
        if not any(relative.startswith(parent + "/") for parent in admitted):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("context canary\n")
        assert matcher(rules, relative) == (relative in admitted), relative
    for source in ("examples/ecommerce", "templates/ecommerce"):
        project = repo_root / source
        paths = [project / "shell.yml"] + [
            path
            for root in (
                "pages",
                "blocks",
                "actions",
                "records",
                "connections",
                "alerts",
            )
            for path in (project / root).rglob("*")
            if path.is_file()
        ]
        for path in paths:
            if path.is_file():
                assert matcher(rules, path.relative_to(project).as_posix()), path


def test_context_matcher_supports_docker_character_classes() -> None:
    rules = ["*", "!semantic/**/*.[aA][mM][lL]", "semantic/**/*.[aA][mM][lL]/**"]
    assert in_context(rules, "semantic/orders.AmL")
    assert not in_context(rules, "semantic/orders.AmL/sa.json")


@pytest.mark.parametrize("matcher", MATCHERS)
@pytest.mark.parametrize(
    ("rule", "path"),
    [
        ("! semantic/**/*.aml", "semantic/orders.aml"),
        ("!\tsemantic/**/*.aml", "semantic/orders.aml"),
        ("! /semantic/x", "semantic/x"),
        ("  !semantic/x", "semantic/x"),
        ("!./terms", "terms/revenue.md"),
    ],
)
def test_context_matcher_trims_negated_patterns(
    matcher: ContextMatcher, rule: str, path: str
) -> None:
    assert matcher(["*", rule], path)


@pytest.mark.parametrize("matcher", MATCHERS)
@pytest.mark.parametrize("rule", ["\ufeff*", "  #terms"])
def test_context_matcher_reads_bom_and_indented_hash(
    matcher: ContextMatcher, rule: str
) -> None:
    assert not matcher([rule, "", "  "], "#terms")


@pytest.mark.parametrize("service", (*SERVICES, "postgres"))
@pytest.mark.parametrize("matcher", MATCHERS)
def test_the_build_context_holds_only_what_the_image_copies_and_its_own_secrets(
    repo_root: Path, matcher: ContextMatcher, service: str
) -> None:
    ignore_path = repo_root / f"stack/project/{service}.Dockerfile.dockerignore"
    dockerignore = ignore_lines(ignore_path.read_text(newline=""))

    in_the_build = {path for path in PLANTED if matcher(dockerignore, path)}

    assert in_the_build == set(CONTEXTS[service])


@pytest.mark.parametrize("matcher", MATCHERS)
@pytest.mark.parametrize("path", [*FILES, *DIRECTORIES])
def test_the_jobs_context_admits_every_reviewed_definition(
    repo_root: Path, matcher: ContextMatcher, path: str
) -> None:
    # The image can copy only what the context holds; a dropped `!` rule would
    # make every sync build with that folder refuse with sync.definition_changed.
    ignore_path = repo_root / "stack/project/jobs.Dockerfile.dockerignore"
    dockerignore = ignore_lines(ignore_path.read_text(newline=""))
    # Use a consumed path in each root; write declarations are not recursive.
    file = (
        path
        if path in FILES
        else "semantic/models/orders.aml"
        if path == "semantic"
        else "blocks/chart.js"
        if path == "blocks"
        else f"{path}/definition.yml"
        if path in {"actions", "records", "connections", "alerts"}
        else f"{path}/nested/definition.yml"
    )

    assert matcher(dockerignore, file)
    if path in DIRECTORIES:
        for secret in (".git/config", ".env", "service.key"):
            assert not matcher(dockerignore, f"{path}/{secret}")


def test_setup_installs_the_uv_that_mb_init_puts_in_a_project(
    repo_root: Path,
) -> None:
    setup = (repo_root / "stack/dev/setup.sh").read_text()

    assert f"UV_VERSION={UV_VERSION}\n" in setup


def test_setup_is_executable_and_checks_every_download(repo_root: Path) -> None:
    path = repo_root / "stack/dev/setup.sh"
    setup = path.read_text()

    assert path.stat().st_mode & 0o111 == 0o111
    assert setup.startswith("#!/usr/bin/env bash\n")
    assert "set -euo pipefail" in setup
    assert setup.count("download_checked \\") == 2
    for tool in ("uv", "sops", "age", "pnpm"):
        assert f"have {tool}" in setup
    assert "uv sync" in setup
    assert "pnpm install --frozen-lockfile" in setup


def test_image_references_use_current_pins(repo_root: Path) -> None:
    compose = yaml.safe_load((repo_root / "stack/compose.yml").read_text())
    expected = compose["services"]["postgres"]["image"].encode().split(b"@")[1]
    prefix = rb"pgvector/pgvector(?::pg18)?@"
    tracked = subprocess.check_output(
        ["git", "ls-files", "-z"], cwd=repo_root, text=True
    ).split("\0")
    for relative in filter(None, tracked):
        # Measurements retain the image pins they recorded.
        if relative in (
            "stack/monitoring/pins.json",
            "stack/monitoring/exporter-evidence.md",
        ) or any(
            part.startswith(".env") or part.endswith(".key")
            for part in Path(relative).parts
        ):
            continue
        references = re.findall(
            prefix + rb"([^\s`\"'\\]+)", (repo_root / relative).read_bytes()
        )
        assert all(reference == expected for reference in references), relative
    assert (
        "node:24-slim@sha256:"
        "dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54"
        in (repo_root / "apps/site/Dockerfile").read_text()
    )


def test_context_matcher_uses_go_newline_semantics() -> None:
    assert glob_regex("a/**").fullmatch("a/b\nc")
    assert glob_regex("**/c").fullmatch("a\nb/c")
    assert glob_regex("**/c").fullmatch("c")
    assert not glob_regex("a*/**").fullmatch("a/b\nc")
    assert glob_regex("a/*").fullmatch("a/b\nc")


@pytest.mark.parametrize(
    "text",
    [
        "*\n!terms\n",
        "*\n!semantic\n",
        "\ufeff! semantic/**/*.aml\n*\n!semantic\nsemantic/**\n!terms\n",
        *[
            before + "*\n!semantic\nsemantic/**\n!terms\n" + after
            for rule in (
                "!semantic/extra\n",
                "! semantic/**/*.aml\n",
                "!\tsemantic/**/*.aml\n",
                "! /semantic/x\n",
                "semantic/**\n",
                "!semantic\n",
                "!semantic*/**/*.aml\n",
                "!**/*.aml\n",
                "**/x\n",
                "  #x/../semantic/**\n",
            )
            for before, after in ((rule, ""), ("", rule))
        ],
    ],
)
def test_jobs_semantic_section_refuses_missing_anchors_and_outside_rules(
    repo_root: Path, tmp_path: Path, text: str
) -> None:
    sync = runpy.run_path(str(repo_root / "apps/cli/scripts/sync_assets.py"))
    path = tmp_path / "jobs.dockerignore"
    path.write_text(text)
    with pytest.raises(ValueError, match="semantic section"):
        sync["jobs_semantic_section"](path.read_text(), "!semantic\n")


@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_jobs_semantic_section_strips_first_line_bom(
    repo_root: Path, newline: str
) -> None:
    sync = runpy.run_path(str(repo_root / "apps/cli/scripts/sync_assets.py"))
    assert (
        sync["jobs_semantic_section"](
            "\ufeff!semantic\nsemantic/**\n!terms\n".replace("\n", newline),
            "!semantic\n",
        )
        == "!semantic\n!terms\n"
    )


@pytest.mark.parametrize(
    "pattern",
    [
        "?.aml",
        "[ab].aml",
        "**.aml",
        "a\\b.aml",
        "caf\u00e9.aml",
        ".",
        "..",
        "./model.aml",
        "../model.aml",
        "models/./x.aml",
        "models/../x.aml",
        "models//x.aml",
        "/models/x.aml",
        "models/",
        "",
    ],
)
@pytest.mark.parametrize("section", ["semantic_files", "jobs_definition_files"])
def test_definition_list_refuses_unsupported_globs(
    repo_root: Path, monkeypatch: pytest.MonkeyPatch, pattern: str, section: str
) -> None:
    sync = runpy.run_path(str(repo_root / "apps/cli/scripts/sync_assets.py"))
    if section == "semantic_files":
        monkeypatch.setitem(sync["PATHS"], section, [pattern])
    else:
        monkeypatch.setitem(sync["PATHS"][section], "pages", [pattern])
    with pytest.raises(ValueError, match=section):
        sync["expected_assets"]()


@pytest.mark.parametrize("anchor", ["!shell.yml", "!access"])
def test_jobs_definition_section_requires_anchors(
    repo_root: Path, monkeypatch: pytest.MonkeyPatch, anchor: str
) -> None:
    sync = runpy.run_path(str(repo_root / "apps/cli/scripts/sync_assets.py"))
    monkeypatch.setitem(
        sync["expected_assets"].__globals__,
        "jobs_semantic_section",
        lambda current, _section: current.replace(anchor + "\n", "", 1),
    )
    with pytest.raises(ValueError, match="jobs definition section"):
        sync["expected_assets"]()


def test_template_tree_ships_no_refused_definition_paths(repo_root: Path) -> None:
    root = repo_root / "templates/ecommerce"
    assert not [
        path.relative_to(root).as_posix()
        for path in root.rglob("*")
        if path.is_file()
        and not GENERATED.intersection(path.relative_to(root).parts)
        and definition_covered(path.relative_to(root).as_posix())
        and definition_excluded(path.relative_to(root).as_posix())
    ]


@pytest.mark.parametrize("matcher", MATCHERS)
@pytest.mark.parametrize(
    "rule",
    [
        *[f"#comment{c}**/.git" for c in "\u2028\x85\v\f\x1c\x1d\x1e\r"],
        *[f"{c}**/.git" for c in "\x1c\x1d\x1e\x1f"],
    ],
)
def test_ignore_reader_matches_docker(matcher: ContextMatcher, rule: str) -> None:
    assert matcher(ignore_lines(rule + "\n"), "terms/.git/config")


def test_project_ignores_use_portable_characters(repo_root: Path) -> None:
    for folder in ("stack/project", "apps/cli/src/metrics_book/dev/shipped/project"):
        paths = list((repo_root / folder).glob("*.dockerignore"))
        assert {path.name for path in paths} == {
            f"{service}.Dockerfile.dockerignore" for service in (*SERVICES, "postgres")
        }, folder
        for path in paths:
            assert all(
                c == 10 or (32 <= c <= 126 and c != 92) for c in path.read_bytes()
            ), path


@pytest.mark.parametrize("folder", ["stack/project"])
@pytest.mark.parametrize("character", ["\u2028", "\\", "\r", "\x1c", "\t"])
def test_sync_refuses_nonportable_ignore_characters(
    repo_root: Path, tmp_path: Path, folder: str, character: str
) -> None:
    sync = runpy.run_path(str(repo_root / "apps/cli/scripts/sync_assets.py"))
    for directory in ("stack/project", "shipped/project"):
        (tmp_path / directory).mkdir(parents=True)
        for service in (*SERVICES, "postgres"):
            (tmp_path / directory / f"{service}.Dockerfile.dockerignore").write_text(
                "*\n"
            )
    path = tmp_path / folder / "api.Dockerfile.dockerignore"
    path.write_text(f"#comment{character}**/.git\n")
    sync["expected_assets"].__globals__.update(
        REPOSITORY=tmp_path, SHIPPED=tmp_path / "shipped"
    )
    with pytest.raises(ValueError, match=r"printable ASCII.*backslash"):
        sync["expected_assets"]()


@pytest.mark.parametrize("folder", ["stack/project"])
@pytest.mark.parametrize("change", ["missing", "empty", "extra"])
def test_sync_requires_exact_ignore_files(
    repo_root: Path, tmp_path: Path, folder: str, change: str
) -> None:
    sync = runpy.run_path(str(repo_root / "apps/cli/scripts/sync_assets.py"))
    for directory in ("stack/project", "shipped/project"):
        source = repo_root / (
            "apps/cli/src/metrics_book/dev/shipped/project"
            if directory.startswith("shipped")
            else directory
        )
        shutil.copytree(source, tmp_path / directory)
    target = tmp_path / folder
    if change == "extra":
        (target / "extra.dockerignore").write_text("*\n")
    else:
        for path in target.glob("*.dockerignore"):
            if change == "empty" or path.name == "api.Dockerfile.dockerignore":
                path.unlink()
    sync["expected_assets"].__globals__.update(
        REPOSITORY=tmp_path, SHIPPED=tmp_path / "shipped"
    )
    with pytest.raises(ValueError, match=r"require exactly.*dockerignore"):
        sync["expected_assets"]()


@pytest.mark.parametrize("section", ["anfra", "jobs"])
@pytest.mark.parametrize(
    "component", ["café", "x\n!semantic/**", "!x", "x/y", "", ".", "..", "*", "**"]
)
def test_sync_refuses_nonportable_generated_ignores(
    repo_root: Path, monkeypatch: pytest.MonkeyPatch, section: str, component: str
) -> None:
    sync = runpy.run_path(str(repo_root / "apps/cli/scripts/sync_assets.py"))
    if section == "anfra":
        monkeypatch.setitem(
            sync["expected_assets"].__globals__, "ANFRA_EXCLUDES", (component,)
        )
    else:
        monkeypatch.setitem(sync["PATHS"], "semantic_excluded_components", [component])
    label = "ANFRA_EXCLUDES" if section == "anfra" else "semantic_excluded_components"
    with pytest.raises(ValueError, match=label):
        sync["expected_assets"]()


def test_sync_refuses_nonportable_generated_text(
    repo_root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sync = runpy.run_path(str(repo_root / "apps/cli/scripts/sync_assets.py"))
    monkeypatch.setitem(
        sync["expected_assets"].__globals__,
        "jobs_semantic_section",
        lambda _current, _section: "semantic/caf\u00e9\n",
    )
    with pytest.raises(ValueError, match=r"printable ASCII.*backslash"):
        sync["expected_assets"]()


@pytest.mark.parametrize("change", ["missing", "damaged", "crlf", "undecodable"])
def test_sync_repairs_shipped_ignore_files(
    repo_root: Path, tmp_path: Path, change: str
) -> None:
    sync = runpy.run_path(str(repo_root / "apps/cli/scripts/sync_assets.py"))
    shipped = tmp_path / "project"
    shutil.copytree(sync["SHIPPED"] / "project", shipped)
    path = shipped / "api.Dockerfile.dockerignore"
    if change == "missing":
        path.unlink()
    elif change == "crlf":
        path.write_bytes(path.read_bytes().replace(b"\n", b"\r\n"))
    elif change == "undecodable":
        path.write_bytes(b"\xff")
    else:
        path.write_bytes(b"# damaged\r\n")
    sync["expected_assets"].__globals__.update(
        SHIPPED=tmp_path,
        COPIED_FOLDERS=(*sync["COPIED_FOLDERS"][:-1], ("stack/project", "*", shipped)),
    )
    expected = {
        path: text
        for path, text in sync["expected_assets"]().items()
        if path.is_relative_to(tmp_path)
    }
    assert sync["differences"](expected, ()) == [path]
    sync["write"](expected, ())
    assert sync["differences"](expected, ()) == []
    assert path.read_bytes() == (repo_root / "stack/project" / path.name).read_bytes()


def test_sync_uses_the_shared_service_list(repo_root: Path) -> None:
    sync = runpy.run_path(str(repo_root / "apps/cli/scripts/sync_assets.py"))
    sync["expected_assets"].__globals__["SERVICES"] = (*SERVICES, "extra")
    with pytest.raises(ValueError, match=r"require exactly.*extra.Dockerfile"):
        sync["expected_assets"]()
