import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import {
  checkoutName,
  RUN_LABEL,
  testLabelArguments,
} from "./anfra-fixture.js";

const CHECKOUT = fileURLToPath(new URL("../../../", import.meta.url));
const CONFIG = join(CHECKOUT, "stack/cerbos/config.yaml");

export type PolicyCerbos = {
  url: URL;
  close(): void;
  /** Makes Cerbos reread the policy folder now; needs `adminReload`. */
  reload(): Promise<void>;
  /** All it has written: an access line and the whole decision for each check. */
  logs(): string;
};

// Cerbos takes the admin password only as a bcrypt hash, and nothing in the
// checkout computes bcrypt. So the password stays Cerbos's default and the
// per-run secret is a random username, which Cerbos must also match.
const ADMIN_PASSWORD = "cerbosAdmin";
const ADMIN_API_OFF = "  adminAPI:\n    enabled: false\n";
const DECISIONS_OFF = "  decisionLogsEnabled: false\n";

// One check Cerbos must answer, run by a child Node: it exits 0 once Cerbos
// returned a decision for it.
const DECIDE = `
const url = new URL("/api/check/resources", process.argv[1]);
const body = JSON.stringify({
  requestId: "started",
  principal: { id: "started", roles: ["user"] },
  resources: [{ actions: ["describe"], resource: { kind: "dataset", id: "started" } }],
});
fetch(url, { method: "POST", body, signal: AbortSignal.timeout(10000) })
  .then(async (response) => {
    const answer = await response.json();
    process.exit(response.ok && Array.isArray(answer.results) ? 0 : 1);
  })
  .catch(() => process.exit(1));
`;

function docker(commandArguments: string[]): string {
  const done = spawnSync("docker", commandArguments, { encoding: "utf8" });
  if (done.status !== 0)
    throw new Error(
      `docker ${commandArguments[0] ?? ""} failed: ${done.stderr}`,
    );
  return done.stdout.trim();
}

function image(): string {
  return z
    .object({ "x-base-images": z.object({ cerbos: z.string() }) })
    .parse(parse(readFileSync(join(CHECKOUT, "stack/compose.yml"), "utf8")))[
    "x-base-images"
  ].cerbos;
}

/**
 * A Cerbos of its own for a test whose policies differ from the shipped ones.
 * It serves `policies` with the stack's config, hardened as the stack runs it
 * and published on 127.0.0.1 only. `adminReload` turns on Cerbos's admin
 * API for this Cerbos alone, under a random per-run username, so `reload()`
 * makes it reread a policy file the test rewrites. A file watch would not do:
 * inotify events from the host do not cross Docker Desktop's bind mounts.
 * `cpus` defaults to 0.25. Returns once Cerbos has decided a first check.
 * `decisionLog` turns on Cerbos's decision log, which the stack leaves off, for
 * a test that reads what Cerbos was asked.
 */
