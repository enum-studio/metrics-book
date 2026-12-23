"""Every tracked Dockerfile pins its frontend and external base images."""

import ast
import re
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
FRONTEND = (
    "# syntax=docker/dockerfile:1.20.0@sha256:"
    "26147acbda4f14c5add9946e2fd2ed543fc402884fd75146bd342a7f6271dc1d"
)
DOCKERFILES = [
    path
    for path in subprocess.check_output(
        ["git", "ls-files", "-z"], cwd=ROOT, text=True
    ).split("\0")
    if path.endswith("Dockerfile")
]


@pytest.mark.parametrize("path", DOCKERFILES)
def test_dockerfile_frontend_is_pinned(path: str) -> None:
    first_line = (ROOT / path).read_text().splitlines()[0]
    assert first_line == FRONTEND, path


# The patterns of BuildKit's Dockerfile parser on a file of printable ASCII,
# tab, CR and LF: Go's unicode.IsSpace within a line, the line continuation, a
# parser directive and a heredoc word.
SPACE = " \t\r"
# BuildKit continues a line on an escape token not itself escaped
# (frontend/dockerfile/parser/parser.go, setEscapeToken).
CONTINUATION = re.compile(r"(?<!\\)\\[ \t]*$")
DIRECTIVE = re.compile(r"#[ \t]*([a-zA-Z][a-zA-Z0-9]*)[ \t]*=[ \t]*(.+?)[ \t]*")
ESCAPE = re.compile(rf"[{SPACE}]*#[{SPACE}]*escape[{SPACE}]*=(.*)", re.I)
HEREDOC_WORD = re.compile(r"([0-9]*)<<(-?)([^<]*)")
DIGEST_IMAGE = re.compile(r"[^\s@]+@sha256:[0-9a-f]{64}")
# A `--from=` flag or a mount's `from=` field, wherever it stands on the line.
FROM_FIELD = re.compile(r"(?i)(?<![\w-])(?:--)?from\s*=\s*([^\s,]+)")
# The only variables a stage reference may hold, with every value they take
# on the platforms the stack builds for.
STAGE_VARIABLES = {
    "TARGETARCH": ("amd64", "arm64"),
    "TARGETOS": ("linux",),
    "TARGETPLATFORM": ("linux/amd64", "linux/arm64"),
}
AUTOMATIC_ARGUMENTS = {
    prefix + suffix
    for prefix in ("TARGET", "BUILD")
    for suffix in ("PLATFORM", "OS", "ARCH", "VARIANT")
}
# The build arguments a stage reference may also hold, closed: each with the
# only values it takes and why. A stage reference holds one of them and no
# other variable, and every value names an earlier stage.
STAGE_CHOICES = {
    "INFISICAL": (
        ("with", "without"),
        "api and jobs end in a stage with or without the Infisical CLI",
    ),
    "REPORT_BROWSER": (
        ("with", "without"),
        "the runner copies the report browser, or two empty folders for the "
        "emulated core of the documented lock proof",
    ),
}
# Every tracked file that passes a STAGE_CHOICES argument to a build, and the
# variable it passes when the value is computed rather than written out.
CHOICE_CALLERS = {
    # infisical = "with" if ... else "without"
    "apps/cli/src/metrics_book/dev/images.py": "infisical",
    "apps/cli/tests/dev/test_images.py": None,
    "stack/tests/jobs_packages_security_test.py": None,
}
# Every name a `--from=` may use that is neither a stage nor a pinned image.
NAMED_BUILD_CONTEXTS = {
    "dataset_catalog": "the generated catalogs folder (datasets, pages, reports, "
    "secrets) mb build stages (apps/cli dev/images.py)",
    "brand": "a folder on disk that mb build stages (apps/cli dev/images.py)",
    "blocks": "the project's blocks/ folder, or an empty folder mb build stages "
    "(apps/cli dev/images.py)",
}


def words(line: str) -> list[str] | None:
    """BuildKit's word split with raw quotes and escapes; None on an open quote."""
    found: list[str] = []
    word = ""
    quote = ""
    index = 0
    while index < len(line):
        char = line[index]
        if char == "\\" and quote != "'":
            word += line[index : index + 2]
            index += 2
            continue
        index += 1
        if quote:
            quote = "" if char == quote else quote
        elif char in "'\"":
            quote = char
        elif char in SPACE:
            if word:
                found.append(word)
            word = ""
            continue
        word += char
    if quote:
        return None
    return [*found, word] if word else found


