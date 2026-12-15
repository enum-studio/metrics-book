import { expect, it } from "vitest";
import type { CatalogSecret } from "../secrets/catalog.js";
import { secretObservations } from "./ops-secrets.js";
import {
  type SecretCounts,
  secretsRefusal,
  secretState,
  type Secrets,
} from "./secrets.js";

type Items = Parameters<typeof secretState>[1];
type Item = NonNullable<ReturnType<Items["get"]>>;

const NOW = new Date("2026-12-15T12:00:00Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const secret = (over: Partial<CatalogSecret> = {}): CatalogSecret => ({
  position: 1,
  name: "SOURCES__SHOP__TOKEN",
  description: "Made up.",
  how_to_get: "",
  required: true,
  rotate_days: 90,
  containers: ["jobs"],
  held_by: "",
  hint_allowed: false,
  origin: "project",
  area: "pipelines",
  used_by: ["shop"],
  ...over,
});
const said = (container: string, over: Partial<Item> = {}): Item => ({
  container,
  name: "SOURCES__SHOP__TOKEN",
  state: "set",
  since: ago(10),
  since_exact: true,
  maybe_since: null,
  ...over,
});
const state = (of: CatalogSecret, ...items: Item[]) =>
  secretState(
    of,
    new Map(items.map((item) => [`${item.container} ${item.name}`, item])),
    NOW,
  );

it.each([
  ["its first 76 days", 75.9, false],
  ["14 days before the date", 76, true],
  ["after the date", 200, true],
])("calls rotation due or not in %s", (_when, age, due) => {
  const [line] = state(
    secret(),
    said("jobs", { since: ago(age), maybe_since: ago(1), since_exact: false }),
  ).containers;
  expect(line).toEqual({
    container: "jobs",
    state: "set",
    since: ago(age).toISOString(),
    since_exact: false,
    maybe_since: ago(1).toISOString(),
    rotate_by: ago(age - 90).toISOString(),
    due,
  });
});

it("gives a missing or unreported secret no date, whatever the report kept", () => {
  const none = {
    since: null,
    since_exact: false,
    maybe_since: null,
    rotate_by: null,
    due: false,
  };
  expect(
    state(
      secret({ containers: ["jobs", "alertmanager"] }),
      said("jobs", { state: "missing", since: ago(400), maybe_since: ago(1) }),
    ).containers,
  ).toEqual([
    { container: "jobs", state: "missing", ...none },
    { container: "alertmanager", state: "not_reported", ...none },
  ]);
  // Set, but the process that reports never had the value.
  expect(
    state(secret(), said("jobs", { since: null, since_exact: false }))
      .containers,
  ).toEqual([{ container: "jobs", state: "set", ...none }]);
});

it("takes the worst a container said, and never counts silence as set or missing", () => {
  const both = secret({ containers: ["api", "jobs"] });
  const gone = said("jobs", { state: "missing", since: null });
  expect(state(both, said("api"), gone).state).toBe("missing");
  expect(state({ ...both, required: false }, said("api"), gone).state).toBe(
    "not_set",
  );
  expect(state(both, said("api")).state).toBe("set");
  expect(state(both).state).toBe("not_reported");
  // A container the list does not name for it says nothing about it.
  expect(state(secret({ containers: ["api"] }), said("jobs")).state).toBe(
    "not_reported",
  );
  expect(state({ ...both, held_by: "host" }, said("api")).state).toBe(
    "held_on_server",
  );
});

