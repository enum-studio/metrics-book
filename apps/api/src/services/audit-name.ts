import { createHash } from "node:crypto";

export const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/**
 * What the audit log calls a request's subject when it is not a name at all:
 * the text itself could be anything, so only its digest is kept.
 */
export const invalidName = (text: string) => `(invalid name) ${sha256(text)}`;
