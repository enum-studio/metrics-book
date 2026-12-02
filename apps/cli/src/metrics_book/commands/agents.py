from enum import StrEnum
from typing import Annotated

import typer

from metrics_book.agent_evals.harness import EvalError, evaluate
from metrics_book.checks.report import enter_repository_root
from metrics_book.commands import JsonOption
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing

app = typer.Typer(no_args_is_help=True)


class Agent(StrEnum):
    CLAUDE = "claude"
    CODEX = "codex"


class Skills(StrEnum):
    ON = "on"
    OFF = "off"
    BOTH = "both"


@app.callback()
def main() -> None:
    """Measure agents on business tasks with and without skills."""


@app.command("eval")
@refusing(
    "agents eval",
    (
        codes.USAGE_CONFLICT,
        codes.CHECK_RUN,
        codes.EVAL_TOKEN_CAP,
        codes.SECRETS_NOT_SET,
        *codes.SHARED,
    ),
)
def evaluate_command(
    task: Annotated[str, typer.Option(help="Folder name in stack/agent_evals/tasks/.")],
    runs: Annotated[int, typer.Option(min=1, help="Repetitions per arm.")] = 3,
    agent: Annotated[Agent, typer.Option(help="Headless coding agent.")] = Agent.CLAUDE,
    skills: Annotated[
        Skills, typer.Option(help="Place skills on, off, or compare both.")
    ] = Skills.BOTH,
    yes_spend: Annotated[
        bool, typer.Option("--yes-spend", help="Consent to the estimated model calls.")
    ] = False,
    json_output: JsonOption = False,
) -> None:
    """Grade fresh worktrees and save pass rate, tokens, cost, turns and duration.

    Docker isolates the agent with a dummy key and an internal network.
    Only its provider proxy receives a dedicated developer API key.
    Docker chooses subnets by default. If its address pool is exhausted, set
    MB_EVAL_SUBNET_POOL to an unused private IPv4 CIDR for /28 allocations.
    Missing agent cost is reported as null, never estimated.
    Results are saved under .metrics_book/state/agent_evals/ in this checkout.
    Evals spend model calls. Without --yes-spend this command refuses before setup.
    MB_EVAL_TOKEN_CAP is required: the tokens one agent run may spend, 1 to
    1000000000. Without it the command refuses with check.eval_token_cap. A run can
    end above the cap by less than one request: 1128000 tokens on Claude, 1178000
    on Codex. A run stopped by the cap fails with token_cap_reached.

    Example: MB_EVAL_TOKEN_CAP=5000000 mb agents eval --task discount_share --json
    """
    estimated = runs * (2 if skills == Skills.BOTH else 1)
    if not yes_spend:
        raise refuse(
            codes.USAGE_CONFLICT,
            f"evals require consent for {estimated} agent runs",
            field="--yes-spend",
            value=str(estimated),
            suggestion="add --yes-spend after approving the model spend",
        )
    root = enter_repository_root()
    try:
        report, path = evaluate(root, task, runs, agent, skills)
    except EvalError as error:
        raise refuse(
            codes.CHECK_RUN,
            str(error),
            field="task",
            value=task,
            suggestion="check task setup and Docker",
        ) from error
    emit(
        "agents eval",
        Result(changed=(str(path.relative_to(root)),), details=report),
        json_output=json_output,
        text=f"Saved {estimated} agent runs to {path}: {report['arms']}",
    )