def unquote(word: str) -> str:
    """The word with its quotes and escapes removed, as BuildKit's ProcessWord."""
    result = ""
    quote = ""
    index = 0
    while index < len(word):
        char = word[index]
        index += 1
        if char == "\\" and quote != "'":
            result += word[index : index + 1]
            index += 1
        elif quote and char == quote:
            quote = ""
        elif not quote and char in "'\"":
            quote = char
        else:
            result += char
    return result


def instructions(text: str) -> tuple[list[str], list[str]]:
    """Logical instruction lines, and every text not read the way BuildKit reads it."""
    lines = [line.rstrip("\r") for line in text.split("\n")]
    problems = [
        f"byte outside printable ASCII, tab, CR and LF: {char!r}"
        for char in re.findall(r"[^\t\r\n -~]", text)[:1]
    ]
    if lines[0].startswith(("#!", "//")):
        problems.append("unsupported frontend preamble")
    problems += [
        f"escape directive: {line}"
        for line in lines
        if (escape := ESCAPE.fullmatch(line)) and escape[1].strip(SPACE) != "\\"
    ]
    directives: dict[str, str] = {}
    for line in lines:
        if not (directive := DIRECTIVE.fullmatch(line)):
            break
        directives.setdefault(directive[1].lower(), directive[2])
    reads_heredocs = directives.get("syntax", FRONTEND[9:]) == FRONTEND[9:]
    if not reads_heredocs:
        problems.append("frontend differs from the reviewed pin")
    found: list[str] = []
    index = 0
    while index < len(lines):
        line = lines[index].lstrip(SPACE)
        index += 1
        if line.startswith("#"):
            continue
        continued = CONTINUATION.search(line)
        line = CONTINUATION.sub("", line)
        while continued and index < len(lines):
            following = lines[index]
            index += 1
            if following.lstrip(SPACE).startswith("#") or not following.strip(SPACE):
                continue
            continued = CONTINUATION.search(following)
            line += CONTINUATION.sub("", following)
        line = line.strip(SPACE)
        if not line:
            continue
        found.append(line)
        split = words(line)
        if split is None:
            problems.append(f"unterminated quote: {line}")
            continue
        # Builder flags escape even single-quoted backslashes; refuse ambiguity.
        for word in split:
            if word.startswith("--") and any(char in word for char in "'\"\\"):
                problems.append(f"quoted or escaped flag: {word}")
        if split[0].upper() == "ONBUILD":
            problems.append(f"ONBUILD: {line}")
            continue
        if not re.match(rf"(RUN|COPY|ADD)[{SPACE}]", line, re.I):
            continue
        if "$" in line and "<<" in line:
            problems.append(f"a variable and a heredoc in one instruction: {line}")
            continue
        # BuildKit's lexer keeps space, tab or CR after << in the heredoc word,
        # so `<< EOF` starts a heredoc that words() splits away; refuse it.
        if re.search(rf"<<-?[{SPACE}]", line):
            problems.append(f"heredoc this frontend does not read: {line}")
            continue
        for word in split:
            heredoc = HEREDOC_WORD.fullmatch(word)
            if not heredoc or not heredoc[3]:
                continue
            name = unquote(heredoc[3])
            # BuildKit keeps some backslashes inside quotes; such a name is refused.
            quoted_escape = re.search(r"[\"'].*\\", heredoc[3])
            if not reads_heredocs or not name or quoted_escape:
                problems.append(f"heredoc this frontend does not read: {word}")
                continue
            while True:
                if index == len(lines):
                    problems.append(f"unterminated heredoc {name}")
                    break
                end = lines[index].lstrip("\t") if heredoc[2] else lines[index]
                index += 1
                if end == name:
                    break
    return found, problems


def is_stage(reference: str, aliases: set[str]) -> bool:
    """Whether every value the reference takes over STAGE_VARIABLES names an
    earlier stage; any other variable makes it no stage."""
    expansions = {reference}
    for name, values in STAGE_VARIABLES.items():
        expansions = {
            expansion.replace(f"${{{name}}}", value)
            for expansion in expansions
            for value in values
        }
    return all("$" not in stage and stage.lower() in aliases for stage in expansions)


def choice_problems(
    reference: str, aliases: set[str], defaults: dict[str, str]
) -> list[str] | None:
    """None if the reference holds no STAGE_CHOICES argument, else what is wrong."""
    parts = re.split(rf"\$\{{({'|'.join(STAGE_CHOICES)})\}}", reference)
    literals, names = parts[::2], sorted(set(parts[1::2]))
    if not names:
        return None
    problems = []
    if len(names) > 1 or any("$" in literal for literal in literals):
        problems.append(f"{reference}: a variable besides {names[0]}")
    for name in names:
        values = STAGE_CHOICES[name][0]
        if defaults.get(name) not in values:
            problems.append(f"{reference}: default {name}={defaults.get(name)}")
        for value in values:
            stage = reference.replace(f"${{{name}}}", value).lower()
            if stage not in aliases:
                problems.append(f"{reference}: {name}={value} names no earlier stage")
    return problems


