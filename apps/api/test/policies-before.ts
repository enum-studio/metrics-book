import { afterAll, beforeAll } from "vitest";
import { startCerbosPolicy } from "./cerbos-policy.js";
import type { PolicyCerbos } from "./policy-cerbos.js";

type Rules = Parameters<typeof startCerbosPolicy>[0];

/** What a setup step may take when it starts containers or a whole stack. */
export const START_LIMIT_MS = 180_000;

/**
 * Starts one policy Cerbos per name before the first test of the enclosing
 * `describe`, and stops them after its last. Each start is a step with a limit
 * of its own: inside a test, a slow container start on a busy server uses up
 * the time of the test. A function gives rules that need what an earlier
 * `beforeAll` made.
 */
export function policiesBefore<Name extends string>(
  rules: Record<Name, Rules | (() => Promise<Rules>)>,
): { url(name: Name): URL } {
  const running = new Map<Name, PolicyCerbos>();
  for (const name of Object.keys(rules) as Name[])
    beforeAll(async () => {
      const given = rules[name];
      running.set(
        name,
        startCerbosPolicy(typeof given === "function" ? await given() : given),
      );
    }, START_LIMIT_MS);
  afterAll(() => {
    for (const policy of running.values()) policy.close();
  });
  return {
    url(name) {
      const policy = running.get(name);
      if (policy === undefined)
        throw new Error(`The policy "${name}" is not running`);
      return policy.url;
    },
  };
}
