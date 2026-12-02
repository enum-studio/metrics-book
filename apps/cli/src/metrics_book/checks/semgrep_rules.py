"""Fetch licensed rules locally without redistributing them with mb."""

import io
import json
import os
import stat
import tarfile
from hashlib import sha256
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory

import yaml

from metrics_book.assets import ASSETS
from metrics_book.checks.tools import ToolUnavailableError
from metrics_book.output.refusal import RefusalError
from metrics_book.remote.private_dir import open_private_dir
from metrics_book.skills.archive import check_members
from metrics_book.skills.errors import UnsafeArchiveError, UpstreamError
from metrics_book.skills.upstream import GitHubUpstream, Upstream

PIN = ASSETS / "semgrep_rules.json"
REPOSITORY = "semgrep/semgrep-rules"


def refused(
    code: str,
    message: str,
    value: str = "",
    rule: str = "Require the pinned archive, safe paths and every recorded rule ID.",
    suggestion: str = "",
) -> ToolUnavailableError:
    finding = dict(
        code=f"semgrep_rules_{code}",
        file=PIN.name,
        line=0,
        field="semgrep_rules",
        what=message,
        value=value,
        rule=rule,
        suggestion=suggestion
        or {
            "duplicate": "Refresh the reviewed pin to an archive with unique rule IDs.",
            "unsafe": "Use safe rules and owned cache paths without shared writes.",
            "missing": "Refresh the pin with apps/cli/scripts/pin_semgrep_rules.py.",
            "unavailable": "Restore the network once to fill the cache, then rerun.",
            "filesystem": "Fix the permissions or free space of the cache folder.",
        }[code],
    )
    return ToolUnavailableError(json.dumps(finding))


