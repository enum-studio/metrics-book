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
 *
 * Every limit counts proofs by an estimate of their size and drops the one
 * used longest ago first. These are constants, like the plan syntax cache's
 * and the placement cache's: what a proof holds is bounded by the plan's text,
 * which the plan syntax cache already bounds.
 */
export const PROOFS_PER_CATALOG = 1024;
/** A proof counted above this is proved, used and not kept. */
export const PLAN_PROOF_MAX_BYTES = 256 * 1024;
/**
 * What every kept proof together may hold, whichever catalog it is kept
 * under; the proofs used longest ago go first past it. A catalog no longer
 * read keeps none of this once its proofs are dropped.
 */
export const PLAN_PROOFS_BUDGET_BYTES = 16 * 1024 * 1024;
/** What a kept proof counts beyond its strings: its key, entry and slots. */
const PROOF_BYTES = 512;
/** What each output and each string of one counts beyond its characters. */
const SLOT_BYTES = 64;

/** Extra columns a header proof places a masked tag on, by relation. */
export type Placements = ReadonlyMap<
  string,
  ReadonlyMap<string, readonly string[]>
>;

type Kept = {
  outputs: readonly MaskedOutput[];
  bytes: number;
  /** The catalog's proofs it is kept in, to drop it from them. */
  proofs: Map<string, Kept>;
  key: string;
};
const kept = new WeakMap<object, Map<string, Kept>>();
/** Every kept proof, used longest ago first. */
const order = new Set<Kept>();
let keptBytes = 0;
let proved = 0;

const drop = (proof: Kept) => {
  if (!order.delete(proof)) return;
  keptBytes -= proof.bytes;
  if (proof.proofs.get(proof.key) === proof) proof.proofs.delete(proof.key);
};

/** What a proof is counted as: two bytes a character and a slot a string. */
const weigh = (outputs: readonly MaskedOutput[]) => {
  let bytes = PROOF_BYTES;
  for (const output of outputs) {
    bytes += SLOT_BYTES + 2 * output.name.length;
    for (const each of [output.masked, output.aggregates, output.reads])
      for (const value of each) bytes += SLOT_BYTES + 2 * value.length;
  }
  return bytes;
};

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
  const found = kept.get(catalog)?.get(key);
  if (found !== undefined) {
    // Most recently used last, in both orders: the proof used longest ago
    // goes first, whichever limit drops it.
    order.delete(found);
    order.add(found);
    found.proofs.delete(key);
    found.proofs.set(key, found);
    return found.outputs;
  }
  proved++;
  const proof = await verifyMaskedPlan(sql, tags);
  const bytes = weigh(proof);
  if (bytes > PLAN_PROOF_MAX_BYTES) return proof;
  const outputs = frozen(proof);
  // Read after the proof: another first proof of this catalog may have made
  // its map while this one ran.
  let proofs = kept.get(catalog);
  if (proofs === undefined) {
    proofs = new Map();
    kept.set(catalog, proofs);
  }
  const earlier = proofs.get(key);
  if (earlier !== undefined) drop(earlier);
  const entry: Kept = { outputs, bytes, proofs, key };
  proofs.set(key, entry);
  order.add(entry);
  keptBytes += bytes;
  if (proofs.size > PROOFS_PER_CATALOG)
    for (const each of proofs.values()) {
      drop(each);
      break;
    }
  for (const oldest of order) {
    if (keptBytes <= PLAN_PROOFS_BUDGET_BYTES) break;
    drop(oldest);
  }
  return outputs;
}

/** How many proofs verifyMaskedPlan has run, for tests. */
export function planProofsRun(): number {
  return proved;
}

/** What every catalog's kept proofs hold now, for tests. */
export function planProofsKept(): { proofs: number; bytes: number } {
  return { proofs: order.size, bytes: keptBytes };
}
