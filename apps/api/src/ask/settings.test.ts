import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readAskSettings } from "./settings.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function project(stack: string) {
  const root = mkdtempSync(join(tmpdir(), "ask-settings-"));
  roots.push(root);
  writeFileSync(join(root, "stack.yml"), stack);
  return root;
}

const ON =
  "ask_in_search:\n  provider: anthropic\n  model: claude-sonnet-5-6\n";

it("is off without the block, and reads it with one", () => {
  expect(readAskSettings(project("name: acme\n"), false)).toBeNull();
  expect(readAskSettings(project("name: acme\n"), true)).toBeNull();
  expect(readAskSettings(project(ON), false)).toEqual({
    provider: "anthropic",
    model: "claude-sonnet-5-6",
  });
});

it("is refused where the project is open without a sign-in", () => {
  expect(() => readAskSettings(project(ON), true)).toThrow(
    "Anonymous access cannot turn Ask AI in search on",
  );
});

it.each([
  ["other", "claude-sonnet-5-6"],
  ["anthropic", "gpt-6-luna"],
  ["openai", "some-new-model"],
  ["gemini", "claude-sonnet-5-6"],
])("refuses the model %s %s, which is not on the list", (provider, model) => {
  expect(() =>
    readAskSettings(
      project(`ask_in_search:\n  provider: ${provider}\n  model: ${model}\n`),
      false,
    ),
  ).toThrow();
});
