import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { expect } from "vitest";

export async function waitForFileContents(
  path: string,
  contents: string,
  timeout: number,
): Promise<void> {
  await expect
    .poll(
      async () => (existsSync(path) ? await readFile(path, "utf8") : undefined),
      { timeout },
    )
    .toBe(contents);
}
