import { randomUUID } from "node:crypto";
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

export type PolicyCerbos = { url: URL; close(): void };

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
 * and published on 127.0.0.1 only. `watchForChanges` reloads a policy file
 * the test rewrites. `cpus` defaults to 0.25; a caller whose timing depends
 * on Cerbos noticing a change passes more. Returns once Cerbos answers its
 * health check.
 */
export function startPolicyCerbos(options: {
  policies: string;
  watchForChanges?: boolean;
  cpus?: number;
}): PolicyCerbos {
  const config = mkdtempSync(join(tmpdir(), "mb-policy-cerbos-"));
  chmodSync(config, 0o755);
  writeFileSync(
    join(config, "config.yaml"),
    readFileSync(CONFIG, "utf8").replace(
      "watchForChanges: false",
      `watchForChanges: ${String(options.watchForChanges ?? false)}`,
    ),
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
    return { url: new URL(`http://127.0.0.1:${port}`), close };
  } catch (error) {
    close();
    throw error;
  }
}
