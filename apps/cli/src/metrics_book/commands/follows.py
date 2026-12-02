from metrics_book.commands.access import ACCESS_CODES, answer
from metrics_book.commands.owners import metric_people_request
from metrics_book.output.result import refusing
from metrics_book.remote.options import JsonOption, UrlOption


@refusing("follows", ACCESS_CODES)
def command(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """List the metrics you follow that you may still query.

    Example: mb follows --json
    """
    answer(
        "follows", metric_people_request("list_metric_follows", url=url), json_output
    )
