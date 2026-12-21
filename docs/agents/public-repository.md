# How the public-repository rules are enforced

Moved from the root `AGENTS.md`, section "This repository is public". Read it when a check about private terms or machine-local paths fails.

`apps/cli/tests/agent_first/test_public_repository.py` runs in the fast
suite. It refuses machine-local paths in tracked files. It also refuses
every term in a maintainer's private list, one term a line, read from
`MB_PRIVATE_TERMS_FILE` or `~/.config/metrics-book/private-terms.txt`.
Never commit that list, and never copy its terms into a file, a commit or a
pull request. gitleaks runs in `mb check --all`.
