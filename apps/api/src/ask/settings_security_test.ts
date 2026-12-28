import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readAskKey, readAskSettings } from "./settings.js";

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

it("takes a name for the assistant, and refuses one that is no short text", () => {
  expect(readAskSettings(project(`${ON}  name: Mira\n`), false)).toEqual({
    provider: "anthropic",
    model: "claude-sonnet-5-6",
    name: "Mira",
  });
  for (const name of ['""', "42", "a".repeat(25)])
    expect(() =>
      readAskSettings(project(`${ON}  name: ${name}\n`), false),
    ).toThrow();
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

it.each([
  ["anthropic", "ANTHROPIC_API_KEY"],
  ["openai", "OPENAI_API_KEY"],
  ["gemini", "GEMINI_API_KEY"],
] as const)("takes the %s key from %s and no other", (provider, name) => {
  const settings = { provider, model: "any" };
  const keys = {
    ANTHROPIC_API_KEY: "anthropic-key",
    OPENAI_API_KEY: "openai-key",
    GEMINI_API_KEY: "gemini-key",
  };
  expect(readAskKey(settings, keys)).toBe(keys[name]);
  expect(readAskKey(settings, { ...keys, [name]: undefined })).toBeNull();
  expect(readAskKey(settings, { ...keys, [name]: "" })).toBeNull();
});

it("refuses a key that is no header value, without saying it", () => {
  const settings = { provider: "anthropic", model: "any" } as const;
  const environment = { ANTHROPIC_API_KEY: "secret-value\nsecond-line" };
  expect(() => readAskKey(settings, environment)).toThrow(
    "ANTHROPIC_API_KEY must be one header value of visible ASCII",
  );
  expect(() => readAskKey(settings, environment)).not.toThrow(/secret-value/);
});
