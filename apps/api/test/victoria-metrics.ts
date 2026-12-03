import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import {
  checkoutName,
  RUN_LABEL,
  testLabelArguments,
} from "./anfra-fixture.js";

const CHECKOUT = fileURLToPath(new URL("../../../", import.meta.url));

export type VictoriaMetrics = {
  url: URL;
  /** The container, for a test that pauses it. */
  name: string;
  close(): void;
};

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
    .object({
      services: z.object({
        victoriametrics: z.object({ image: z.string() }),
      }),
    })
    .parse(parse(readFileSync(join(CHECKOUT, "stack/compose.yml"), "utf8")))
    .services.victoriametrics.image;
}

function healthy(url: URL, authorization: string | undefined) {
  return new Promise<boolean>((resolve) => {
    const pending = request(
      new URL("/health", url),
      {
        timeout: 2000,
        headers: authorization ? { Authorization: authorization } : {},
      },
      (response) => {
        response.resume();
        response.on("end", () => {
          resolve(response.statusCode === 200);
        });
      },
    );
    pending.on("error", () => {
      resolve(false);
    });
    pending.on("timeout", () => {
      pending.destroy();
    });
    pending.end();
  });
}

/**
 * A VictoriaMetrics of its own on a tmpfs store, published on 127.0.0.1 only,
 * hardened as the stack runs it. `password` turns on basic auth for the user
 * `metrics_book`; `environment` and `flags` reach the server as they are.
 * Resolves once /health answers.
 */
export async function startVictoriaMetrics(
  options: {
    password?: string;
    environment?: Record<string, string>;
    flags?: string[];
  } = {},
): Promise<VictoriaMetrics> {
  const name = `mb_victoriametrics_${checkoutName()}_${randomUUID().slice(0, 8)}`;
  const runId = process.env.MB_API_RUN_ID;
  const environment = {
    ...(options.password === undefined
      ? {}
      : { httpAuth_password: options.password }),
    ...options.environment,
  };
  const close = () => {
    docker(["rm", "--force", "--volumes", name]);
  };
  try {
    docker([
      "run",
      "--detach",
      "--name",
      name,
      ...testLabelArguments(),
      ...(runId ? ["--label", `${RUN_LABEL}=${runId}`] : []),
      "--read-only",
      "--user=65534:65534",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "--memory=256m",
      "--cpus=0.5",
      "--network=bridge",
      "--publish=127.0.0.1::8428",
      "--tmpfs=/storage:uid=65534,gid=65534",
      ...Object.entries(environment).map(
        ([key, value]) => `--env=${key}=${value}`,
      ),
      image(),
      "-storageDataPath=/storage",
      ...(Object.keys(environment).length > 0 ? ["-envflag.enable"] : []),
      ...(options.password === undefined
        ? []
        : ["-httpAuth.username=metrics_book"]),
      ...(options.flags ?? []),
    ]);
    const url = new URL(`http://${docker(["port", name, "8428/tcp"])}`);
    const authorization =
      options.password === undefined
        ? undefined
        : `Basic ${Buffer.from(`metrics_book:${options.password}`).toString("base64")}`;
    const deadline = Date.now() + 10_000;
    while (!(await healthy(url, authorization))) {
      if (Date.now() > deadline)
        throw new Error("VictoriaMetrics did not become healthy");
      await delay(100);
    }
    return { url, name, close };
  } catch (error) {
    close();
    throw error;
  }
}