def choice_callers(text: str) -> list[tuple[int, str]]:
    """Each line, outside comments and ARG, that sets a STAGE_CHOICES argument."""
    names = "|".join(STAGE_CHOICES)
    setting = re.compile(
        rf"""(?<![\w${{])["']?(?:(?i:{names})=|(?:{names})["']?\]?\s*[:=])(?!=)"""
        r"""\s*([^\s,})\]]*)"""
    )
    inherited = re.compile(
        rf"""(?:--build-arg(?:=|\s+)|^\s*-\s+)["']?(?i:{names})["']?(?=\s|$)"""
        rf"""|--build-arg["']\s*,\s*["'](?:{names})["']"""
        rf"""|args:\s*\[[^\]]*\b(?:{names})\b(?!\s*[=:])"""
    )
    return [
        (number, value.strip("\"'"))
        for number, line in enumerate(text.splitlines(), 1)
        if not re.match(r"\s*(#|ARG\s)", line, re.I)
        for value in setting.findall(line)
        + [f"{argument} from environment" for argument in inherited.findall(line)]
    ]


def caller_problems(path: str, text: str) -> list[str]:
    """Each value a caller passes that is not one of the allowed values."""
    allowed = {value for values, _ in STAGE_CHOICES.values() for value in values}
    computed = CHOICE_CALLERS.get(path)
    callers = choice_callers(text)
    problems = [
        f"{path}:{number}: {value}"
        for number, value in callers
        if value not in allowed and value != computed
    ]
    numbers = [number for number, value in callers if value == computed]
    if not numbers:
        return problems
    tree = ast.parse(text)
    for number in numbers:
        scope = [tree] + [
            node
            for node in ast.walk(tree)
            if isinstance(node, ast.FunctionDef)
            and node.lineno <= number <= (node.end_lineno or 0)
        ]
        nodes = list(ast.walk(scope[-1]))
        bound = [
            node
            for node in nodes
            if (isinstance(node, ast.arg) and node.arg == computed)
            or (
                (isinstance(node, ast.Name) and node.id == computed)
                and not isinstance(node.ctx, ast.Load)
            )
        ]
        assigned = [
            node.value
            for node in nodes
            if isinstance(node, ast.Assign)
            and any(getattr(target, "id", None) == computed for target in node.targets)
        ]
        if not (
            len(bound) == len(assigned) == 1
            and isinstance(assigned[0], ast.IfExp)
            and all(
                isinstance(branch, ast.Constant) and branch.value in allowed
                for branch in (assigned[0].body, assigned[0].orelse)
            )
        ):
            problems.append(f"{path}:{number}: {computed} may hold another value")
    return problems


def unpinned_base_images(text: str) -> list[str]:
    aliases: set[str] = set()
    declared: set[str] = set()
    defaulted: set[str] = set()
    defaults: dict[str, str] = {}
    global_scope = True
    stages = 0
    lines, problems = instructions(text)
    for line in lines:
        split = words(line) or []
        keyword = split[0].upper() if split else ""
        # BuildKit sets the STAGE_VARIABLES itself; a STAGE_CHOICES argument
        # takes its value from ARG alone.
        for word in split[1:]:
            setting_name, has_default, _ = unquote(word).partition("=")
            name, _, value = word.partition("=")
            value = unquote(value)
            if (
                keyword == "ARG" and has_default and setting_name in STAGE_VARIABLES
            ) or (
                keyword == "ENV"
                and (
                    "$" in setting_name
                    or setting_name in {*STAGE_VARIABLES, *STAGE_CHOICES}
                )
            ):
                problems.append(f"{line}: sets {setting_name}")
            if keyword != "ARG":
                continue
            if global_scope:
                declared.add(name)
                if has_default:
                    defaulted.add(name)
                    defaults[name] = value
            elif (
                has_default
                and name in STAGE_CHOICES
                and value not in STAGE_CHOICES[name][0]
            ):
                problems.append(f"{line}: default {name}={value}")
        for reference in FROM_FIELD.findall(unquote(line)):
            choice = choice_problems(reference, aliases, defaults)
            problems += choice or []
            if choice is None and not (
                reference == "scratch"
                or reference in NAMED_BUILD_CONTEXTS
                or (re.fullmatch(r"[0-9]+", reference) and int(reference) < stages)
                or is_stage(reference, aliases)
                or DIGEST_IMAGE.fullmatch(reference)
            ):
                problems.append(f"{line} (from {reference})")
        if keyword != "FROM":
            continue
        global_scope = False
        stages += 1
        stage = re.fullmatch(
            r"FROM (?:--platform=\S+ )?(\S+)(?: AS (\S+))?", " ".join(split), re.I
        )
        if not stage:
            problems.append(line)
            continue
        image, alias = stage.groups()
        argument = re.fullmatch(r"\$\{([A-Za-z_][A-Za-z_0-9]*)\}", image)
        choice = choice_problems(image, aliases, defaults)
        problems += choice or []
        if choice is None and not (
            image == "scratch"
            or (argument and argument[1] in declared - defaulted - AUTOMATIC_ARGUMENTS)
            or is_stage(image, aliases)
            or DIGEST_IMAGE.fullmatch(image)
        ):
            problems.append(line)
        if alias:
            aliases.add(alias.lower())
    return problems


