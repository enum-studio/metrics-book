import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Logger } from "../log.js";

/**
 * What the project's access policies read beyond the question, as `mb build`
 * recorded it in the image (apps/cli/src/metrics_book/project/policy_reads.py):
 * root's and mode 0644, written from the same policy files Cerbos's image is
 * built from. The api keeps a Cerbos answer for a few seconds and gives it to
 * a later request that asks the same question (docs/decisions/access.md), which
 * is Cerbos's own decision only while every condition reads nothing but the
 * question. A policy that reads the clock, the request, runtime values or
 * auxiliary data, a file that is missing or does not parse, or a file that
 * names a read: the store stays off and the api says why, once. Cerbos still
 * decides every question.
 */
export const POLICY_READS_FILE = "catalog/policy_reads.json";

const document = z
  .object({
    version: z.literal(1),
    reads: z.array(
      z.object({ file: z.string().min(1), reason: z.string() }).strict(),
    ),
  })
  .strict();

function readsOf(projectRoot: string) {
  return document.parse(
    JSON.parse(readFileSync(join(projectRoot, POLICY_READS_FILE), "utf8")),
  ).reads;
}

const ACTION_FILE = /^access\/policies\/actions\/([^/]+)\.(?:ya?ml|json)$/iu;

// The functions Cerbos answers from its own clock. A comment may sit before the
// bracket, so one that follows the name counts too.
const CLOCK = /\b(?:now|timeSince)\s*(?:\(|\/\/)/u;

/** A listed file that cannot be read may hold anything. */
function readsClock(projectRoot: string, file: string): boolean {
  try {
    return CLOCK.test(readFileSync(join(projectRoot, file), "utf8"));
  } catch {
    return true;
  }
}

/**
 * Whether what Cerbos says of an action's policy may be another answer a moment
 * later. Cerbos works a clock out while it plans, so its plan does not show one.
 * The file of another action's policy says nothing of this one; any other file
 * may be shared, so it counts for all, and so does a list that cannot be read.
 */
export function policyReadsMore(
  projectRoot: string,
  policies: readonly (string | undefined)[],
): (policy: string) => boolean {
  let files: string[];
  try {
    // The list names every file that reads more than the question, which is far
    // more than the clock: a conversion such as double() is on it too.
    files = readsOf(projectRoot)
      .map(({ file }) => file)
      .filter((file) => readsClock(projectRoot, file));
  } catch {
    return () => true;
  }
  const own = files.map((file) => ACTION_FILE.exec(file)?.[1]);
  const shared = own.some(
    (name) => name === undefined || !policies.includes(name),
  );
  return (policy) => shared || own.includes(policy);
}

/**
 * The age the authorizer may keep an answer across requests: the default when
 * every policy reads only the question, and 0 (nothing kept) otherwise. One
 * warning names each policy file that reads more, or says what is missing.
 */
export function decisionStoreAge(
  projectRoot: string,
  logger: Logger,
): number | undefined {
  let reads: { file: string; reason: string }[];
  try {
    reads = readsOf(projectRoot);
  } catch {
    logger.warn(
      `answers are not kept across requests: ${POLICY_READS_FILE} is missing or not a policy reads file; rebuild the image with mb build`,
    );
    return 0;
  }
  if (reads.length === 0) return undefined;
  for (const { file, reason } of reads)
    logger.warn(
      `answers are not kept across requests: ${file} ${reason}; make its conditions read only the principal's id, roles and attributes and the resource's kind, id and attributes, then rebuild with mb build`,
    );
  return 0;
}
