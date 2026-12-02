import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadSyncDeployment } from "./runtime.js";

const roots: string[] = [];
afterEach(() => {
  roots.splice(0).forEach((root) => {
    rmSync(root, { recursive: true });
  });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mb-sync-activation-"));
  roots.push(root);
  mkdirSync(join(root, "catalog"));
  writeFileSync(
    join(root, "catalog/syncs.json"),
    JSON.stringify({
      git_sha: "a".repeat(40),
      definition_digest: "b".repeat(64),
      syncs: [],
    }),
  );
  writeFileSync(
    join(root, "catalog/sync-deployment.json"),
    JSON.stringify({
      ownership_digest: "c".repeat(64),
      sync_owners: ["@owner"],
    }),
  );
  return root;
}
const environment = {
  MB_SYNC_ENABLED: "1",
  SYNC_REPOSITORY: "example/repository",
  SYNC_BRANCH: "main",
  SYNC_ACTIVATION_SHA: "d".repeat(40),
  SYNC_DEFINITION_DIGEST: "b".repeat(64),
};
it("keeps a legacy project disabled without new files or operator settings", () => {
  expect(loadSyncDeployment("/missing", "a".repeat(40), {})).toBeNull();
});
it("refuses missing catalog and missing operator history anchor", () => {
  expect(() =>
    loadSyncDeployment("/missing", "a".repeat(40), environment),
  ).toThrow();
  expect(() =>
    loadSyncDeployment(fixture(), "a".repeat(40), {
      ...environment,
      SYNC_ACTIVATION_SHA: "",
    }),
  ).toThrow("SYNC_ACTIVATION_SHA");
});
it("binds the catalog to the image SHA and definition digest", () => {
  const root = fixture();
  expect(() => loadSyncDeployment(root, "f".repeat(40), environment)).toThrow(
    "sync.definition_changed",
  );
  expect(() =>
    loadSyncDeployment(root, "a".repeat(40), {
      ...environment,
      SYNC_DEFINITION_DIGEST: "e".repeat(64),
    }),
  ).toThrow("sync.definition_changed");
  expect(
    loadSyncDeployment(root, "a".repeat(40), environment)?.deployment,
  ).toMatchObject({
    repository: "example/repository",
    branch: "main",
    activation_sha: "d".repeat(40),
    ownership_digest: "c".repeat(64),
    definition_digest: "b".repeat(64),
  });
});
