// The built production main runs in Docker; only the synthetic HTTPS review
// transport uses the existing test seam. No service implementation is replaced.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { reviewHost } from "../../../../apps/api/test/sync-review-host.ts";
import { startCerbosPolicy } from "../../../../apps/api/test/cerbos-policy.ts";
import { admitSync } from "../../../../apps/api/src/db/sync-grants.ts";
const require = createRequire(
  new URL("../../../../apps/api/package.json", import.meta.url),
);
const pg = require("pg");
const input = createInterface({ input: process.stdin });
const c = JSON.parse((await input[Symbol.asyncIterator]().next()).value);
input.close();
const exec = promisify(execFile);
async function docker(...args) {
  return (await exec("docker", args, { maxBuffer: 1024 * 1024 })).stdout.trim();
}
const review = await reviewHost(c.listen);
const policy = startCerbosPolicy({
  "sync.yaml":
    "\n    - actions: [send]\n      effect: EFFECT_ALLOW\n      roles: [contacts_exporter]\n",
  "dataset.yaml":
    "\n    - actions: [query]\n      effect: EFFECT_ALLOW\n      roles: [contacts_exporter]\n",
});
let delay = 0;
const relay = createServer((incoming, outgoing) => {
  const request = httpRequest(
    new URL(incoming.url ?? "/", policy.url),
    { method: incoming.method, headers: incoming.headers },
    (response) => {
      setTimeout(() => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      }, delay);
    },
  );
  request.on("error", (error) => outgoing.destroy(error));
  incoming.pipe(request);
});
relay.listen(0, c.listen);
await once(relay, "listening");
const admin = new pg.Client({ connectionString: c.admin });
const jobs = new pg.Pool({ connectionString: c.jobs });
// PostgreSQL hides another role's query text. Inspect and terminate only our
// own API-role listener, without granting the migrator monitoring privileges.
const control = new pg.Client({ connectionString: c.api });
await admin.connect();
await control.connect();
const source = randomUUID(),
  invocation = randomUUID();