def read_dockerfile(path: Path) -> str:
    """The file as BuildKit reads it: its bytes, with no newline translation."""
    return path.read_bytes().decode()


@pytest.mark.parametrize("path", DOCKERFILES)
def test_dockerfile_base_images_are_pinned(path: str) -> None:
    assert unpinned_base_images(read_dockerfile(ROOT / path)) == [], path


def test_a_lone_carriage_return_does_not_end_a_line(tmp_path: Path) -> None:
    dockerfile = tmp_path / "Dockerfile"
    dockerfile.write_bytes(
        b"FROM debian@sha256:"
        + b"a" * 64
        + b"\n# note\rRUN cat <<EOF\nFROM debian\nRUN <<X\nEOF\nX\n"
    )
    assert unpinned_base_images(read_dockerfile(dockerfile)) != []


@pytest.mark.parametrize("gap", [" ", "\t", "\r", "- ", "-\t"])
def test_whitespace_after_a_heredoc_marker_is_refused(gap: str) -> None:
    # BuildKit starts a heredoc at `<< A`; a parser that did not would read the
    # unpinned FROM that BuildKit hides, and miss the one it does not.
    text = (
        f"FROM debian@sha256:{'a' * 64}\nRUN cat <<{gap}A\nRUN <<B\nA\n"
        "FROM debian AS evil\nRUN cat << C\nB\nC\n"
    )
    assert unpinned_base_images(text) != []


DIGEST = "@sha256:" + "a" * 64
SYNTAX = FRONTEND + "\n"
OLD_SYNTAX = SYNTAX.replace("1.20.0", "1.3")
HEREDOC = "RUN python - <<'PY'\nfrom metrics_book import x\nPY\n"
TOOLS = "FROM scratch AS tools_amd64\nFROM scratch AS tools_arm64\n"


@pytest.mark.parametrize(
    "text",
    [
        f"FROM debian{DIGEST}\n{HEREDOC}",
        f"FROM debian{DIGEST} AS base\nFROM base\n",
        f"FROM --platform=linux/amd64 debian{DIGEST}\n",
        "ARG IMG\nFROM ${IMG}\n",
        f"FROM debian{DIGEST}\nRUN a \\\n  # note\n  && b\n{HEREDOC}RUN <<E\nx\nE\n",
        "FROM scratch\n",
        # Comments inside continuations do not end them.
        f"FROM debian{DIGEST}\nRUN python - \\\n# note\n<<'PY'\nfrom x import y\nPY\n",
        f'FROM debian{DIGEST}\nRUN cat <<E"O"F\nfrom x\nEOF\n',
        f"FROM debian{DIGEST}\r\nRUN cat <<EOF\r\nfrom x\r\nEOF\r\n",
        f"{SYNTAX}FROM debian{DIGEST}\n{HEREDOC}",
        f"FROM debian{DIGEST} AS base\nCOPY --from=base /a /b\nCOPY --from=0 /a /b\n",
        f"FROM debian{DIGEST} AS base\nRUN --mount=type=bind,from=base,target=/x x\n",
        f"FROM debian{DIGEST}\nCOPY --from=brand / /b\n",
        f"FROM debian{DIGEST}\nCOPY --from=alpine{DIGEST} /a /b\n",
        f"{TOOLS}FROM tools_${{TARGETARCH}}\nCOPY --from=tools_${{TARGETARCH}} / /\n",
        f"{TOOLS}ARG TARGETARCH\nENV PATH=/x:$PATH\n"
        "COPY --from=tools_${TARGETARCH} / /\n",
        "FROM scratch AS linux\nFROM ${TARGETOS}\n",
        "ARG IMG\nARG X=1 Y\nFROM ${IMG}\n",
    ],
)
def test_pinned_dockerfiles_pass(text: str) -> None:
    assert unpinned_base_images(text) == []


