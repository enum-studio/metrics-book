from metrics_book.commands.access import ACCESS_CODES, answer
from metrics_book.commands.owners import metric_people_request
from metrics_book.output.result import refusing
from metrics_book.remote.options import JsonOption, UrlOption


@refusing("follow", ACCESS_CODES)
def command(
    metric: str, url: UrlOption = None, json_output: JsonOption = False
) -> None:
    """Follow a visible metric with your own sign-in.

    Example: mb follow ecommerce_sales.total_net_sales_excl_vat --json
    """
    answer(
        "follow",
        metric_people_request("follow_metric", url=url, parameters={"metric": metric}),
        json_output,
    )
