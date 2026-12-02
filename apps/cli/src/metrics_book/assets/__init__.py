"""Files mb ships: copies of the core's own, and what mb init writes into a project.

`compose.yml`, `stack/`, `standards/`, `semgrep/`, `config/` and `agent_configs/`
are copies of the core's `stack/compose.yml`, the files it binds
(`stack/postgres/init/*` and `stack/cerbos/config.yaml`), `docs/standards/*.md`,
`.semgrep/rules/*.yml`, the lint configs and the core's agent tool configs and
devcontainer, since an installed mb has no checkout of the core to read them
from. `apps/cli/scripts/sync_assets.py` refreshes them, and a test fails while
one differs from its source. `project/` holds files mb init copies into a new
project as they are.
"""

from pathlib import Path

ASSETS = Path(__file__).parent
