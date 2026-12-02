import { afterAll } from "vitest";
import { builtinEnvironments } from "vitest/runtime";

const environment = await builtinEnvironments.jsdom.setup(globalThis, {});
afterAll(() => environment.teardown(globalThis));
