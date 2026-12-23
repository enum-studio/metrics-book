import { expect, it } from "vitest";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";

// A test that starts a Cerbos of its own asks it for a decision at once, and
// the api waits 2 seconds for one. On a busy host a Cerbos that is healthy
// can still take longer for its first, and the test reads the silence as a
// denial (#908). So the start returns only once Cerbos has decided a check.
it("returns a policy Cerbos only once it has decided a first check", async () => {
  const cerbos = startCerbosPolicy({}, {}, { decisionLog: true });
  try {
    // Cerbos writes each decision to its log as it answers it; the poll only
    // gives the write a moment, it asks Cerbos nothing.
    await expect
      .poll(() => cerbos.logs(), { timeout: 5_000 })
      .toContain('"started"');
  } finally {
    cerbos.close();
  }
});
