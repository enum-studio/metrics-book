import { readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { z } from "zod";
import type { Logger } from "../log.js";
import { changeMark, screenHint } from "./screen-hint.js";

// What the api says of its own secrets: which are set, four characters where
// the manifest allows them, and marks that show a change
// (docs/specs/2026-12-15-secrets-screen.md, S1). The jobs container has a twin
// in stack/runner/src/metrics_book_runner/secret_report.py.

// The change marks' key comes from a secret the api always holds and the
// database does not.
const KEY_NAME = "AUTH_SECRET";
// The migration step's login, which the server starts without. The container
// stops before the server when that step has none, so it was set. No mark is
// made of a value this process never had, so it gets no dates.
const MIGRATION_ONLY = "MIGRATOR_DATABASE_URL";
const RETRY_MS = 30_000;
const REPEAT_MS = 3_600_000;

type Item =
  | { name: string; state: "missing" }
  | {
      name: string;
      state: "set";
      hint?: string | null;
      change_mark?: string;
    };
export interface SecretReport {
  commit: string;
  keyMark: string;
  items: Item[];
}

// metrics_book/secret_catalog.py writes it; the report needs these fields only.
const catalog = z.object({
  secrets: z.array(
    z.object({
      name: z.string(),
      containers: z.array(z.string()),
      held_by: z.string(),
      hint_allowed: z.boolean(),
    }),
  ),
});

/** Throws when mb build's list of names is missing or malformed: no report then. */
export function secretReport(
  projectRoot: string,
  commit: string,
  environment: NodeJS.ProcessEnv,
): SecretReport {
  const { secrets } = catalog.parse(
    JSON.parse(readFileSync(join(projectRoot, "catalog/secrets.json"), "utf8")),
  );
  const key = environment[KEY_NAME];
  if (!key) throw new Error(`${KEY_NAME} is not set`);
  return {
    commit,
    keyMark: changeMark(key, KEY_NAME, key),
    items: secrets
      // What only the host holds never reaches a container's environment.
      .filter((each) => each.containers.includes("api") && each.held_by === "")
      .map(({ name, hint_allowed }) => {
        if (name === MIGRATION_ONLY) return { name, state: "set" };
        // An empty variable is a missing secret.
        const value = environment[name];
        if (!value) return { name, state: "missing" };
        return {
          name,
          state: "set",
          hint: screenHint(name, value, hint_allowed),
          change_mark: changeMark(key, name, value),
        };
      }),
  };
}

/**
 * Sends the report at once, again every 30 seconds until it is stored, then
 * every hour. The pool's own deadlines bound each try.
 */
export function startSecretReport(
  pool: Pick<pg.Pool, "query">,
  logger: Pick<Logger, "warn">,
  build: () => SecretReport,
): { stop(): Promise<void> } {
  // The class alone: driver text can hold the login, and a name is not for a log.
  const unavailable = (error: unknown) => {
    logger.warn("secrets.report_unavailable", {
      error: error instanceof Error ? error.name : typeof error,
    });
  };
  let report: SecretReport;
  try {
    report = build();
  } catch (error) {
    unavailable(error);
    return { stop: () => Promise.resolve() };
  }
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running = Promise.resolve();
  const send = () => {
    running = pool
      .query("select public.secret_report_write($1, $2, $3::jsonb)", [
        report.commit,
        report.keyMark,
        JSON.stringify(report.items),
      ])
      .then(
        () => REPEAT_MS,
        (error: unknown) => {
          unavailable(error);
          return RETRY_MS;
        },
      )
      .then((wait) => {
        if (stopped) return;
        timer = setTimeout(send, wait);
        timer.unref();
      });
  };
  send();
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
