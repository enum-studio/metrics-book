import { beforeEach, onTestFailed } from "vitest";
import { createLogger } from "../src/log.js";

const lines: string[] = [];

export const logger = createLogger("error", (line) => lines.push(line));

beforeEach(() => {
  lines.length = 0;
  onTestFailed(({ task }) => {
    if (lines.length > 0) {
      console.error(`API error logs for ${task.name}:\n${lines.join("\n")}`);
    }
  });
});
