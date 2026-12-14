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
 * The answer warm-up opens one for each set of reads it runs side by side,
 * and one for each repeated read; such a memo may hold several principals'
 * answers, each keyed by its whole principal, as one request's may. Other
 * work outside a request (jobs, the sync lane) has no scope and asks every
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

/**
 * Answers kept across requests (docs/decisions/access.md, "A few seconds of
 * answers across requests"). A question is the exact input Cerbos was sent,
 * so a kept answer is the one Cerbos gives while its policies are the same.
 * Cerbos loads its policies once, and a recreated Cerbos restarts the api,
 * so only a deployment that replaces Cerbos without restarting the api could
 * outlive a policy change, and then for at most SHARED_MAX_AGE_MS: a failed
 * check also empties the store, and a hit never makes an answer younger.
 */
export const SHARED_MAX_AGE_MS = 10_000;
export const SHARED_MAX_ENTRIES = 4096;
/** A question longer than this many bytes is asked every time rather than kept. */
export const SHARED_MAX_KEY_BYTES = 4096;

export type SharedDecisions = {
  /** The answer to a question asked at `at`, while it is fresh at `now`. */
  get: (
    key: string,
    now: number,
  ) => { at: number; allowed: boolean } | undefined;
  /**
   * Keeps an answer to a question asked at `at` while the store was in
   * `generation`: one asked before the last clear() is not kept.
   */
  keep: (
    key: string,
    allowed: boolean,
    at: number,
    now: number,
    generation: number,
  ) => void;
  /** Empties the store and starts a new generation. */
  clear: () => void;
  /** Counts the clear() calls: read it when asking, give it back to keep(). */
  readonly generation: number;
  readonly size: number;
};

/** A store with an age and a size bound; maxAgeMs 0 keeps nothing. */
export function createSharedDecisions(
  maxAgeMs: number = SHARED_MAX_AGE_MS,
  maxEntries: number = SHARED_MAX_ENTRIES,
): SharedDecisions {
  const kept = new Map<string, { at: number; allowed: boolean }>();
  let generation = 0;
  return {
    get(key, now) {
      const found = kept.get(key);
      if (found === undefined) return undefined;
      if (now - found.at >= maxAgeMs) {
        kept.delete(key);
        return undefined;
      }
      return found;
    },
    keep(key, allowed, at, now, asked) {
      if (maxAgeMs <= 0 || asked !== generation) return;
      if (key.length > SHARED_MAX_KEY_BYTES) return;
      if (Buffer.byteLength(key) > SHARED_MAX_KEY_BYTES) return;
      // Already too old to be asked for: not worth a place.
      if (now - at >= maxAgeMs) return;
      // The oldest answer goes first; a repeat takes its place at the end.
      kept.delete(key);
      kept.set(key, { at, allowed });
      while (kept.size > maxEntries) {
        const oldest = kept.keys().next().value;
        if (oldest === undefined) break;
        kept.delete(oldest);
      }
    },
    clear() {
      kept.clear();
      generation++;
    },
    get generation() {
      return generation;
    },
    get size() {
      return kept.size;
    },
  };
}
