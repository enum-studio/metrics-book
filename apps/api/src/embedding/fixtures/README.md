# Recorded query answers

These are not real provider answers. Each has the shape of the provider's
documented example for one input, with a synthetic 1,536-value vector (the
first of the runner's fixtures in `stack/runner/tests/catalog/fixtures/embeddings`),
so no account, key or live call stands behind them.

- `openai-query-answer.json`: the `POST /v1/embeddings` answer with
  `encoding_format: "base64"`: `data[0].embedding` is the vector as
  little-endian float32, base64 encoded, and `usage.prompt_tokens` counts the input.
- `gemini-query-answer.json`: the `:embedContent` answer (`embedding.values`);
  it carries no token count.

Before release a person records one real answer per provider and replaces
these files; no test changes, since the tests read only the shape. Save only
the response body, never the request or its headers, which hold the key.
