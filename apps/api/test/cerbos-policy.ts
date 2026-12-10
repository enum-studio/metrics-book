import {
  chmodSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startPolicyCerbos, type PolicyCerbos } from "./policy-cerbos.js";

type PolicyFile =
  | "team_alert.yaml"
  | "dataset.yaml"
  | "report.yaml"
  | "sync.yaml"
  | "page.yaml"
  | "metric.yaml"
  | "record_type.yaml"
  | "policy_tag.yaml"
  | "admin.yaml";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const shippedPolicies = join(repository, "examples/ecommerce/access/policies");

/** A policy Cerbos serving the shipped policies with rules appended. */
export function startCerbosPolicy(
  extraRules: Partial<Record<PolicyFile, string>>,
): PolicyCerbos {
  const directory = mkdtempSync(join(tmpdir(), "mb-cerbos-policies-"));
  chmodSync(directory, 0o755);
  cpSync(shippedPolicies, directory, { recursive: true });
  for (const file of Object.keys(extraRules) as PolicyFile[]) {
    const rule = extraRules[file];
    if (rule === undefined) continue;
    const path = join(directory, file);
    writeFileSync(path, readFileSync(path, "utf8") + rule);
  }
  try {
    const cerbos = startPolicyCerbos({ policies: directory });
    return {
      url: cerbos.url,
      reload: () => cerbos.reload(),
      close() {
        cerbos.close();
        rmSync(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