it("lets only a person's own browser session be decided on, and for the names their mb with secrets:read", () => {
  const person = {
    kind: "person" as const,
    id: "p",
    roles: ["admin"],
    attributes: {},
    via: "browser" as const,
    client_id: null,
    connection: { kind: "session" as const, id: "s" },
  };
  const impersonation = {
    id: "i",
    actor_person_id: "a",
    actor_session_id: "b",
    expires_at: "2026-12-15T12:15:00Z",
  };
  const now = Date.now();
  const token = {
    kind: "oauth" as const,
    id: "mb-cli",
    sessionId: "s",
    issuedAt: now,
    expiresAt: now + 3_600_000,
  };
  const scopes = ["metrics:read", "secrets:read"];
  for (const read of ["names", "hints"] as const) {
    expect(secretsRefusal(person, read)).toBeNull();
    for (const [over, reason] of [
      [{ kind: "anonymous" as const }, "anonymous"],
      [{ kind: "service_account" as const }, "service_account"],
      [{ impersonation }, "impersonation"],
      // The scope in any client's hands but mb's.
      [
        { via: "mcp" as const, client_id: "c", connection: token, scopes },
        "session_required",
      ],
      [{ via: "api" as const, scopes }, "session_required"],
      [{ connection: token, scopes }, "session_required"],
      [
        { connection: { kind: "api_key" as const, id: "k" }, scopes },
        "session_required",
      ],
    ] as const)
      expect(secretsRefusal({ ...person, ...over }, read)).toBe(reason);
  }
  const mb = {
    ...person,
    via: "api" as const,
    client_id: "mb-cli",
    connection: token,
    scopes,
  };
  expect(secretsRefusal(mb, "names")).toBeNull();
  expect(secretsRefusal(mb, "hints")).toBe("session_required");
  for (const [over, reason] of [
    [{ scopes: undefined }, "scope_required"],
    [{ scopes: ["metrics:read", "access:write"] }, "scope_required"],
    [{ connection: { ...token, expiresAt: now } }, "grant_expired"],
    [{ connection: { ...token, issuedAt: now - 1 } }, "grant_too_long"],
    [{ impersonation }, "impersonation"],
  ] as const)
    expect(secretsRefusal({ ...mb, ...over }, "names")).toBe(reason);
});

const reader = {
  kind: "service_account" as const,
  id: "ops",
  roles: ["ops_reader"],
  attributes: {},
  via: "api" as const,
  client_id: null,
};
const counted = (
  over: Partial<SecretCounts["summary"]>,
  jobs: Partial<SecretCounts["containers"][number]> = {},
): Pick<Secrets, "counts"> => ({
  counts: () =>
    Promise.resolve({
      summary: {
        total: 9,
        set: 9,
        missing: 0,
        not_set: 0,
        not_reported: 0,
        held_on_server: 0,
        due: 0,
        ...over,
      },
      containers: ["api", "jobs"].map((container) => ({
        container,
        reported_at: "2026-12-15T11:00:00.000Z",
        stale: false,
        other_version: false,
        ...(container === "jobs" && jobs),
      })),
    }),
});
const checks = async (secrets?: Pick<Secrets, "counts">) =>
  (await secretObservations(reader, secrets)).checks.map(
    ({ code, field, value, passed, evidence }) => [
      code,
      field,
      value,
      passed,
      evidence,
    ],
  );
const both = (
  missing: number | null,
  due: number | null,
  evidence: string,
  passed = [missing === 0, due === 0],
) => [
  ["secret_report", "secret_manifest", missing, passed[0], evidence],
  ["secret_report", "secret_rotation", due, passed[1], evidence],
];

it("passes the Ops checks on fresh reports alone, with counts and times and no more", async () => {
  expect(await checks(counted({}))).toEqual(both(0, 0, "measured"));
  expect(await checks(counted({ missing: 2, due: 1 }))).toEqual(
    both(2, 1, "measured"),
  );
  for (const jobs of [{ stale: true }, { other_version: true }])
    expect(await checks(counted({}, jobs))).toEqual(
      both(0, 0, "stale", [false, false]),
    );
  for (const nothing of [
    counted({}, { reported_at: null }),
    { counts: () => Promise.reject(new Error("down")) },
    undefined,
  ])
    expect(await checks(nothing)).toEqual(both(null, null, "missing"));
  expect((await secretObservations(reader, counted({}))).items).toEqual(
    ["api", "jobs"].map((name) => ({
      kind: "secret_report",
      name,
      values: { reported_at: "2026-12-15T11:00:00.000Z", status: "measured" },
    })),
  );
});

it("gives an anonymous visitor and someone viewing as another person neither check", async () => {
  const none = { items: [], checks: [] };
  expect(
    await secretObservations({ ...reader, kind: "anonymous" }, counted({})),
  ).toEqual(none);
  expect(
    await secretObservations(
      {
        ...reader,
        kind: "person",
        impersonation: {
          id: "i",
          actor_person_id: "a",
          actor_session_id: "b",
          expires_at: "2026-12-15T12:15:00Z",
        },
      },
      counted({}),
    ),
  ).toEqual(none);
});