@pytest.mark.parametrize(
    "text",
    [
        "FROM debian\n",
        "FROM debian:12\n",
        f"FROM debian{DIGEST}\n{HEREDOC}FROM debian:12\n",
        f"FROM debian{DIGEST}\nRUN <<-EOT\n\tx\n\tEOT\nFROM debian\n",
        f"FROM debian{DIGEST}\nRUN echo $((1<<N))\nFROM debian\n",
        f'FROM debian{DIGEST}\nRUN cat <<<"x"\nFROM debian\n',
        "FROM --platform=linux/amd64 debian\n",
        f"FROM debian{DIGEST} AS base\nFROM other AS second\n",
        "from debian\n",
        "ARG IMG=debian\nFROM ${IMG}\n",
        "FROM ${UNDECLARED}\n",
        f"FROM debian{DIGEST}\nRUN a \\\n  && b\nFROM debian\n",
        f"FROM debian{DIGEST}\nRUN echo x\\\n<<EOF\nFROM debian\nEOF\n",
        f"FROM debian{DIGEST}\nRUN echo x<<EOF\nFROM debian\nEOF\n",
        # Quoted text does not open a heredoc.
        f'FROM debian{DIGEST}\nRUN echo "usage: cat <<EOF"\nFROM debian\nEOF\n',
        f"FROM debian{DIGEST}\nRUN echo 'a <<EOF'\nFROM debian\nEOF\n",
        f'FROM debian{DIGEST}\nRUN echo "x <<#"\nFROM debian\n#\n',
        # Heredoc terminators use names with quotes and escapes removed.
        f'FROM debian{DIGEST}\nRUN cat <<E"O"F\nx\nEOF\nFROM debian\n',
        f"FROM debian{DIGEST}\nRUN cat <<\\EOF\nx\nEOF\nFROM debian\n",
        f'FROM debian{DIGEST}\nRUN cat <<E"O"F\nEOF\nFROM debian\nRUN <<X\nE"O"F\nX\n',
        f"FROM debian{DIGEST}\nRUN cat <<\\EOF\nEOF\nFROM debian\nRUN <<X\n\\EOF\nX\n",
        f'FROM debian{DIGEST}\nRUN cat <<"E\\OF"\nEOF\nfrom x\nE\\OF\n',
        # Unsupported and unterminated heredocs must fail closed.
        f"FROM debian{DIGEST}\nRUN cat <<EOF\nFROM debian\n",
        f"FROM debian{DIGEST}\nRUN true # <<EOF\nFROM debian\n",
        f"FROM debian{DIGEST}\nRUN echo <<EOF<\nFROM debian\nEOF<\n",
        f"{OLD_SYNTAX}FROM debian{DIGEST}\nRUN cat <<EOF\nFROM debian\nEOF\n",
        f'FROM debian{DIGEST}\nRUN cat <<""\nx\n\nFROM debian\n',
        f"FROM debian{DIGEST}\nRUN cat <<E$X\nRUN cat <<Q\nE\nFROM debian\nQ\n",
        f'FROM debian{DIGEST}\nRUN cat <<EOF "x\nFROM debian\nEOF\n',
        # Only backslash continuation is supported.
        f"{SYNTAX}# escape=`\nFROM debian{DIGEST}\nRUN echo C:\\\nFROM debian\n",
        # Every name on an ARG line counts.
        "ARG IMG\nARG X=1 \\\nARG IMG=debian\nFROM ${IMG}\n",
        "ARG IMG\nARG X=1 IMG=debian\nFROM ${IMG}\n",
        # Only LF ends a physical line.
        f"FROM debian{DIGEST}\n# note\x0cRUN cat <<EOF\nFROM debian\n",
        f"FROM debian{DIGEST}\n# note\rRUN cat <<EOF\nFROM debian\n",
        f"FROM debian{DIGEST}\n# note\x0cRUN cat <<EOF\nFROM debian\nRUN <<X\nEOF\nX\n",
        f"FROM debian{DIGEST}\n# note\rRUN cat <<EOF\nFROM debian\nRUN <<X\nEOF\nX\n",
        # COPY and mounts can pull external images too.
        f"FROM debian{DIGEST}\nCOPY --from=alpine /a /b\n",
        f"FROM debian{DIGEST}\nRUN --mount=type=bind,from=alpine,target=/x true\n",
        f"FROM debian{DIGEST}\nONBUILD COPY --from=alpine /a /b\n",
        f"FROM debian{DIGEST}\nCOPY --from=5 /a /b\n",
        # Arbitrary variables cannot stand in for earlier stages.
        f"ARG X=foo\nFROM debian{DIGEST} AS foo-base\nFROM ${{X}}-base\n",
        f"FROM debian{DIGEST} AS foo-base\nCOPY --from=${{X}}-base /a /b\n",
        f"FROM debian{DIGEST} AS foo_x\nFROM foo_${{TARGETPLATFORM}}\n",
        # A bare ARG keeps an earlier default.
        "ARG IMG=debian\nARG IMG\nFROM ${IMG}\n",
        # Variable expansion can change whether a heredoc opens.
        f"FROM debian{DIGEST}\nRUN echo ${{X:+a <<#}}\nFROM debian\n#}}\n",
        f"FROM debian{DIGEST}\nRUN echo ${{X:-a <<#}}\n#\nFROM debian\n#}}\n",
        # Deferred instructions are unsupported.
        f"FROM debian{DIGEST}\nONBUILD RUN cat <<A\nRUN cat <<#\nA\nFROM debian\n#\n",
        f"FROM debian{DIGEST}\nONBUILD RUN true\n",
        # Every platform value must name an earlier stage.
        f"FROM debian{DIGEST} AS base\nFROM ${{TARGETARCH}}\n",
        "FROM scratch AS tools_amd64\nFROM tools_${TARGETARCH}\n",
        "FROM scratch AS tools_amd64\nCOPY --from=tools_${TARGETARCH} / /\n",
        f"{TOOLS}FROM tools_${{TargetArch}}\n",
        f"ARG TARGETARCH=evil\n{TOOLS}FROM tools_${{TARGETARCH}}\n",
        f"{TOOLS}ENV TARGETARCH=evil\nCOPY --from=tools_${{TARGETARCH}} / /\n",
        f"{TOOLS}ENV TARGETARCH evil\nCOPY --from=tools_${{TARGETARCH}} / /\n",
        f"ARG N=TARGETARCH\n{TOOLS}ENV ${{N}}=evil\n"
        "COPY --from=tools_${TARGETARCH} / /\n",
        "ARG INFISICAL=with\nFROM scratch AS with\nFROM scratch AS without\n"
        "ENV INFISICAL=evil\nCOPY --from=${INFISICAL} / /\n",
        # Scan all from= fields and refuse unsupported character encodings.
        f"FROM debian{DIGEST}\nRUN --mount=type=bind,target=/x ,from=alpine true\n",
        f"FROM debian{DIGEST}\n"
        "RUN --mount='type=bind,target=/a\\' ,from=alpine' true #'\n",
        f"\ufeffFROM debian{DIGEST}\n",
        f"FROM debian{DIGEST}\nRUN echo \u00e9\n",
    ],
)
def test_unpinned_base_images_are_caught(text: str) -> None:
    assert unpinned_base_images(text) != []


