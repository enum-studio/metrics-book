import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startPolicyCerbos, type PolicyCerbos } from "./policy-cerbos.js";

type PolicyFile =
  | "assistant.yaml"
  | "team_alert.yaml"
  | "dataset.yaml"
  | "report.yaml"
  | "sync.yaml"
  | "page.yaml"
  | "metric.yaml"
  | "record_type.yaml"
  | "policy_tag.yaml"
  | "admin.yaml"
  | "app.yaml"
  | "app_permission.yaml"
  | "secret.yaml";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const shippedPolicies = join(repository, "examples/ecommerce/access/policies");

/**
 * A policy Cerbos serving the shipped policies with rules appended, and the
 * files of `replaced` written whole, as a project edits its own copy.
 */
export function startCerbosPolicy(
  extraRules: Partial<Record<PolicyFile, string>>,
  replaced: Partial<
    Record<
      | "secret_readers.yaml"
      | "actions.yaml"
      | "app_guest.yaml"
      | "app_permission_guest.yaml"
      | `actions/${string}.yaml`,
      string
    >
  > = {},
  options: { decisionLog?: boolean } = {},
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
  for (const [file, text] of Object.entries(replaced)) {
    if (text === undefined) continue;
    mkdirSync(dirname(join(directory, file)), { recursive: true });
    writeFileSync(join(directory, file), text);
  }
  try {
    const cerbos = startPolicyCerbos({ policies: directory, ...options });
    return {
      url: cerbos.url,
      reload: () => cerbos.reload(),
      logs: () => cerbos.logs(),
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
