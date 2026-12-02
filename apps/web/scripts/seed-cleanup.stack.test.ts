// @vitest-environment node
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { createCliDatabase } from "../../api/test/database.ts";
import { deadlinedPool } from "../../api/src/services/deadlined-pool.ts";
import { isObject } from "../../api/src/semantic/parse.ts";
import { runCleanup } from "./check-ui-stack";

test("removes the real seed container when deleting its session fails", async () => {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  const namespace = `mb-${basename(root)}-seed-fault-${String(process.pid)}`;
  const name = `${namespace}_anfra`;
  const containers = () =>
    execFileSync(
      "docker",
      ["ps", "-a", "--filter", `name=^/${name}$`, "--format", "{{.Names}}"],
      { encoding: "utf8" },
    ).trim();
  const seed: unknown = JSON.parse(process.env.MB_WEB_SEEDED_STACK ?? "null");
  if (!isObject(seed) || typeof seed.template !== "string")
    throw new Error("Missing seeded template");
  const clone = await createCliDatabase(undefined, {
    worker: `web_${String(process.pid)}`,
    template: seed.template,
  });
  const pool = deadlinedPool(clone.url("migrator"), 5000);
  const output = join(root, ".metrics_book/state", `${namespace}.log`);
  const log = openSync(output, "w");
  try {
    await pool.query(
      "create function refuse_seed_cleanup() returns trigger language plpgsql as $$ begin raise exception 'forced seed cleanup failure'; end $$",
    );
    await pool.query(
      "create trigger refuse_seed_cleanup before delete on session for each row execute function refuse_seed_cleanup()",
    );
    const child = spawn(
      process.execPath,
      [
        "--import",
        "./apps/api/node_modules/tsx/dist/loader.mjs",
        "apps/web/scripts/check-ui-stack.ts",
        join(root, "apps/web/dist"),
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          MB_WEB_SEEDED_STACK: undefined,
          MB_WEB_DATABASE_URL: undefined,
          MB_WEB_SEEDING: "1",
          MB_PREVIEW_NAMESPACE: namespace,
          MB_PREVIEW_DATABASE_URL: clone.url("migrator"),
        },
        stdio: ["ignore", log, log, "ipc"],
      },
    );
    child.on("message", () => child.send("close"));
    const code: unknown = (await once(child, "exit"))[0];
    expect(code).toBe(1);
    expect(readFileSync(output, "utf8")).toContain(
      "forced seed cleanup failure",
    );
    expect(containers()).toBe("");
  } finally {
    await runCleanup(
      () => {
        closeSync(log);
      },
      () => {
        if (containers()) execFileSync("docker", ["rm", "-f", name]);
      },
      () => pool.end(),
      () => clone.close(),
      () =>
        rm(join(root, ".metrics_book/state", namespace), {
          recursive: true,
          force: true,
        }),
    );
  }
}, 300_000);
