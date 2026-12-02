from metrics_book.commands.access import ACCESS_CODES, answer
from metrics_book.commands.owners import metric_people_request
from metrics_book.output.result import refusing
from metrics_book.remote.options import JsonOption, UrlOption


@refusing("unfollow", ACCESS_CODES)
def command(
    metric: str, url: UrlOption = None, json_output: JsonOption = False
) -> None:
    """Stop following a visible metric with your own sign-in.

    Example: mb unfollow ecommerce_sales.total_net_sales_excl_vat --json
    """
    answer(
        "unfollow",
        metric_people_request(
            "unfollow_metric", url=url, parameters={"metric": metric}
        ),
        json_output,
    )
