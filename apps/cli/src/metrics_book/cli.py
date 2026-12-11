"""The mb command: each module in metrics_book.commands, registered under its name."""

import importlib
import itertools
import pkgutil
import sys
from collections.abc import Sequence
from types import ModuleType
from typing import Annotated, Any

import typer
from typer._click.exceptions import ClickException, UsageError  # typer bundles click
from typer.core import TyperGroup

from metrics_book import __version__, commands, help_topics
from metrics_book.commands import print_json
from metrics_book.output import codes
from metrics_book.output.help_document import describe
from metrics_book.output.refusal import Refusal
from metrics_book.output.result import EXIT_CODES, Result

ROOT_FLAGS = ("--help", "--version")


class CommandModuleError(Exception):
    pass


class RootOptionError(UsageError):
    """An option between `mb` and its command. An ask rule such as `Bash(mb secrets
    run*)` matches the text after `mb`, so a token there gets past it."""

    suggestion = "put the option after the command: mb <command> --json"

    def __init__(self, option: str) -> None:
        super().__init__(f"{option} comes before the command; {self.suggestion}.")
        self.option = option


class AgentGroup(TyperGroup):
    """`mb --help --json` prints every command, flag and refusal code as JSON, and
    with --json a usage error is a refusal document too."""

    def main(self, args: Sequence[str] | None = None, *rest: Any, **named: Any) -> Any:
        given = sys.argv[1:] if args is None else list(args)
        if "--json" not in given or not named.get("standalone_mode", True):
            return super().main(args, *rest, **named)
        try:
            exit_code = super().main(args, *rest, **{**named, "standalone_mode": False})
        except ClickException as error:
            if not isinstance(error, UsageError):
                error.show()
                sys.exit(error.exit_code)
            if isinstance(error, RootOptionError):
                refusal = Refusal(
                    codes.ROOT_OPTION,
                    error.option,
                    None,
                    "no option goes between mb and its command",
                    error.suggestion,
                )
                document = Result(refusals=(refusal,)).document("mb")
                print_json({**document, "error": str(error)})
                sys.exit(2)
            param = getattr(error, "param", None)
            names = getattr(param, "opts", None) or [
                getattr(param, "name", None) or getattr(error, "option_name", "")
            ]
            field = names[0]
            path = error.ctx.command_path if error.ctx else "mb"
            refusal = Refusal(
                codes.USAGE, field, None, error.format_message(), f"{path} --help"
            )
            command = " ".join(path.split()[1:]) or "mb"
            document = Result(refusals=(refusal,)).document(command)
            print_json({**document, "error": error.format_message()})
            sys.exit(2)
        except typer.Abort:
            typer.echo("Aborted!", err=True)
            sys.exit(1)
        sys.exit(exit_code or 0)

    def parse_args(self, ctx: Any, args: list[str]) -> list[str]:
        before_command = list(
            itertools.takewhile(lambda each: each.startswith("-"), args)
        )
        if "--help" in before_command and "--json" in before_command:
            print_json(describe(self))
            ctx.exit()
        # Answered here so that nothing after it, a command included, ever runs.
        if "--version" in before_command:
            if "--json" in before_command:
                data = {"version": __version__}
                print_json(Result(details={"data": data}).document("version"))
            else:
                typer.echo(f"mb {__version__}")
            ctx.exit()
        # Only --help (and --version) may precede a command; --help --json is the
        # document above. Any other leading option has a command after it here.
        stray = [each for each in before_command if each not in ROOT_FLAGS]
        if stray and len(args) > len(before_command):
            raise RootOptionError(stray[0])
        return super().parse_args(ctx, args)


def command_name(module_name: str) -> str:
    return module_name.replace("_", "-")


def command_names(package: ModuleType = commands) -> frozenset[str]:
    """Every command's name, read from the package without importing a module."""
    return frozenset(
        command_name(found.name) for found in pkgutil.iter_modules(package.__path__)
    )


def build_app(package: ModuleType = commands, only: str | None = None) -> typer.Typer:
    """Registers each module of package: `app` makes a group, `command` one command.

    With `only`, it registers that command alone, for the console script's
    start-up (`main`). A module that defines neither, or both, stops start-up,
    so a mistake in one command cannot go unnoticed until someone runs it; the
    full app, which every test and `mb --help` builds, checks every module.
    """
    app = typer.Typer(
        cls=AgentGroup,
        no_args_is_help=True,
        add_completion=False,
        pretty_exceptions_show_locals=False,
        epilog=f"{EXIT_CODES} Every command takes --json. `mb --help --json` lists "
        "every command, flag and refusal code.\n\nHelp topics, read with "
        "`mb help <topic>`:\n\b\n"
        + "\n".join(
            f"  {each.name}  {each.title}" for each in help_topics.all_topics()
        ),
    )

    # Without a callback Typer makes the only command the whole of `mb`.
    @app.callback()
    def main(
        json_output: Annotated[
            bool,
            typer.Option(
                "--json",
                help="Only with --help: list every command. With --version: JSON.",
            ),
        ] = False,
        version: Annotated[
            bool, typer.Option("--version", help="Print the installed version.")
        ] = False,
    ) -> None:
        """Metrics Book: projects, checks, secrets, templates and the local stack.

        Do not submit again after an uncertain outcome, even if its id returns 404.
        """

    for discovered in sorted(
        pkgutil.iter_modules(package.__path__), key=lambda found: found.name
    ):
        if only is not None and command_name(discovered.name) != only:
            continue
        qualified_name = f"{package.__name__}.{discovered.name}"
        module = importlib.import_module(qualified_name)
        group = getattr(module, "app", None)
        single = getattr(module, "command", None)
        if group is not None and single is not None:
            raise CommandModuleError(
                f"{qualified_name} defines both `app` and `command`; "
                "a module is one or the other"
            )
        if group is not None:
            app.add_typer(group, name=command_name(discovered.name))
        elif single is not None:
            app.command(name=command_name(discovered.name))(single)
        else:
            raise CommandModuleError(
                f"{qualified_name} defines neither `app` (a command group) "
                "nor `command` (a single command)"
            )
    return app


def console_app(arguments: Sequence[str]) -> typer.Typer:
    """The app the console script runs for these arguments. A command named
    first loads only its own module, which spares each call the import of every
    other command; anything else, such as --help or a mistyped name, gets the
    full app and its answer."""
    first = arguments[0] if arguments else ""
    leading = list(itertools.takewhile(lambda each: each.startswith("-"), arguments))
    # --version is answered before any command runs (AgentGroup.parse_args),
    # so it loads none; --help still gets the full app.
    if "--version" in leading and "--help" not in leading:
        return build_app(only="")
    return build_app(only=first) if first in command_names() else build_app()


def main() -> None:
    """The mb console script."""
    console_app(sys.argv[1:])()


def __getattr__(name: str) -> typer.Typer:
    # `app` is built on first use, so importing this module for `main` costs
    # nothing beyond the one command it runs.
    if name != "app":
        raise AttributeError(name)
    built = build_app()
    globals()["app"] = built
    return built
