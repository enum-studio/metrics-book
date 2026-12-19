from importlib import import_module
from pkgutil import iter_modules

import typer

from metrics_book import ops

app = typer.Typer(help="Read operational evidence from the deployment.")

for module in iter_modules(ops.__path__):
    if module.name in {"reads", "jobs", "audit", "chain"}:
        import_module(f"{ops.__name__}.{module.name}").register(app)