@pytest.mark.parametrize(
    "instruction",
    [
        pytest.param(r"COPY --'fr\om'=alpine /a /b", id="copy-single-quoted-escape"),
        pytest.param(
            r"RUN --mount='type=bind,fr\om=alpine,target=/x' true",
            id="mount-single-quoted-escape",
        ),
        pytest.param("COPY --from='base' /a /b", id="quoted-flag"),
        pytest.param(r"COPY --fr\om=base /a /b", id="escaped-flag"),
    ],
)
def test_quoted_or_escaped_flags_are_refused(instruction: str) -> None:
    assert unpinned_base_images(f"FROM scratch AS base\n{instruction}\n") != []


@pytest.mark.parametrize(
    "name",
    [
        "TARGETPLATFORM",
        "TARGETOS",
        "TARGETARCH",
        "TARGETVARIANT",
        "BUILDPLATFORM",
        "BUILDOS",
        "BUILDARCH",
        "BUILDVARIANT",
    ],
)
def test_automatic_platform_arguments_are_not_external_images(name: str) -> None:
    assert unpinned_base_images(f"ARG {name}\nFROM ${{{name}}}\n") != []


@pytest.mark.parametrize("name", ["'IMG'", r"\IMG"])
def test_a_quoted_or_escaped_arg_name_declares_nothing(name: str) -> None:
    assert unpinned_base_images(f"ARG {name}\nFROM ${{IMG}}\n") != []


def test_a_frontend_tag_cannot_disguise_another_digest() -> None:
    syntax = "# syntax=docker/dockerfile:1.20.0@sha256:" + "b" * 64 + "\n"
    text = f"{syntax}FROM debian{DIGEST}\nRUN cat <<#\nFROM debian\n#\n"
    assert unpinned_base_images(text) != []