const deployment = review.deployment;
try {
  const catalog = JSON.parse(
    await docker(
      "run",
      "--rm",
      "--name",
      c.name + "-catalog",
      "--entrypoint",
      "cat",
      c.image,
      "/project/catalog/syncs.json",
    ),
  );
  catalog.git_sha = deployment.git_sha;
  catalog.definition_digest = deployment.definition_digest;
  catalog.syncs[0].trigger = "after_publish";
  writeFileSync(join(c.root, "syncs.json"), JSON.stringify(catalog));
  writeFileSync(
    join(c.root, "deployment.json"),
    JSON.stringify({
      ownership_digest: deployment.ownership_digest,
      sync_owners: ["@owner"],
    }),
  );
  const port = review.fetchOptions.dial(
    { address: "8.8.8.8", family: 4 },
    443,
  ).port;
  const gateway = await docker(
    "run",
    "--rm",
    "--name",
    c.name + "-gateway",
    "--add-host=host.docker.internal:host-gateway",
    "--entrypoint=node",
    c.image,
    "-e",
    "require('node:dns').lookup('host.docker.internal',(error,address)=>{if(error)throw error;console.log(address)})",
  );
  const transport = `transport: fixtureFetch({ca:${JSON.stringify(String(review.fetchOptions.ca))},maxBytes:8388608,lookup:(_h,_o,cb)=>cb(null,[{address:"8.8.8.8",family:4}]),dial:()=>({host:${JSON.stringify(gateway)},port:${port}})})`;
  writeFileSync(
    join(c.root, "review-loader.mjs"),
    `
import { registerHooks } from 'node:module';
registerHooks({load(url,context,next) {
  const loaded=next(url,context);
  if(!url.endsWith('/sync/runtime.js')) return loaded;
  const source=String(loaded.source);
  if(!source.includes('transport: deps.reviewTransport')) throw Error('Review transport seam changed');
  return {...loaded,source: "import { createGuardedFetch as fixtureFetch } from '../http/guarded-fetch.js';\\n" +
    source.replace('transport: deps.reviewTransport', ${JSON.stringify(transport)})};
}});
`,
  );
  chmodSync(c.root, 0o755);
  for (const name of ["syncs.json", "deployment.json", "review-loader.mjs"])
    chmodSync(join(c.root, name), 0o444);
  await jobs.query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual',$3,'passed'),($2,'sync','schedule',$3,'running')",
    [source, invocation, deployment.git_sha],
  );
  await jobs.query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values($1,'publish','publish',now(),0,'passed','{}'),($1,'dbt build','dbt_build',now(),0,'passed',$2)",
    [source, { artifact_sha256: "e".repeat(64) }],
  );
  const settings = {
    DATABASE_URL: c.containerApi,
    DATABASE_ALLOWED_HOSTS: c.databaseHost,
    AUDIT_DATABASE_URL: c.containerAudit,
    AUTH_SECRET: "synthetic-auth-secret-only-at-least-thirty-two-characters",
    TRUSTED_PROXIES: "127.0.0.1",
    GIT_SHA: deployment.git_sha,
    MB_SECRETS_PROVIDER: "env",
    MB_SYNC_ENABLED: "1",
    GITHUB_REVIEW_TOKEN: "synthetic-review",
    SYNC_REPOSITORY: deployment.repository,
    SYNC_BRANCH: "main",
    SYNC_ACTIVATION_SHA: deployment.activation_sha,
    SYNC_DEFINITION_DIGEST: deployment.definition_digest,
    CERBOS_URL: `http://host.docker.internal:${relay.address().port}`,
    ANFRA_URL: "http://host.docker.internal:1",
    PUBLIC_BASE_URL: "https://api.example.com",
    VICTORIAMETRICS_URL: "http://127.0.0.1:1",
  };
  await docker(
    "run",
    "--detach",
    "--name",
    c.name,
    "--memory=512m",
    "--cpus=1",
    "--read-only",
    "--tmpfs=/tmp",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--publish=127.0.0.1::3000",
    `--network=${c.network}`,
    "--add-host=host.docker.internal:host-gateway",
    "--volume",
    `${c.root}:/probe:ro`,
    "--volume",
    `${c.root}/syncs.json:/project/catalog/syncs.json:ro`,
    "--volume",
    `${c.root}/deployment.json:/project/catalog/sync-deployment.json:ro`,
    ...Object.entries(settings).map(([key, value]) => `--env=${key}=${value}`),
    "--entrypoint=/usr/local/bin/with_secrets.sh",
    c.image,
    "api",
    "--",
    "node",
    "--import",
    "/probe/review-loader.mjs",
    "dist/main.js",
  );
  const limits = JSON.parse(
    await docker("inspect", "--format={{json .HostConfig}}", c.name),
  );
  assert.equal(limits.Memory, 536870912);
  assert.equal(limits.NanoCpus, 1000000000);
  const address = "http://" + (await docker("port", c.name, "3000/tcp"));
  let ready = false;
  for (let i = 0; i < 150; i++) {
    try {
      ready =
        (await (await fetch(address + "/health")).json()).database?.ok === true;
    } catch {
      ready = false;
    }
    if (ready) break;
    if (
      (await docker("inspect", "--format={{.State.Running}}", c.name)) !==
      "true"
    ) {
      const logs = await exec("docker", ["logs", c.name]);
      throw Error(logs.stdout + logs.stderr);
    }
    await sleep(100);
  }
  assert.ok(ready, "Production API did not start");
  let ordinal = 0;
  async function probe() {
    await admin.query(
      "update sync_admission set last_admitted_at=clock_timestamp()-interval '1 second'",
    );
    const id = randomUUID(),
      started = performance.now();
    assert.equal(
      await admitSync(jobs, {
        request_id: id,
        sync_name: "contacts",
        source_run_id: source,
        invocation_run_id: invocation,
        definition_digest: deployment.definition_digest,
        ordinal: ordinal++,
        operation: "read",
        rows: 1,
        bytes: 100,
        requests: 1,
        callback_requests: 1,
      }),
      id,
    );
    for (let i = 0; i < 200; i++) {
      const row = (
        await admin.query(
          "select g.id as grant,r.completed_at from sync_authorization_request r left join sync_grant g on g.request_id=r.id where r.id=$1",
          [id],
        )
      ).rows[0];
      if (row?.completed_at)
        return {
          id,
          granted: row.grant !== null,
          ms: Math.round((performance.now() - started) * 10) / 10,
        };
      await sleep(10);
    }
    throw Error("Admission did not finish");
  }
  const notified = await probe();
  assert.ok(notified.granted && notified.ms < 2000, JSON.stringify(notified));
  // Killing the LISTEN session loses this notification while reconnect waits.
  const terminated = await control.query(
    "select pid, pg_terminate_backend(pid) as terminated from pg_stat_activity where datname=current_database() and query ilike 'listen sync_authorization%'",
  );
  assert.equal(terminated.rowCount, 1);
  assert.equal(terminated.rows[0].terminated, true);
  async function listeners() {
    return (
      await control.query(
        "select pid from pg_stat_activity where datname=current_database() and query ilike 'listen sync_authorization%'",
      )
    ).rows;
  }
  for (let i = 0; i < 50 && (await listeners()).length; i++) await sleep(10);
  assert.deepEqual(await listeners(), []);
  const lostNotify = await probe();
  assert.ok(
    lostNotify.granted && lostNotify.ms < 2000,
    JSON.stringify(lostNotify),
  );
  for (let i = 0; i < 150 && !(await listeners()).length; i++) await sleep(10);
  const recovered = await listeners();
  assert.equal(recovered.length, 1);
  assert.notEqual(recovered[0].pid, terminated.rows[0].pid);
  const pressure = exec("docker", [
    "exec",
    c.name,
    "node",
    "-e",
    `const {Worker}=require('node:worker_threads');for(let i=0;i<2;i++)new Worker('const end=Date.now()+4000;while(Date.now()<end){}',{eval:true});`,
  ]);
  await sleep(300);
  const busy = await probe();
  assert.ok(busy.granted && busy.ms < 2000, JSON.stringify(busy));
  await pressure;
  delay = 1500;
  const slow = await probe();
  assert.equal(slow.granted, false);
  assert.ok(slow.ms < 2000, JSON.stringify(slow));
  await sleep(1700);
  assert.equal(
    (
      await admin.query("select id from sync_grant where request_id=$1", [
        slow.id,
      ])
    ).rowCount,
    0,
  );
  assert.equal(
    (await (await fetch(address + "/health")).json()).database.ok,
    true,
  );
  console.log(
    JSON.stringify({
      notified_ms: notified.ms,
      lost_notify_ms: lostNotify.ms,
      busy_ms: busy.ms,
      slow_cerbos_ms: slow.ms,
      slow_cerbos_delay_ms: 1500,
      memory_bytes: limits.Memory,
      cpus: 1,
    }),
  );
} finally {
  await docker("rm", "--force", c.name);
  await jobs.end();
  await control.end();
  await admin.end();
  relay.closeAllConnections();
  relay.close();
  await review.close();
  policy.close();
}
