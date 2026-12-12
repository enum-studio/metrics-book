import { createHash } from "node:crypto";
import type { Principal } from "./principal.js";

/** A reader's shape: what decides its row rules and its mask set. */
export type ReaderShape = {
  roles: string[];
  attributes: Record<string, string[]>;
};

/** One order for equal shapes: roles and each attribute's values sorted, once. */
export const sortedShape = (shape: ReaderShape): ReaderShape => ({
  roles: [...new Set(shape.roles)].sort(),
  attributes: Object.fromEntries(
    Object.entries(shape.attributes)
      .map(([name, values]) => [name, [...new Set(values)].sort()] as const)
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