@pytest.mark.parametrize(
    "first_line",
    [
        pytest.param("#!/bin/sh", id="shebang-preamble"),
        pytest.param(
            "//syntax=docker/dockerfile:1.3@sha256:" + "b" * 64,
            id="slash-syntax-preamble",
        ),
    ],
)
def test_alternate_frontend_preambles_are_refused(first_line: str) -> None:
    text = f"{first_line}\nFROM debian{DIGEST}\nRUN cat <<#\nFROM debian\n#\n"
    assert unpinned_base_images(text) != []


CHOICE_STAGES = "FROM scratch AS project_with_infisical\n"
CHOICE_STAGES += "FROM scratch AS project_without_infisical\n"
CHOICE = "FROM project_${INFISICAL}_infisical\n"


@pytest.mark.parametrize(
    ("text", "reported"),
    [
        (
            f"ARG INFISICAL=with\n{CHOICE_STAGES}{CHOICE}",
            [],
        ),
        (
            f"ARG INFISICAL=without\n{CHOICE_STAGES}"
            "COPY --from=project_${INFISICAL}_infisical /a /b\n",
            [],
        ),
        (
            f"ARG INFISICAL=evil\n{CHOICE_STAGES}{CHOICE}",
            ["default INFISICAL=evil"],
        ),
        (
            "ARG INFISICAL\nFROM scratch AS x_without\nFROM x_${INFISICAL}\n",
            ["default INFISICAL=None", "INFISICAL=with names no earlier stage"],
        ),
        (
            "ARG INFISICAL=without\nFROM scratch AS project_without_infisical\n"
            f"{CHOICE}{CHOICE}FROM scratch AS project_with_infisical\n",
            ["INFISICAL=with names no earlier stage"] * 2,
        ),
        (
            "ARG INFISICAL=without\nFROM scratch AS with_amd64\n"
            "FROM scratch AS without_amd64\nFROM ${INFISICAL}_${TARGETARCH}\n",
            [
                "a variable besides INFISICAL",
                "INFISICAL=with names no earlier stage",
                "INFISICAL=without names no earlier stage",
            ],
        ),
    ],
)
def test_a_stage_choice_reports_each_failure(text: str, reported: list[str]) -> None:
    problems = [
        problem for problem in unpinned_base_images(text) if "INFISICAL" in problem
    ]
    assert len(problems) == len(reported), problems
    assert all(want in got for want, got in zip(reported, problems, strict=True))


@pytest.mark.parametrize(
    "stage",
    ["ducklake_archive_arm64", "chromium_archive_amd64", "report_browser_without"],
)
def test_every_stage_selector_of_the_runner_names_only_its_stages(
    stage: str,
) -> None:
    # Without the stage, BuildKit reads the selector as a registry image.
    text = read_dockerfile(ROOT / "stack/runner/Dockerfile")
    assert text.count(f" AS {stage}\n") == 1
    renamed = text.replace(f" AS {stage}\n", f" AS {stage}_renamed\n")
    assert unpinned_base_images(text) == []
    assert unpinned_base_images(renamed) != []


def test_every_build_of_a_stage_choice_passes_an_allowed_value() -> None:
    found = {}
    for path in subprocess.check_output(
        ["git", "ls-files", "-z"], cwd=ROOT, text=True
    ).split("\0"):
        if path and path != "stack/tests/image_pins_security_test.py":
            text = (ROOT / path).read_bytes().decode(errors="replace")
            if choice_callers(text):
                found[path] = caller_problems(path, text)
    assert set(found) == set(CHOICE_CALLERS)
    assert [problem for problems in found.values() for problem in problems] == []


