"""Keep the headless runtime without Debian's unused GPU driver closure."""

import re
import shutil
import subprocess
from pathlib import Path


def main() -> None:
    destination = Path("/out")
    shell = next(
        path
        for path in Path("/opt/chromium").glob("chromium_headless_shell-*/*")
        if path.is_dir()
    )
    binaries = [shell / "chrome-headless-shell", *shell.glob("*.so")]
    # Include fontconfig's runtime and configuration for the system fallback.
    binaries.extend(Path("/usr/lib").glob("*-linux-gnu/libfontconfig.so.1"))
    links = {
        binary: subprocess.check_output(["ldd", str(binary)], text=True)
        for binary in binaries
    }
    unresolved = [
        f"{binary}: {line.strip()}"
        for binary, output in links.items()
        for line in output.splitlines()
        if "not found" in line
    ]
    if unresolved:
        raise ValueError(
            "Chromium runtime has unresolved libraries:\n" + "\n".join(unresolved)
        )
    for binary, output in links.items():
        libraries = set(re.findall(r"(?<!\S)/[^\s]+", output))
        if binary.is_relative_to("/usr/lib"):
            libraries.add(str(binary))
        for name in libraries:
            source = Path(name)
            relative = source.relative_to("/")
            if relative.parts[0] in {"lib", "lib64"}:
                relative = Path("usr") / relative
            target = destination / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
    for source in (
        Path("/etc/fonts"),
        Path("/usr/share/fontconfig"),
        Path("/usr/share/fonts/truetype/wqy"),
    ):
        shutil.copytree(source, destination / source.relative_to("/"))
    # Chromium's default Arial/Helvetica requests use these Sans faces.
    for source in Path("/usr/share/fonts/truetype/liberation").glob(
        "LiberationSans-*.ttf"
    ):
        target = destination / source.relative_to("/")
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    # These are browser UI translations. ICU still supplies every Intl locale.
    for locale in (shell / "locales").iterdir():
        if locale.name != "en-US.pak":
            locale.unlink()


if __name__ == "__main__":
    main()
