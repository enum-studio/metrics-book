import { createHash } from "node:crypto";
import type { Principal } from "../access/principal.js";
import type { ChangeMark } from "../services/change-marks.js";

/**
 * A signed-in person's verified credential, held between requests while
 * nothing it was checked against has changed (docs/decisions/auth.md, "A held
 * credential"). Every write to a table a person's credential is checked
 * against is recorded in the `auth` change domain by the writer's own
 * transaction, so a request makes one read instead of the four to six a
 * credential takes:
 *
 * - The read returns a mark of what is committed now, taken before the
 *   credential is resolved: a change that commits in between is seen by the
 *   resolve, and one that commits after is a change since the mark.
 * - The same read says whether anything changed since the mark a held
 *   credential was resolved under. It is used only if nothing did, before the
 *   credential's own end (the session's or the token's), and for at most
 *   MAX_AGE_MS.
 * - Only a person's credential that resolved to a principal is held; a
 *   refusal is decided afresh every time.
 *
 * The key is a digest of the exact credential the request presented, so no
 * credential is kept, and nothing is held across processes.
 */
const MAX_AGE_MS = 60_000;
const MAX_ENTRIES = 10_000;

/**
 * One read: a mark of the `auth` domain now, and whether `earlier` still
 * holds (services/change-marks.ts checkChanges): never when there is no
 * earlier mark or it cannot be judged, such as after a restore.
 */
export type AuthChanges = (
  earlier: ChangeMark | undefined,
) => Promise<{ mark: ChangeMark; unchanged: boolean }>;

type Held = {
  principal: Principal;
  mark: ChangeMark;
  /** The credential's own end, in epoch milliseconds. */
  until: number;
  /** When it was resolved. */
  at: number;
};

export type CredentialHold = ReturnType<typeof createCredentialHold>;

export function createCredentialHold(
  changes: AuthChanges,
  now: () => number = Date.now,
) {
  const held = new Map<string, Held>();
  return {
    /**
     * The principal held for `key` if it may still be used, and the mark to
     * hold a fresh resolve under. Call it before resolving.
     */
    async check(
      key: string,
    ): Promise<{ principal?: Principal; mark: ChangeMark; at: number }> {
      const entry = held.get(key);
      const { mark, unchanged } = await changes(entry?.mark);
      const at = now();
      if (
        entry !== undefined &&
        unchanged &&
        at < entry.until &&
        at - entry.at < MAX_AGE_MS
      )
        return { principal: structuredClone(entry.principal), mark, at };
      held.delete(key);
      return { mark, at };
    },
    /**
     * Holds a person's principal resolved after `check` gave `mark` at `at`,
     * until the credential's own end.
     */
    keep(
      key: string,
      mark: ChangeMark,
      at: number,
      principal: Principal,
      until: number,
    ) {
      if (principal.kind !== "person" || at >= until) return;
      held.delete(key);
      if (held.size >= MAX_ENTRIES) {
        // The oldest entry goes first: a Map keeps insertion order.
        const oldest = held.keys().next();
        if (oldest.done !== true) held.delete(oldest.value);
      }
      held.set(key, { principal: structuredClone(principal), mark, until, at });
    },
    /** How many credentials are held. */
    get size() {
      return held.size;
    },
  };
}

/** The key a credential is held under: a digest, never the credential. */
export function credentialKey(kind: string, ...parts: string[]): string {
  return createHash("sha256")
    .update([kind, ...parts].join("\0"))
    .digest("base64url");
}
