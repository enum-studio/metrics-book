import { beforeEach, onTestFailed } from "vitest";
import { keepAnfraLogs } from "./anfra-fixture.js";

beforeEach(() => {
  onTestFailed(({ task }) => {
    for (const path of keepAnfraLogs(task.name))
      console.error(`anfra log tail for ${task.name}: ${path}`);
  });
});
