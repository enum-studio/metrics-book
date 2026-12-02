import { lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import {
  startCliStack,
  opsTestQuery,
  type CliStack,
} from "../../test/cli/cli-stack.js";

let stack: CliStack;
beforeAll(async () => {
  stack = await startCliStack({ ops: true, queries: true, verification: true });
}, 120_000);
afterAll(async () => {
  await stack.close();
});

async function hasPrivateAncestors(directory: string, uid: number) {
  if ((await lstat(directory)).uid !== uid) return false;
  for (let path = directory; ; path = dirname(path)) {
    const info = await lstat(path);
    if (!info.isDirectory() || (info.mode & 0o002) !== 0) return false;
    if (path === dirname(path)) return true;
  }
}

async function baselineDirectory() {
  const { homedir, uid } = userInfo();
  const temporary = await realpath(tmpdir());
  if (await hasPrivateAncestors(temporary, uid)) {
    return mkdtemp(join(temporary, "mb-cli-verify-"));
  }
  // On Linux, the sticky bit on /tmp does not make it a valid baseline ancestor.
  const accountHome = await realpath(homedir);
  if (!(await hasPrivateAncestors(accountHome, uid))) {
    throw new Error("CLI verify fixtures need a private, owned directory");
  }
  return mkdtemp(join(accountHome, ".mb-cli-verify-"));
}

it("uses only GET for both verification commands and reports a forbidden role", async () => {
  const directory = await baselineDirectory();
  onTestFinished(() => rm(directory, { recursive: true }));
  const baseline = join(directory, "baseline.json");
  const reader = await stack.opsIdentity(
    ["ops_reader", "viewer"],
    "service_account",
  );
  const firstSha = "a".repeat(40);
  stack.setOpsGitSha(firstSha);
  const noEvidence = await fetch(
    `${stack.baseUrl}/api/v1/ops/diff/${firstSha}`,
    {
      headers: {
        authorization: `Bearer ${z.string().parse(reader.environment.MB_API_KEY)}`,
      },
    },
  );
  expect(noEvidence.status).toBe(409);
  expect(await noEvidence.json()).toMatchObject({ error: "ops_no_evidence" });
  const first = await stack.run(
    ["verify", "--sha", firstSha, "--first-deploy", "--json"],
    reader,
  );
  expect(first.exitCode).toBe(1);
  expect(first.document?.checks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "verify.not_first_deploy",
        field: "--first-deploy",
        passed: true,
      }),
    ]),
  );
  expect(first.document?.refusals).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: "verify.not_first_deploy" }),
    ]),
  );
  stack.setOpsGitSha("b".repeat(40));
  const before = stack.requestMethods().length;
  const captured = await stack.run(
    ["verify-baseline", "--out", baseline, "--json"],
    reader,
  );
  expect(captured.exitCode, JSON.stringify(captured.document)).toBe(0);
  const evidence = await stack.seedOpsEvidence();
  await opsTestQuery(
    stack,
    "insert into run(job,trigger,git_sha,status,finished_at) values('transform','manual',$1,'passed',now())",
    [evidence.git_sha],
  );
  const body = "## expected_changes\nnone\n";
  const pr = join(directory, "pr.md");
  await writeFile(pr, body);
  const postBaseline = await stack.run(
    [
      "verify",
      "--sha",
      "b".repeat(40),
      "--baseline",
      baseline,
      "--pr-body",
      pr,
      "--json",
    ],
    reader,
  );
  expect(postBaseline.exitCode).toBe(1);
  expect(postBaseline.document?.refusals).toEqual([
    expect.objectContaining({
      code: "verify.baseline_unreadable",
      field: "git_sha",
    }),
  ]);
  stack.setOpsGitSha(evidence.git_sha);
  const compared = z.object({
    metrics: z.number().positive(),
    points: z.number().positive(),
  });
  const counts = [];
  for (let repeat = 0; repeat < 2; repeat++) {
    const run = await stack.run(
      [
        "verify",
        "--sha",
        evidence.git_sha,
        "--baseline",
        baseline,
        "--pr-body",
        pr,
        "--without-host-inventory",
        "--json",
      ],
      reader,
    );
    expect(run.exitCode, JSON.stringify(run.document?.refusals)).toBe(0);
    counts.push(compared.parse(run.document?.compared));
    expect(run.document?.pr_body_sha256).toBe(
      createHash("sha256").update(body).digest("hex"),
    );
    expect(run.document?.refusals).toEqual([]);
  }
  expect(counts[0]).toEqual(counts[1]);
  await stack.reviewIdentity(reader);
  const review = await stack.run(
    [
      "verify",
      "--sha",
      evidence.git_sha,
      "--baseline",
      baseline,
      "--pr-body",
      pr,
      "--without-host-inventory",
      "--json",
    ],
    reader,
  );
  expect(review.exitCode, JSON.stringify(review.document)).toBe(1);
  expect(review.document?.refusals).toEqual([
    expect.objectContaining({ code: "sync.review_unverified" }),
  ]);
  delete reader.environment.PYTHONPATH;
  delete reader.environment.PROJECT_ROOT;
  await opsTestQuery(
    stack,
    "update catalog_node set attrs=jsonb_set(attrs,'{values,periods}',$2::jsonb) where kind='metric' and name=$1",
    ["total_net_sales_excl_vat", JSON.stringify(["7d"])],
  );
  const shrunk = await stack.run(
    [
      "verify",
      "--sha",
      evidence.git_sha,
      "--baseline",
      baseline,
      "--pr-body",
      pr,
      "--without-host-inventory",
      "--json",
    ],
    reader,
  );
  expect(shrunk.exitCode).toBe(1);
  expect(shrunk.document?.refusals).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "verify.number_moved",
        field: "total_net_sales_excl_vat",
      }),
    ]),
  );
  const verified = await stack.run(
    [
      "verify",
      "--sha",
      "a".repeat(40),
      "--first-deploy",
      "--without-host-inventory",
      "--json",
    ],
    reader,
  );
  expect(verified.document?.command).toBe("verify");
  expect(verified.exitCode).toBe(1);
  const methods = stack.requestMethods().slice(before);
  expect(methods.length).toBeGreaterThan(0);
  expect(new Set(methods)).toEqual(new Set(["GET"]));
  const admin = await stack.apiKey("admin");
  const adminStart = stack.requestMethods().length;
  const unsafe = await stack.run(
    ["verify", "--sha", "a".repeat(40), "--first-deploy", "--json"],
    admin,
  );
  expect(unsafe.exitCode).toBe(1);
  expect(unsafe.document?.refusals).toEqual([
    expect.objectContaining({ code: "remote.forbidden", field: "roles" }),
  ]);
  expect(stack.requestMethods().slice(adminStart)).toEqual(["GET"]);
  const viewer = await stack.apiKey("viewer");
  for (const args of [
    ["verify-baseline", "--out", join(viewer.home, "baseline.json")],
    ["verify", "--sha", "a".repeat(40), "--first-deploy"],
  ]) {
    const run = await stack.run([...args, "--json"], viewer);
    expect(run.exitCode).toBe(1);
    expect(run.document?.http_status).toBe(403);
    expect(run.document?.refusals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "remote.forbidden" }),
      ]),
    );
  }
}, 120_000);
