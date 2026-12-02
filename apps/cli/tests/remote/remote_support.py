"""A deployment stub for tests of commands that call /api/v1."""


class ApiStub:
    """A signed-in deployment that answers by method and path, and records calls."""

    origin = "https://metrics.example.com"

    def __init__(self) -> None:
        self.routes: dict[tuple[str, str], tuple[int, object]] = {}
        self.calls: list[tuple[str, str, object]] = []

    def answer(self, method: str, path: str, data: object, status: int = 200) -> None:
        self.routes[(method, path)] = (status, data)
