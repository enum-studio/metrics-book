import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AssignmentRule,
  ProjectAccess,
} from "../src/access/project-access.js";

/** A project's access as loadProjectAccess returns it, with these rules, no service account and no app. */
export function accessWith(...assignments: AssignmentRule[]): ProjectAccess {
  return { assignments, serviceAccounts: new Map(), apps: new Map() };
}

/** Project declarations have no people assignments; grantAccess seeds those in Postgres. */
export function projectWith(...assignments: AssignmentRule[]): string;
export function projectWith(): string {
  const root = mkdtempSync(join(tmpdir(), "mb-project-"));
  mkdirSync(join(root, "access"));
  writeFileSync(join(root, "access/service_accounts.yml"), "[]");
  return root;
}
