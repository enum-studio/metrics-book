"""Refresh the source pin and registry membership, never the licensed rules.

Run with the reviewed upstream commit, then run sync_assets.py. Membership is
read from https://semgrep.dev/c/p/python and https://semgrep.dev/c/p/typescript.
The pin also lists the rules the core repository's own scan skips: each one
needs a module of a framework the core never uses (docs/decisions/semgrep.md).
"""

import argparse
import io
import json
import re
import tarfile
from hashlib import sha256
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory

import httpx
import yaml

from metrics_book.checks.semgrep_rules import REPOSITORY
from metrics_book.skills.lock import is_sha
from metrics_book.skills.upstream import GitHubUpstream

# Rule-id prefix of a framework no package.json, lockfile or import of the core
# names, and the module a pattern must name for its rule to need that framework.
# Each is proven absent in docs/decisions/semgrep.md; re-check before a re-pin.
ABSENT_FRAMEWORKS = {
    "javascript.angular.": r"@angular|\bangular\.",
    "javascript.argon2.": r"argon2",
    "javascript.aws-lambda.": r"aws-lambda",
    "javascript.chrome-remote-interface.": r"chrome-remote-interface",
    "javascript.deno.": r"\bDeno\.",
    "javascript.express.": r"\bexpress\b",
    "javascript.intercom.": r"intercom",
    "javascript.jsonwebtoken.": r"jsonwebtoken",
    "javascript.jwt-simple.": r"jwt-simple",
    "javascript.passport-jwt.": r"passport",
    "javascript.sequelize.": r"sequelize",
    "python.aws-lambda.": r"aws_lambda|awslambdaric",
    "python.distributed.": r"\bdistributed\b|\bdask\b",
    "python.django.": r"\bdjango\b",
    "python.fastapi.": r"\bfastapi\b",
    "python.flask.": r"\bflask\b",
    "python.pycryptodome.": r"\bCrypto(dome)?\b",
    "python.pymongo.": r"\bpymongo\b",
    "python.pyramid.": r"\bpyramid\b",
    "python.twilio.": r"\btwilio\b",
    "typescript.angular.": r"@angular",
    "typescript.aws-cdk.": r"aws-cdk",
}


def names(text: str, module: re.Pattern[str], *, regex: bool = False) -> bool:
    """Whether text names the module in a way every match must contain.

    A regex counts only when plain: with an alternative, a quantifier, a class
    or a group flag it may match without the module.
    """
    if regex:
        # Only a plain regex: an alternative, a quantifier, a class or a group
        # flag may let it match without the module.
        return bool(module.search(text)) and not any(
            token in text for token in ("|", "?", "*", "{", "}", "[", "(?")
        )
    literals = re.findall(r'"=~/(.*?)/"', text)
    if module.search(re.sub(r'"=~/.*?/"', '""', text)):
        return True
    return any(names(literal, module, regex=True) for literal in literals)


def needs(node: object, module: re.Pattern[str]) -> bool:
    """Whether every match of this pattern node names the module.

    A pattern, an inside or a regex needs it when its text names it; an either
    when each branch does; a conjunction when one positive part does. A
    pattern-not never anchors a match.
    """
    if isinstance(node, str):
        return names(node, module)
    if isinstance(node, list):
        return any(needs(part, module) for part in node)
    if not isinstance(node, dict):
        return False
    for key, value in node.items():
        if key in {"pattern", "pattern-inside"}:
            found = needs(value, module)
        elif key in {"pattern-regex", "regex"}:
            found = isinstance(value, str) and names(value, module, regex=True)
        elif key == "pattern-either":
            found = all(needs(branch, module) for branch in value)
        elif key == "patterns":
            found = any(needs(part, module) for part in value)
        elif key == "metavariable-pattern":
            parts = {k: v for k, v in value.items() if k != "metavariable"}
            found = needs(parts, module)
        elif key == "metavariable-regex":
            found = names(value.get("regex", ""), module, regex=True)
        else:
            found = False
        if found:
            return True
    return False


def needs_framework(rule: dict[str, object], module: re.Pattern[str]) -> bool:
    """A taint rule needs it when all its sources or all its sinks do."""
    if rule.get("mode") == "taint":
        return any(
            isinstance(side, list) and all(needs(part, module) for part in side)
            for side in (rule.get("pattern-sources"), rule.get("pattern-sinks"))
        )
    return needs(
        {
            key: rule[key]
            for key in ("pattern", "patterns", "pattern-either", "pattern-regex")
            if key in rule
        },
        module,
    )


def skipped_in_core(content: bytes, wanted: set[str]) -> list[str]:
    skipped = []
    with tarfile.open(fileobj=io.BytesIO(content)) as tar:
        for member in tar.getmembers():
            if not member.isfile() or not member.name.endswith((".yml", ".yaml")):
                continue
            prefix = ".".join(PurePosixPath(member.name).with_suffix("").parts[1:])
            framework = next(
                (name for name in ABSENT_FRAMEWORKS if prefix.startswith(name)), None
            )
            source = tar.extractfile(member)
            if framework is None or source is None:
                continue
            module = re.compile(ABSENT_FRAMEWORKS[framework])
            for rule in yaml.safe_load(source).get("rules", []):
                identifier = prefix + "." + rule["id"]
                if identifier in wanted and needs_framework(rule, module):
                    skipped.append(identifier)
    return sorted(skipped)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("commit", help="Full reviewed semgrep-rules commit SHA")
    arguments = parser.parse_args()
    if not is_sha(arguments.commit):
        parser.error("commit must be a full SHA")
    with TemporaryDirectory() as temporary:
        archive = Path(temporary) / "source.tar.gz"
        GitHubUpstream().download(REPOSITORY, arguments.commit, archive)
        content = archive.read_bytes()
    packs = {}
    with httpx.Client(timeout=30, follow_redirects=True) as client:
        for pack in ("p/python", "p/typescript"):
            response = client.get(f"https://semgrep.dev/c/{pack}")
            response.raise_for_status()
            packs[pack] = sorted(
                rule["id"] for rule in yaml.safe_load(response.text)["rules"]
            )
    target = Path(__file__).resolve().parents[3] / ".semgrep/upstream.json"
    target.write_text(
        json.dumps(
            dict(
                commit=arguments.commit,
                sha256=sha256(content).hexdigest(),
                packs=packs,
                skipped_in_core=skipped_in_core(content, set().union(*packs.values())),
            ),
            indent=2,
        )
        + "\n"
    )
