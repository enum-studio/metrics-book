# Semgrep rules of this repository

`mb check --all` runs semgrep with the public TypeScript and Python rule sets
and these rules. Test them with:

```bash
docker run --rm -v "$PWD:/src" -w /src semgrep/semgrep:1.182.0 semgrep --test .semgrep/
```

| Rule | What it refuses |
|---|---|
| `no-fetch-outside-guarded-fetcher` | Every way out of the api but the guarded fetcher, anywhere under `apps/` except `apps/api/src/http/guarded-fetch.ts`, the OIDC issuer check in `apps/api/src/auth/oidc-discovery.ts` (`docs/decisions/auth.md`), the SPA's same-origin read of `brand.json` in `apps/web/src/shell/brand.ts` (the browser has no guarded fetcher) and the tests of the api and the SPA: `fetch` called, passed, aliased or reached through `globalThis`, `.call` or `Reflect.apply`; any import of `undici` or `@better-fetch/fetch`; `request`, `get`, `connect` and `createConnection` from `node:http`, `node:https`, `node:http2`, `node:tls` and `node:net`, and a namespace or default import of those modules (import `isIP`, `BlockList` or `createServer` by name); `new WebSocket(`, `createRemoteJWKSet(` and `betterFetch(`. Client-selected metadata URLs keep the https-only, public-address, size, time and no-redirect limits. Owner-selected monitoring uses the separate fixed-origin transport in the guarded fetcher. The one `fetch(request)` in `apps/api/src/semantic/engine.ts` has a line exemption for anfra on the private query network (threat model B3); other network calls in that file are still refused. |
| `no-anfra-client-outside-engine` | Importing `@holistics/anfra-sdk` or `openapi-fetch` anywhere under `apps/` but `apps/api/src/semantic/engine.ts`, which keeps the client behind the allowlist of threat model B3. The SPA reaches `/api/v1` through `@metrics-book/client`, in a browser that cannot reach anfra. |
| `no-typed-client-in-api` | Importing `@metrics-book/client`, which wraps `openapi-fetch`, by name, by path or through `node_modules` anywhere under `apps/api/`. The api serves `/api/v1` and never calls it. |
| `report-host-sdk-only` | Importing `openapi-fetch` or SDK entries other than `host` and `plugins` in reports. Its host-only companion permits exactly `DataAppError` and `fromHttpStatus` from `@holistics/anfra-sdk/common` in `apps/web/src/reports/host.ts`. This exception expires when the SDK re-exports these helpers from `host`. |
| `no-guarded-fetch-seams-outside-tests` | `createGuardedFetch(` with any argument outside `*_security_test.ts` and `*.test.ts`: its `lookup`, `ca` and `dial` choose where a request connects and whom it trusts, so production code uses `guardedFetch`. |
| `sync-adapter-confined` | Imports outside the reviewed pure-module allowlist or the bound Python sender, plus dynamic code and reflective access in sync adapters. Adapters format data; they cannot acquire another HTTP client or process. |
| `runner-network-confined` | Python network/process access under runner source except the exact reviewed modules in `sync_sender_confined.yml`. The sync HTTP exception is `sync_sender.py`, not arbitrary project Python. The map tile exception is `map_tiles/archive.py` alone, for one fixed host. Existing renderer, embedding, scheduling, egress gateway and process-launch exceptions stay scoped to their named modules. |
| `runner-child-launch-confined` | Calls of identity's child launchers (`start_child`, `run_child`, `launch_child`, `start_with_credentials`, `start_sync`) under runner source outside the named callers in `sync_sender_confined.yml`. A new caller needs review before it can start a worker child. |
| `runner-dynamic-import-confined` | Dynamic imports in runner source outside the three named core job, project pipeline and warehouse loaders. |
| `sync-sender-test-seams` | Production imports of Python sender internals beyond `SyncSender`, `SendResult` and `FeedReader`, or access to its DNS, dial, CA and mutable binding seams. Tests alone may select those seams. |
| `feed-reader-confined` | `FeedReader`, which calls an app with its feed credential, anywhere in runner source but `sync_sender.py` and `feed_child.py`. |
| `monitoring-fetch-factory-confined` | Imports, calls and references to `createMonitoringFetch` outside `apps/api/src/ops/monitoring-client.ts` and tests. The owner selects the HTTP(S) origin at startup; requests select only fixed observation kinds. |
| `monitoring-client-factory-startup-only` | Imports, calls and references to `createMonitoringClient` outside `apps/api/src/main.ts` and tests. Request adapters cannot choose a monitoring origin. |
| `no-sql-built-by-string-formatting-python` | An f-string, `%`, `.format` or `+` result passed to `execute`, `executemany` or `executescript`, or as the query of `ddl.copy_to_parquet` (by position or as `query=`), the body of `ddl.create_view_as` or the expression of `ddl.equals_bound`, directly or through a variable, anywhere but `stack/runner/src/metrics_book_runner/warehouses/ddl.py`, `stack/runner/src/metrics_book_runner/warehouses/cloud_sql.py` and `apps/cli/src/metrics_book/marts/sql.py`. DuckDB binds no parameter in DDL, so `ddl.py` refuses unsafe identifiers and doubles path quotes. `cloud_sql.py` refuses unsafe identifiers before quoting warehouse relation names and column aliases. `marts/sql.py` names the columns a project's marts have, whatever they are, so it quotes each one with its quotes doubled and takes no SQL from a caller. `ddl_security_test.py`, `cloud_sql_security_test.py` and `marts_sql_security_test.py` guard these three exceptions. Test code is left out, since it takes no input from outside the test: `test_*.py`, `*_support.py` and `*_probe.py` under a `tests` folder. Security tests are not in those patterns; two are left out by name, `semantic_source_clock_security_test.py`, whose hostile SQL cases are the point, and `publish_security_test.py`, which renames a table to a hostile name. So is the agent eval harness `stack/agent_evals/execute.py`, which ships nowhere and quotes through `ddl.py`. |
| `no-sql-built-by-string-formatting-typescript` | A template literal or `+` result passed to `.query(` or `sql.raw(`, directly or through a variable. The `sql` tag is allowed: it parameterizes every interpolation. Left out: test files (`*.test.ts`, `*.test.tsx`), the test database harness `apps/api/test/database.ts`, the grant probes of `saved-usage-questions_security_test.ts`, and the Drizzle schema `apps/api/src/db/schema.ts`, which runs no query and composes its DDL from module constants. |

