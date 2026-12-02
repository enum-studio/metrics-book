# Recorded embedding answers

These are not real provider answers. Each has the shape of the provider's
documented example, with two synthetic 1,536-value vectors (seeded random
numbers scaled to length 1, as the providers return them), so no account, key
or live call stands behind them.

- `openai_response.json`: the `POST /v1/embeddings` answer in OpenAI's API
  reference (`object`, `data[].index`, `data[].embedding`, `model`, `usage`).
- `gemini_response.json`: the `batchEmbedContents` answer in Google's
  Embeddings guide (`embeddings[].values`); it carries no token count.

## Replacing them with real answers

Before release, a person at a terminal records one answer per provider and
replaces these files. No test changes, since the tests read only the shape.

- Save only the response body. Never the request, its headers or the command
  line, which hold the key. Use the key from your own shell; `mb secrets run`
  refuses core names, so it cannot supply it.
- gitleaks scans this folder, in `mb check --all` and in the history scan, and
  fails on a key-shaped value. `.gitleaks.toml` skips no `fixtures/` folder,
  and `embed_security_test.py` fails if one is skipped again. Run
  `mb check --all` before committing a recorded file.
