"""Write the `mb help styles` topic from the list mb check reads,
assets/kit/styles_properties.yml. tests/project/test_styles_topic.py fails when
the two differ.

    uv run python apps/cli/scripts/sync_styles_topic.py
"""

from pathlib import Path

from metrics_book import help_topics
from metrics_book.project.styles_topic import topic

if __name__ == "__main__":
    Path(help_topics.__file__).with_name("styles.md").write_text(topic())