## What is not here

The API fetch rule does not protect Python. The separate Python confinement
rules above live in `rules/sync_sender_confined.yml` and ship with the CLI.
`stack/tests/fixtures/public_addresses.json` pins the common address policy in
`guarded-fetch_security_test.ts` and `sync_sender_security_test.py`, including
IPv6 `2000::/3`, refused ranges and NAT64's embedded IPv4. These tests also
exercise real TLS. Scanning is a review backstop, not a sandbox against
compromised jobs or a substitute for API/Cerbos/audit grants before reads/sends.
It creates no API relay or general relaxation of API, renderer or warehouse rules.

"No route without a credential check" is not a semgrep rule. The api's
public-paths test enforces it: it walks every route and fails when a route is
public without being listed, so a new route is behind the gate by default.

## Layout

Semgrep's test runner skips a rule file whose parent directory starts with a
dot, so the rules live in `.semgrep/rules/`. Each rule file has fixtures
beside it with the same file name (`.ts`, `.py`), marked `ruleid:` where the
rule must fire and `ok:` where it must not. `semgrep --test` ignores a rule's
`paths:` block, so the fixtures stand in for the files the rule guards; real
scans honour `paths:`, and no rule's `paths:` reaches into `.semgrep/`, so the fixtures are
never scanned as code.
