import { createHash } from "node:crypto";
import {
  type MaskedOutput,
  type PlanTags,
  verifyMaskedPlan,
} from "../semantic/masked-plan.js";

/**
 * Masked-plan proofs, kept by the tag catalog they were proved against
 * (threat model: "A masked plan's proof is kept with its tag catalog").
 *
 * verifyMaskedPlan answers from the plan's text and the PlanTags it is given,
 * and from nothing else. Its PlanTags are built from three things:
 * - The tag catalog: the tags each column carries, the marts, models and unfit
 *   tags behind `table`, `byName` and `unfit`.
 * - The reader's decisions: the masked tags with their policies, the unmasked
 *   tags, and the masked semantic tags no column carries (`unattributed`).
 * - The extra placements a header proof adds for a field's masked tags.
 *
 * A proof is kept under the catalog object, so the catalog's whole content is
 * in the key without hashing it. A kept catalog is the same object only while
 * its change mark holds. Any committed write to what tagCatalog reads, policy
 * tags included, makes the next read build a new object, and the old object's
 * proofs go with it. The rest is in the key's hash: the plan's text, each
 * masked tag with its whole policy, the unmasked tags, the unattributed tags
 * and the extra placements. A reader whose decisions differ in any of them
 * proves again. Two readers with the same decisions on the same catalog get
 * the same answer from verifyMaskedPlan, so one may take the other's proof.
 *
 * Only a proof that passed is kept, frozen, so no caller can change what the
 * next one reads. A refusal is proved again every time, as before.
 */
export const PROOFS_PER_CATALOG = 1024;

/** Extra columns a header proof places a masked tag on, by relation. */
export type Placements = ReadonlyMap<
  string,
  ReadonlyMap<string, readonly string[]>
>;

const kept = new WeakMap<object, Map<string, readonly MaskedOutput[]>>();
let proved = 0;

/**
 * JSON text of a key part. Every field of a policy is in it, a field added
 * later included; a bigint (a round step) is written as its digits, marked.
 */
const text = (value: unknown) =>
  JSON.stringify(value, (_name, each: unknown) =>
    typeof each === "bigint" ? { bigint: each.toString() } : each,
  );

/** Entries sorted by their JSON text, so a key never depends on insertion order. */
const canonical = (entries: Iterable<unknown>) =>
  [...entries].map((entry) => text(entry)).sort();

/** Everything a proof reads beyond its catalog, hashed. */
export function proofKey(
  sql: string,
  tags: Pick<PlanTags, "masked" | "unmasked" | "unattributed">,
  placements: Placements,
): string {
  return createHash("sha256")
    .update(
      text([
        sql,
        canonical(tags.masked),
        canonical(tags.unmasked ?? []),
        canonical(tags.unattributed ?? []),
        canonical(
          [...placements].map(([relation, columns]) => [
            relation,
            canonical(
              [...columns].map(([column, carried]) => [
                column,
                [...carried].sort(),
              ]),
            ),
          ]),
        ),
        // Whether the unmasked tags were given at all: without them a column
        // carrying an undecided tag is not refused.
        tags.unmasked === undefined,
      ]),
    )
    .digest("base64");
}

const frozen = (outputs: MaskedOutput[]): readonly MaskedOutput[] =>
  Object.freeze(
    outputs.map(
      (output) =>
        Object.freeze({
          ...output,
          masked: Object.freeze([...output.masked]),
          aggregates: Object.freeze([...output.aggregates]),
          reads: Object.freeze([...output.reads]),
        }) as MaskedOutput,
    ),
  );

/**
 * verifyMaskedPlan's answer for this plan, catalog, decisions and placements,
 * from a passed proof of exactly these when one is kept.
 */
export async function provedPlan(
  catalog: object,
  sql: string,
  tags: PlanTags,
  placements: Placements,
): Promise<readonly MaskedOutput[]> {
  const key = proofKey(sql, tags, placements);
  let proofs = kept.get(catalog);
  const found = proofs?.get(key);
  if (found !== undefined && proofs !== undefined) {
    // Most recently used last: the oldest proof goes first.
    proofs.delete(key);
    proofs.set(key, found);
    return found;
  }
  proved++;
  const outputs = frozen(await verifyMaskedPlan(sql, tags));
  if (proofs === undefined) {
    proofs = new Map();
    kept.set(catalog, proofs);
  }
  proofs.set(key, outputs);
  if (proofs.size > PROOFS_PER_CATALOG) {
    const oldest = proofs.keys().next();
    if (!oldest.done) proofs.delete(oldest.value);
  }
  return outputs;
}

/** How many proofs verifyMaskedPlan has run, for tests. */
export function planProofsRun(): number {
  return proved;
}