def prepare_rules(
    pin: Path = PIN,
    cache: Path | None = None,
    upstream: Upstream | None = None,
    *,
    core: Path | None = None,
    in_core: bool = False,
) -> Path:
    """The pinned rules as one bundle, cached by its content.

    in_core leaves out the pin's skipped_in_core rules: each needs a framework
    module the core repository never uses (docs/decisions/semgrep.md). A
    project's scan keeps them, since its code may use that framework.
    """
    locked = json.loads(pin.read_text())
    home = cache or Path.home() / ".cache/metrics-book/semgrep-rules" / locked["commit"]
    try:
        if not home.is_relative_to(Path.home()) or ".." in home.parts:
            raise refused("unsafe", "Cache must be beneath HOME", str(home))
        try:
            # Creates every missing folder as 0700 whatever the umask is. A home
            # folder may itself be a repository (dotfiles), so projects stay allowed.
            with open_private_dir(
                home / "_", create=True, refuse_projects=False, root=Path.home()
            ):
                pass
        except RefusalError as error:
            raise refused(
                "unsafe", "Cache folders cannot be opened", str(home)
            ) from error
        for directory in (home, *home.parents):
            info = directory.lstat()
            if (
                info.st_uid != os.getuid()
                or info.st_mode & 0o022
                or not stat.S_ISDIR(info.st_mode)
            ):
                raise refused(
                    "unsafe",
                    "Cache directory is not trusted",
                    str(directory),
                    suggestion=f"chmod go-w {directory}",
                )
            if directory == Path.home():
                break
        with TemporaryDirectory(dir=home) as temporary:
            stage = Path(temporary)
            archive = home / "source.tar.gz"
            downloaded = not archive.exists()
            if downloaded:
                archive = stage / archive.name
                (upstream or GitHubUpstream()).download(
                    REPOSITORY, locked["commit"], archive
                )
            content = archive.read_bytes()
            measured = sha256(content).hexdigest()
            if measured != locked["sha256"]:
                raise refused(
                    "digest",
                    "Source archive digest mismatch",
                    measured,
                    f"Expected sha256 {locked['sha256']}",
                    suggestion=(
                        "codeload.github.com returned bytes that do not match the "
                        "pin. Check the network path or refresh the pin."
                        if downloaded
                        else f"Delete {home / 'source.tar.gz'} and rerun."
                    ),
                )
            selected = {}
            wanted = set().union(*locked["packs"].values())
            if in_core:
                wanted -= set(locked.get("skipped_in_core", ()))
            prefixes = {identifier.rsplit(".", 1)[0] for identifier in wanted}
            with tarfile.open(fileobj=io.BytesIO(content)) as tar:
                members = tar.getmembers()
                try:
                    top = check_members(members)
                except UnsafeArchiveError as error:
                    raise refused("unsafe", str(error)) from error
                for member in members:
                    if (
                        member.issym()
                        or member.islnk()
                        or (member.name == top and not member.isdir())
                    ):
                        raise refused(
                            "unsafe",
                            "Archive contains a link or a top-level file",
                            member.name,
                        )
                for member in members:
                    prefix = ".".join(
                        PurePosixPath(member.name).with_suffix("").parts[1:]
                    )
                    if (
                        not member.isfile()
                        or not member.name.endswith((".yml", ".yaml"))
                        or prefix not in prefixes
                    ):
                        continue
                    source = tar.extractfile(member)
                    if source is None:
                        raise refused("unsafe", "Rule file cannot be read", member.name)
                    document = yaml.safe_load(source)
                    if not isinstance(document, dict) or not isinstance(
                        document.get("rules"), list
                    ):
                        raise refused(
                            "unsafe", "Rule file must contain a rules list", member.name
                        )
                    for entry in document["rules"]:
                        if not isinstance(entry, dict) or not isinstance(
                            entry.get("id"), str
                        ):
                            raise refused(
                                "unsafe", "Rule must have a string ID", member.name
                            )
                        identifier = prefix + "." + entry["id"]
                        if identifier in wanted:
                            if identifier in selected:
                                raise refused(
                                    "duplicate", "Repeated pinned rule ID", identifier
                                )
                            selected[identifier] = {**entry, "id": identifier}
            if missing := wanted - selected.keys():
                raise refused(
                    "missing",
                    "Pinned rule IDs are absent from the archive",
                    ", ".join(sorted(missing)),
                )
            if core is not None:
                for rule_file in sorted(core.glob("*.yml")):
                    for entry in yaml.safe_load(rule_file.read_text())["rules"]:
                        identifier = "mb.semgrep." + entry["id"]
                        if identifier in selected:
                            raise refused(
                                "duplicate",
                                "Repeated core rule ID",
                                identifier,
                                suggestion="Give each shipped core rule a unique ID.",
                            )
                        selected[identifier] = {**entry, "id": identifier}
            rendered = (
                "# Modified locally: selected rules with qualified IDs.\n"
                "# Semgrep Rules License v1.0: https://semgrep.dev/legal/rules-license/\n"
                + yaml.safe_dump({"rules": list(selected.values())}, sort_keys=False)
            )
            rules = stage / f"rules-{sha256(rendered.encode()).hexdigest()}.yml"
            rules.write_text(rendered)
            rules.chmod(0o600)
            target = home / rules.name
            info = target.lstat() if target.exists() else None
            # Never reuse edited YAML, even when the archive is cached.
            if not (
                info
                and stat.S_ISREG(info.st_mode)
                and info.st_nlink == 1
                and info.st_uid == os.getuid()
                and stat.S_IMODE(info.st_mode) == 0o600
                and target.read_bytes() == rendered.encode()
            ):
                rules.replace(target)
            if downloaded:
                archive.replace(home / archive.name)
        return home / rules.name
    except OSError as error:
        where = str(error.filename or home)
        raise refused(
            "filesystem",
            error.strerror or str(error),
            where,
            suggestion=f"Fix the permissions or free space of {where}, then rerun.",
        ) from error
    except (UpstreamError, tarfile.TarError, yaml.YAMLError) as error:
        raise refused("unavailable", str(error)) from error
