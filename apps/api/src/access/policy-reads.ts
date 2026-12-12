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
    reads = document.parse(
      JSON.parse(readFileSync(join(projectRoot, POLICY_READS_FILE), "utf8")),
    ).reads;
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
