import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Cerbos answers one HTTP request's repeated questions once
 * (docs/decisions/access.md, "One answer per question in a request").
 *
 * A question is the exact input a check sends for one action: the principal
 * as Cerbos sees it (id, roles, attributes, kind), the resource's kind, id and
 * attributes, and the action. Cerbos loads its policies once at start
 * (`watchForChanges: false`), so the same question inside one request has
 * the same answer; asking again only adds a round trip. A changed role,
 * attribute or resource attribute is a different question and asks Cerbos.
 *
 * The memo lives only as long as the request that opened it, and an answer
 * older than MAX_AGE_MS is asked again, so a long stream does not keep one.
 * Work outside a request (jobs, the sync lane) has no scope and asks every
 * time. A failed check leaves nothing behind: the next question asks again.
 */
export const MAX_AGE_MS = 5000;

export type DecisionMemo = Map<
  string,
  { at: number; allowed: Promise<boolean> }
>;

const scope = new AsyncLocalStorage<DecisionMemo>();

/** Runs work with a decision memo of its own; nothing outlives it. */
export function withDecisionScope<T>(work: () => T): T {
  return scope.run(new Map(), work);
}

/** The memo of the request running now, if a request opened one. */
export function decisionMemo(): DecisionMemo | undefined {
  return scope.getStore();
}
