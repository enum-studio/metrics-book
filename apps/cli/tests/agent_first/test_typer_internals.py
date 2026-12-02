"""mb reads typer's usage errors from the Click it bundles. typer is pinned exactly;
if an upgrade moves these names, this test fails first and says where to look."""

from typer._click.exceptions import ClickException, UsageError


def test_the_bundled_click_exceptions_are_where_mb_imports_them_from() -> None:
    assert issubclass(UsageError, ClickException)
    assert UsageError.exit_code == 2
