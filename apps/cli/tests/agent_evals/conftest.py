from collections.abc import Callable

import pytest
from agent_evals.grader_support import direct_capture_grade as capture_solution
from agent_evals.grader_support import direct_grade as grade_solution
from agent_evals.grader_support import grading_data as grading_data
from agent_evals.grader_support import image_properties as image_properties
from agent_evals.test_tasks import solved_tasks as solved_tasks


@pytest.fixture(autouse=True)
def subnet_pool(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MB_EVAL_SUBNET_POOL", "10.0.0.0/8")
    monkeypatch.setenv("MB_EVAL_TOKEN_CAP", "1000000")


@pytest.fixture
def direct_grade(docker_engine: None) -> Callable[..., dict[str, object]]:
    return grade_solution


@pytest.fixture
def direct_capture_grade(docker_engine: None) -> Callable[..., dict[str, object]]:
    return capture_solution
