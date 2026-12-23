import { createHash } from "node:crypto";
import type { AssignedValue, Principal } from "./principal.js";

/** A reader's shape: what decides its row rules and its mask set. */
export type ReaderShape = {
  roles: string[];
  attributes: Record<string, AssignedValue>;
};

/** One order for equal shapes: roles and each attribute's values sorted, once. */
export const sortedShape = (shape: ReaderShape): ReaderShape => ({
  roles: [...new Set(shape.roles)].sort(),
  attributes: Object.fromEntries(
    Object.entries(shape.attributes)
      .map(
        ([name, value]) =>
          [
            name,
            Array.isArray(value) ? [...new Set(value)].sort() : value,
          ] as const,
      )
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ),
});

/** One shape's digest: equal roles and attributes, in any order, are one shape. */
export const shapeKey = (shape: ReaderShape) =>
  createHash("sha256")
    .update(JSON.stringify(sortedShape(shape)))
    .digest("hex")
    .slice(0, 16);

/**
 * The version of a principal's access that `/api/v1/me` reports: its shape's
 * digest, the key the answer warm-up reads by. It changes when the roles or
 * the attributes Cerbos, row rules and masking read change, so a browser drops
 * what it kept for an earlier version (apps/web/src/pages/last-view.ts).
 */
export const accessVersion = (principal: Principal) =>
  shapeKey({ roles: principal.roles, attributes: principal.attributes });

/**
 * The header naming whom an `/api/v1` answer was read for, as `readerOf`
 * writes it. A browser tab keeps answers for one reader only: a second one,
 * as when a view as another person starts or ends in another tab of the same
 * session, makes it forget all it kept (apps/web/src/api/kept-answers.ts).
 */
export const ANSWERED_FOR_HEADER = "x-answered-for";

/**
 * Whom an answer was read for, as the web app names the account it keeps
 * answers for (`ownerOf` in apps/web/src/api/kept-answers.ts): kind, id and
 * access version. A view as another person is that person's.
 */
export const readerOf = (principal: Principal) =>
  `${principal.kind}:${principal.id}:${accessVersion(principal)}`;