export function startPolicyCerbos(options: {
  policies: string;
  adminReload?: boolean;
  cpus?: number;
  decisionLog?: boolean;
}): PolicyCerbos {
  let shipped = readFileSync(CONFIG, "utf8");
  if (options.decisionLog === true) {
    if (!shipped.includes(DECISIONS_OFF))
      throw new Error("stack/cerbos/config.yaml no longer turns decisions off");
    shipped = shipped.replace(DECISIONS_OFF, "  decisionLogsEnabled: true\n");
  }
  if (options.adminReload === true && !shipped.includes(ADMIN_API_OFF))
    throw new Error("stack/cerbos/config.yaml no longer turns adminAPI off");
  const adminUser = `reload${randomBytes(16).toString("hex")}`;
  const config = mkdtempSync(join(tmpdir(), "mb-policy-cerbos-"));
  chmodSync(config, 0o755);
  writeFileSync(
    join(config, "config.yaml"),
    options.adminReload === true
      ? shipped.replace(
          ADMIN_API_OFF,
          `  adminAPI:\n    enabled: true\n    adminCredentials:\n      username: ${adminUser}\n`,
        )
      : shipped,
  );
  // Cerbos reads it as uid 10001, whatever the caller's umask left.
  chmodSync(join(config, "config.yaml"), 0o644);
  const name = `mb_cerbos_${checkoutName()}_policy_${randomUUID().slice(0, 8)}`;
  const runId = process.env.MB_API_RUN_ID;
  const close = () => {
    try {
      docker(["rm", "--force", "--volumes", name]);
    } finally {
      rmSync(config, { recursive: true, force: true });
    }
  };
  try {
    docker([
      "run",
      "--detach",
      "--pids-limit=512",
      "--init",
      "--name",
      name,
      ...testLabelArguments(),
      ...(runId ? ["--label", `${RUN_LABEL}=${runId}`] : []),
      "--read-only",
      "--user=10001:10001",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "--memory=128m",
      `--cpus=${String(options.cpus ?? 0.25)}`,
      "--network=bridge",
      "--publish=127.0.0.1::3592",
      `--volume=${options.policies}:/config/policies:ro`,
      `--volume=${config}/config.yaml:/config/config.yaml:ro`,
      image(),
      "server",
      "--config=/config/config.yaml",
    ]);
    const port = docker(["port", name, "3592/tcp"]).split(":").at(-1);
    if (port === undefined) throw new Error("Cerbos did not publish its port");
    const deadline = Date.now() + 30_000;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    while (
      spawnSync(
        "docker",
        [
          "exec",
          name,
          "/cerbos",
          "healthcheck",
          "--config=/config/config.yaml",
          "--kind=http",
        ],
        { timeout: 30_000, stdio: "ignore" },
      ).status !== 0
    ) {
      if (Date.now() > deadline) {
        const state = spawnSync(
          "docker",
          ["inspect", "--format={{.State.Status}} {{.State.ExitCode}}", name],
          { encoding: "utf8" },
        );
        const logs = spawnSync("docker", ["logs", "--tail=40", name], {
          encoding: "utf8",
        });
        throw new Error(
          `Policy Cerbos did not become healthy (${state.stdout.trim()}):\n${logs.stdout}${logs.stderr}`,
        );
      }
      Atomics.wait(pause, 0, 0, 100);
    }
    const url = new URL(`http://127.0.0.1:${port}`);
    // Healthy is not yet quick: on a quarter of a CPU the first decision can
    // take longer than the api waits for one (DECISION_TIMEOUT_MS), and a test
    // would read Cerbos's silence as a denial. So one decision is asked for
    // here, within the same budget as the health check.
    while (
      spawnSync(process.execPath, ["-e", DECIDE, url.href], {
        timeout: 30_000,
        stdio: "ignore",
      }).status !== 0
    ) {
      if (Date.now() > deadline)
        throw new Error("Policy Cerbos became healthy but decided nothing");
      Atomics.wait(pause, 0, 0, 100);
    }
    const reload = async () => {
      if (options.adminReload !== true)
        throw new Error("startPolicyCerbos needs adminReload to reload");
      const credentials = Buffer.from(`${adminUser}:${ADMIN_PASSWORD}`);
      const response = await fetch(
        new URL("/admin/store/reload?wait=true", url),
        {
          headers: {
            authorization: `Basic ${credentials.toString("base64")}`,
          },
        },
      );
      if (!response.ok)
        throw new Error(
          `Cerbos reload failed: ${String(response.status)} ${await response.text()}`,
        );
    };
    const logs = () => {
      const written = spawnSync("docker", ["logs", name], {
        encoding: "utf8",
        maxBuffer: 2 ** 28,
      });
      if (written.status !== 0)
        throw new Error(`docker logs failed: ${written.stderr}`);
      return written.stdout + written.stderr;
    };
    return { url, close, reload, logs };
  } catch (error) {
    close();
    throw error;
  }
}
