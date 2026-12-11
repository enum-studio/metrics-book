"""The [[key]] link to another metric, written in a metric's Markdown.

Its own module, so a remote read that rewrites links imports a regex and not
every rule of a semantic root.
"""

import re

METRIC_LINK = re.compile(r"\[\[([^]\n]+)\]\]")