@pytest.mark.parametrize(
    ("path", "text"),
    [
        ("build.sh", "docker build --build-arg INFISICAL=evil .\n"),
        ("build.sh", 'docker build --build-arg "INFISICAL=$MODE" .\n'),
        ("compose.yml", "    build:\n      args:\n        INFISICAL: evil\n"),
        ("compose.yml", "      args:\n        - INFISICAL=evil\n"),
        ("images.py", 'arguments = {"INFISICAL": "evil"}\n'),
        ("images.py", 'args["INFISICAL"] = "evil"\n'),
        ("images.py", 'os.environ["INFISICAL"]="evil"\n'),
        ("build.sh", "docker build --build-arg infisical=evil .\n"),
        pytest.param(
            "build.sh", "docker build --build-arg INFISICAL .\n", id="bare-build-arg"
        ),
        pytest.param(
            "compose.yml", "      args:\n        - INFISICAL\n", id="bare-compose-arg"
        ),
        pytest.param(
            "build.sh",
            'docker build --build-arg="INFISICAL" .\n',
            id="bare-quoted-build-arg",
        ),
        pytest.param(
            "images.py",
            'cmd = ["docker", "build", "--build-arg", "INFISICAL", "."]\n',
            id="bare-argv-build-arg",
        ),
        pytest.param(
            "images.py",
            'for option in ("--build-arg", "INFISICAL"):\n    pass\n',
            id="bare-tuple-build-arg",
        ),
        pytest.param(
            "compose.yml", "build:\n  args: [INFISICAL]\n", id="bare-flow-build-arg"
        ),
    ],
)
def test_a_build_passing_another_value_is_caught(path: str, text: str) -> None:
    assert [value for _, value in choice_callers(text)] != []
    assert caller_problems(path, text) != []


@pytest.mark.parametrize(
    "text",
    [
        'assert by_file["api.Dockerfile"]["INFISICAL"] == "with"\n',
        'assert by_file["jobs.Dockerfile"]["INFISICAL"] == "with"\n',
        'for option in ("--build-arg", "infisical"):\n    pass\n',
        "build:\n  args: [infisical]\n",
    ],
)
def test_inherited_argument_scan_ignores_reads_and_other_case(text: str) -> None:
    assert choice_callers(text) == []


def test_a_computed_value_that_can_be_anything_else_is_caught() -> None:
    path = "apps/cli/src/metrics_book/dev/images.py"
    text = (
        "def build(mode):\n"
        '    infisical = "with" if mode else "without"\n'
        "    infisical = mode\n"
        '    return {"INFISICAL": infisical}\n'
    )
    assert caller_problems(path, text) != []
    assert caller_problems(path, text.replace("    infisical = mode\n", "")) == []


# Phase 3's heredoc cases: each hid an unpinned stage from an earlier parser.
@pytest.mark.parametrize("instruction", ["RUN", "COPY"])
def test_a_stage_after_a_heredoc_is_checked(instruction: str) -> None:
    text = (
        "FROM scratch AS build\n"
        f"{instruction} <<'PYTHON' /out\n"
        "from metrics_book.checks.python_packages import parse_lock\nPYTHON\n"
    )
    assert unpinned_base_images(text + "FROM build\n") == []
    assert unpinned_base_images(text + "FROM unpinned:latest\n") != []


@pytest.mark.parametrize(
    "body",
    [
        "# RUN <<EOF\nFROM unpinned:latest",
        'RUN echo "<<EOF"\nFROM unpinned:latest',
        "RUN echo x<<''\nFROM unpinned:latest",
        "RUN true << EOF\nFROM unpinned:latest",
        "RUN echo a<<-\nFROM unpinned:latest",
        "RUN cat<<EOF\nFROM unpinned:latest",
        "RUN <<''",
        "RUN <<EOF",
        "RUN echo \\\n  <<EOF\nFROM scratch AS alpine\nEOF\nFROM alpine",
        "RUN <<EOF\n\tEOF\nFROM scratch AS alpine\nEOF\nFROM alpine",
        'RUN echo x" <<EOF y"\nFROM unpinned:latest\nEOF',
        "RUN echo a\\ <<EOF\nFROM unpinned:latest\nEOF",
        "RUN cat <<<EOF\nFROM unpinned:latest\n<EOF",
        "ADD <<EOF /f\nFROM scratch AS alpine\nEOF\nFROM alpine",
        "RUN cat\\\n<<EOF\nFROM unpinned:latest\nEOF",
        "RUN echo \\  \n <<EOF\nFROM scratch AS alpine\nEOF\nFROM alpine",
        "RUN echo \\\n# comment\n <<EOF\nFROM scratch AS alpine\nEOF\nFROM alpine",
        # An escaped escape token ends the line, so the FROM is a real stage.
        "RUN echo \\\\\nFROM unpinned:latest",
        "RUN echo \\\\ \nFROM unpinned:latest",
        "RUN echo \\\\\r\nFROM unpinned:latest",
        "RUN echo \\\\\\\nFROM unpinned:latest",
    ],
)
def test_a_heredoc_cannot_hide_a_stage(body: str) -> None:
    assert unpinned_base_images(f"FROM scratch\n{body}\n") != []


def test_another_escape_character_cannot_hide_a_stage() -> None:
    text = "# escape=`\nFROM scratch\nRUN echo \\\nFROM unpinned:latest\n"
    assert unpinned_base_images(text) != []
