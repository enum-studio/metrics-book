/**
 * `node dist/decide.js`: may these people press these actions? `mb check` runs it
 * in the api's image for the tests of a project (docs/specs/
 * 2026-12-23-proving-what-was-built.md). One case is one line of JSON on stdin
 * (services/action-cases.ts), and its answer is one line on stdout, in order.
 *
 * It reads one variable, CERBOS_URL, and talks to that Cerbos alone. It opens no
 * database, reads no secret and writes nothing. Exit 2: a line is no case. Exit 3:
 * Cerbos did not answer, so nothing was decided.
 */
import { readFileSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { type Authorizer, createAuthorizer } from "./access/authorize.js";
import {
  actionCase,
  type CaseAnswer,
  decideCase,
} from "./services/action-cases.js";

/** Cerbos starts beside this, and compiles every policy before it answers. */
const START_MS = 60_000;
/** Below what the authorizer lets wait, so no case is refused for the queue. */
const AT_ONCE = 32;

async function started(authorizer: Authorizer): Promise<boolean> {
  const until = Date.now() + START_MS;
  for (;;)
    try {
      await authorizer.authorize(
        {
          kind: "person",
          id: "started",
          roles: ["started"],
          attributes: {},
          via: "api",
          client_id: null,
          nobody_calls: true,
        },
        "query",
        [{ kind: "dataset", id: "started", attr: {} }],
      );
      return true;
    } catch {
      if (Date.now() > until) return false;
      await pause(100);
    }
}

async function main(): Promise<number> {
  const url = process.env.CERBOS_URL;
  if (url === undefined || url === "") {
    console.error("CERBOS_URL is not set");
    return 2;
  }
  const cases = [];
  for (const line of readFileSync(0, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      cases.push(actionCase.parse(JSON.parse(line)));
    } catch (error) {
      console.error(
        `case ${String(cases.length + 1)} is not one: ${error instanceof Error ? error.message : "unreadable"}`,
      );
      return 2;
    }
  }
  const authorizer = createAuthorizer(new URL(url));
  if (!(await started(authorizer))) {
    console.error("Cerbos did not answer");
    return 3;
  }
  for (let at = 0; at < cases.length; at += AT_ONCE) {
    const answers: CaseAnswer[] = await Promise.all(
      cases.slice(at, at + AT_ONCE).map((each) => decideCase(each, authorizer)),
    );
    process.stdout.write(
      answers.map((each) => `${JSON.stringify(each)}\n`).join(""),
    );
  }
  return 0;
}

process.exitCode = await main();
