import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { accessWith, projectWith } from "../test/access.js";
import {
  loadConfig,
  readAnfraUrl,
  readAlertPreviewMultiple,
  readAppServerReadsPerMinute,
  readAppReadKeys,
  readAppReadRows,
  readAssistantRequests,
  readAssistantsRunAtOnce,
  readAssistantTools,
  readAppMessagesPerDay,
  readAppMessagesPerDayTotal,
  readAppOpenWork,
  readAppReadsPerMinute,
  readAppGuestTokensPerMinute,
  readAppTokensPerMinute,
  readAppWorkPerMinute,
  readRecordReadsPerMinute,
  readAnonymousReadBudget,
  readCerbosUrl,
  readDatabaseUrl,
  readSpaDir,
} from "./config.js";

const RULE = { email: "ana@example.com", roles: ["admin"] };
const VALID = {
  DATABASE_URL: "postgresql://api_rw:secret@postgres:5432/metrics_book",
  PUBLIC_BASE_URL: "https://metrics.example.com",
  GIT_SHA: "3b5aa24".padEnd(40, "0"),
  LOG_LEVEL: "info",
  AUTH_SECRET: "a".repeat(64),
  PROJECT_ROOT: projectWith(RULE),
};
const TENANT = "8a2b1c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const PROVIDERS = {
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  MICROSOFT_CLIENT_ID: "microsoft-client",
  MICROSOFT_CLIENT_SECRET: "microsoft-secret",
  MICROSOFT_TENANT_ID: TENANT.toUpperCase(),
  OIDC_CLIENT_ID: "oidc-client",
  OIDC_CLIENT_SECRET: "oidc-secret",
  OIDC_PROVIDER_ID: "okta",
  OIDC_ISSUER: "https://acme.okta.example/oauth2/default",
};
const SECRET_MESSAGE =
  "AUTH_SECRET must be at least 32 random bytes, as hex or base64url";
const CHECKOUT = fileURLToPath(new URL("../../../", import.meta.url));

describe("loadConfig", () => {
  it("reads bounded ordinary demo request and query rates", () => {
    expect(readAnonymousReadBudget({})).toEqual({
      requests: 120,
      queries: 180,
      bodiesPerAddress: 2,
      minimumFreeRatio: 0.15,
    });
    expect(
      readAnonymousReadBudget({
        MB_DEMO_REQUESTS_PER_MINUTE: "360",
        MB_DEMO_PAGE_READS: "3",
        MB_DEMO_QUERIES_PER_MINUTE: "240",
        MB_DEMO_MIN_FREE_DISK_PERCENT: "8",
      }),
    ).toEqual({
      requests: 360,
      queries: 240,
      bodiesPerAddress: 3,
      minimumFreeRatio: 0.08,
    });
    for (const value of ["", "4", "51", "7.5"])
      expect(() =>
        readAnonymousReadBudget({ MB_DEMO_MIN_FREE_DISK_PERCENT: value }),
      ).toThrow(
        "MB_DEMO_MIN_FREE_DISK_PERCENT must be an integer from 5 to 50",
      );
    expect(() => readAnonymousReadBudget({ MB_DEMO_PAGE_READS: "4" })).toThrow(
      "MB_DEMO_PAGE_READS must be an integer from 1 to 3",
    );
    for (const value of ["", "0", "-1", "3.5", "601"])
      expect(() =>
        readAnonymousReadBudget({ MB_DEMO_REQUESTS_PER_MINUTE: value }),
      ).toThrow("MB_DEMO_REQUESTS_PER_MINUTE");
    expect(() =>
      readAnonymousReadBudget({ MB_DEMO_QUERIES_PER_MINUTE: "301" }),
    ).toThrow("MB_DEMO_QUERIES_PER_MINUTE");
  });

  it("reads the alert preview allowance as a bounded multiple of the query limit", () => {
    expect(readAlertPreviewMultiple({})).toBe(8);
    expect(loadConfig(VALID).alertPreviewMultiple).toBe(8);
    expect(
      readAlertPreviewMultiple({ MB_ALERT_PREVIEW_QUERY_MULTIPLE: "2" }),
    ).toBe(2);
    for (const value of ["", "0", "-1", "1.5", "17"])
      expect(() =>
        readAlertPreviewMultiple({ MB_ALERT_PREVIEW_QUERY_MULTIPLE: value }),
      ).toThrow(
        "MB_ALERT_PREVIEW_QUERY_MULTIPLE must be an integer from 1 to 16",
      );
  });

  it("reads how many tokens a person's apps may ask for, within bounds", () => {
    expect(readAppTokensPerMinute({})).toBe(120);
    expect(readAppTokensPerMinute({ MB_APP_TOKENS_PER_MINUTE: "10" })).toBe(10);
    for (const value of ["", "0", "9", "-10", "60.5", "1201"])
      expect(() =>
        readAppTokensPerMinute({ MB_APP_TOKENS_PER_MINUTE: value }),
      ).toThrow("MB_APP_TOKENS_PER_MINUTE must be an integer from 10 to 1200");
  });

  it("reads how many tokens all guests of a demo may ask for, within bounds", () => {
    expect(readAppGuestTokensPerMinute({})).toBe(600);
    expect(
      readAppGuestTokensPerMinute({ MB_APP_GUEST_TOKENS_PER_MINUTE: "60" }),
    ).toBe(60);
    for (const value of ["", "0", "59", "-60", "60.5", "6001"])
      expect(() =>
        readAppGuestTokensPerMinute({ MB_APP_GUEST_TOKENS_PER_MINUTE: value }),
      ).toThrow(
        "MB_APP_GUEST_TOKENS_PER_MINUTE must be an integer from 60 to 6000",
      );
  });

  it("reads how many record reads a person's browser may make, within bounds", () => {
    expect(readRecordReadsPerMinute({})).toBe(600);
    expect(readRecordReadsPerMinute({ MB_RECORD_READS_PER_MINUTE: "60" })).toBe(
      60,
    );
    for (const value of ["", "0", "59", "-60", "60.5", "6001"])
      expect(() =>
        readRecordReadsPerMinute({ MB_RECORD_READS_PER_MINUTE: value }),
      ).toThrow(
        "MB_RECORD_READS_PER_MINUTE must be an integer from 60 to 6000",
      );
  });

  it("reads what an app's declared reads may take, within bounds", () => {
    expect(readAppReadsPerMinute({})).toBe(30);
    expect(readAppReadKeys({})).toBe(200);
    expect(readAppReadRows({})).toBe(1000);
    expect(readAppReadsPerMinute({ MB_APP_READS_PER_MINUTE: "600" })).toBe(600);
    expect(readAppReadKeys({ MB_APP_READ_KEYS: "1000" })).toBe(1000);
    expect(readAppReadRows({ MB_APP_READ_ROWS: "1" })).toBe(1);
    expect(readAssistantTools({ MB_ASSISTANT_TOOLS: "200" })).toBe(200);
    for (const value of ["0", "201", "all"])
      expect(() => readAssistantTools({ MB_ASSISTANT_TOOLS: value })).toThrow(
        "MB_ASSISTANT_TOOLS must be an integer from 1 to 200",
      );
    expect(readAppServerReadsPerMinute({})).toBe(1200);
    for (const value of ["119", "12001"])
      expect(() =>
        readAppServerReadsPerMinute({ MB_APP_SERVER_READS_PER_MINUTE: value }),
      ).toThrow(
        "MB_APP_SERVER_READS_PER_MINUTE must be an integer from 120 to 12000",
      );
    // One person's ten times may be half of it at most.
    for (const environment of [
      { MB_APP_SERVER_READS_PER_MINUTE: "599" },
      { MB_APP_READS_PER_MINUTE: "61" },
    ])
      expect(() => readAppServerReadsPerMinute(environment)).toThrow(
        "twenty times MB_APP_READS_PER_MINUTE",
      );
    expect(
      readAppServerReadsPerMinute({
        MB_APP_READS_PER_MINUTE: "600",
        MB_APP_SERVER_READS_PER_MINUTE: "12000",
      }),
    ).toBe(12000);
    for (const value of ["", "0", "-1", "1.5", "1001"]) {
      expect(() => readAppReadKeys({ MB_APP_READ_KEYS: value })).toThrow(
        "MB_APP_READ_KEYS must be an integer from 1 to 1000",
      );
      expect(() => readAppReadRows({ MB_APP_READ_ROWS: value })).toThrow(
        "MB_APP_READ_ROWS must be an integer from 1 to 1000",
      );
    }
    expect(() =>
      readAppReadsPerMinute({ MB_APP_READS_PER_MINUTE: "601" }),
    ).toThrow("MB_APP_READS_PER_MINUTE must be an integer from 1 to 600");
  });

  it("reads what an app's work may take, within bounds", () => {
    expect(readAppWorkPerMinute({})).toBe(600);
    expect(readAppOpenWork({})).toBe(10_000);
    expect(readAppWorkPerMinute({ MB_APP_WORK_PER_MINUTE: "6000" })).toBe(6000);
    expect(readAppOpenWork({ MB_APP_OPEN_WORK: "1" })).toBe(1);
    for (const value of ["", "0", "59", "-60", "60.5", "6001"])
      expect(() =>
        readAppWorkPerMinute({ MB_APP_WORK_PER_MINUTE: value }),
      ).toThrow("MB_APP_WORK_PER_MINUTE must be an integer from 60 to 6000");
    for (const value of ["", "0", "-1", "1.5", "100001"])
      expect(() => readAppOpenWork({ MB_APP_OPEN_WORK: value })).toThrow(
        "MB_APP_OPEN_WORK must be an integer from 1 to 100000",
      );
    expect(readAppMessagesPerDay({})).toBe(20);
    expect(readAppMessagesPerDay({ MB_APP_MESSAGES_PER_DAY: "200" })).toBe(200);
    for (const value of ["", "0", "-1", "1.5", "201"])
      expect(() =>
        readAppMessagesPerDay({ MB_APP_MESSAGES_PER_DAY: value }),
      ).toThrow("MB_APP_MESSAGES_PER_DAY must be an integer from 1 to 200");
    const total = (value: string) =>
      readAppMessagesPerDayTotal({ MB_APP_MESSAGES_PER_DAY_TOTAL: value });
    expect(readAppMessagesPerDayTotal({})).toBe(2000);
    expect(total("20000")).toBe(20_000);
    for (const value of ["", "0", "-1", "1.5", "20001"])
      expect(() => total(value)).toThrow(
        "MB_APP_MESSAGES_PER_DAY_TOTAL must be an integer from 1 to 20000",
      );
  });

  it("defaults the anonymous disk to root and accepts another location", () => {
    expect(loadConfig(VALID).anonymousDiskPath).toBe("/");
    expect(
      loadConfig({
        ...VALID,
        PUBLIC_BASE_URL: "http://127.0.0.1",
        NODE_ENV: "development",
        ANONYMOUS_DISK_PATH: "/roomy",
      }).anonymousDiskPath,
    ).toBe("/roomy");
  });
  it.each([undefined, "production"])(
    "refuses alternate disks in mode %s",
    (mode) => {
      expect(() =>
        loadConfig({
          ...VALID,
          PUBLIC_BASE_URL: "http://127.0.0.1",
          NODE_ENV: mode,
          TRUSTED_PROXIES: "127.0.0.1/32",
          ANONYMOUS_DISK_PATH: "/tmp",
        }),
      ).toThrow("ANONYMOUS_DISK_PATH");
    },
  );
  it.each([
    ["/tmp", VALID.PUBLIC_BASE_URL],
    ["/tmp", "https://localhost.evil.example"],
    ["/tmp", "https://127.0.0.1.evil.example"],
    ["/tmp", "https://127.0.0.1@evil.example"],
    ["roomy", "http://127.0.0.1"],
    ["", "http://127.0.0.1"],
  ])("refuses disk path %s at %s", (path, origin) => {
    expect(() =>
      loadConfig({
        ...VALID,
        PUBLIC_BASE_URL: origin,
        NODE_ENV: "development",
        ANONYMOUS_DISK_PATH: path,
      }),
    ).toThrow("ANONYMOUS_DISK_PATH");
  });
  it("requires a full evidence SHA and an optional fixed monitoring origin", () => {
    expect(() => loadConfig({ ...VALID, GIT_SHA: "abcdef0" })).toThrow(
      "GIT_SHA",
    );
    for (const length of [40, 64])
      expect(
        loadConfig({ ...VALID, GIT_SHA: "a".repeat(length) }).gitSha,
      ).toHaveLength(length);
    expect(
      loadConfig({ ...VALID, GIT_SHA: "a".repeat(40) }).victoriaMetricsUrl,
    ).toBeNull();
    for (const url of [
      "http://vm:8428/path",
      "http://user:password@vm:8428",
      "http://vm:8428/?query=1",
      "file:///tmp/vm",
    ])
      expect(() =>
        loadConfig({
          ...VALID,
          GIT_SHA: "a".repeat(40),
          VICTORIAMETRICS_URL: url,
        }),
      ).toThrow("VICTORIAMETRICS_URL");
    expect(
      loadConfig({
        ...VALID,
        GIT_SHA: "a".repeat(40),
        VICTORIAMETRICS_URL: "http://vm:8428",
      }).victoriaMetricsUrl?.origin,
    ).toBe("http://vm:8428");
  });
  it("reads the external check URL the image bakes from stack.yml", () => {
    expect(loadConfig(VALID).externalCheckUrl).toBeNull();
    expect(
      loadConfig({ ...VALID, MB_EXTERNAL_CHECK_URL: "" }).externalCheckUrl,
    ).toBeNull();
  });
  const externalUrls = z
    .object({
      accepted: z.array(z.string()),
      refused: z.array(z.string()),
    })
    .parse(
      JSON.parse(
        readFileSync(
          new URL(
            "../../cli/tests/project/external_check_url_cases.json",
            import.meta.url,
          ),
          "utf8",
        ),
      ),
    );
  it.each(externalUrls.accepted)("records external status page %j", (url) => {
    expect(
      loadConfig({ ...VALID, MB_EXTERNAL_CHECK_URL: url }).externalCheckUrl,
    ).toBe(url);
  });
  it.each(externalUrls.refused)(
    "refuses external status page %j without echoing it",
    (url) => {
      expect(() =>
        loadConfig({ ...VALID, MB_EXTERNAL_CHECK_URL: url }),
      ).toThrow(
        /^MB_EXTERNAL_CHECK_URL must be an https status-page URL without credentials, query or fragment$/,
      );
    },
  );
  it("reads a well-formed environment, with PORT defaulting to 3000", () => {
    const config = loadConfig(VALID);
    expect(config).toEqual({
      anonymous: null,
      anonymousReadBudget: {
        bodiesPerAddress: 2,
        requests: 120,
        queries: 180,
        minimumFreeRatio: 0.15,
      },
      alertPreviewMultiple: 8,
      appTokensPerMinute: 120,
      appGuestTokensPerMinute: 600,
      appMessagesPerDay: 20,
      appMessagesPerDayTotal: 2_000,
      recordReadsPerMinute: 600,
      appReadsPerMinute: 30,
      appServerReadsPerMinute: 1200,
      appWorkPerMinute: 600,
      appOpenWork: 10_000,
      appReadKeys: 200,
      assistantTools: 40,
      assistantRequests: 20,
      assistantsRunAtOnce: false,
      appReadRows: 1000,
      anonymousDiskPath: "/",
      docsDir: undefined,
      databaseUrl: VALID.DATABASE_URL,
      publicBaseUrl: new URL("https://metrics.example.com"),
      gitSha: VALID.GIT_SHA,
      victoriaMetricsUrl: null,
      externalCheckUrl: null,
      logLevel: "info",
      port: 3000,
      authSecret: VALID.AUTH_SECRET,
      devSignIn: false,
      developing: false,
      trustedProxies: [],
      projectRoot: VALID.PROJECT_ROOT,
      access: accessWith(),
      signInProviders: {},
      search: null,
    });
    expect(
      loadConfig({ ...VALID, TRUSTED_PROXIES: " 127.0.0.1, 10.0.0.0/8 ,::1" })
        .trustedProxies,
    ).toEqual(["127.0.0.1", "10.0.0.0/8", "::1"]);
    expect(loadConfig({ ...VALID, PORT: "8080" }).port).toBe(8080);
  });

  it.each([
    "DATABASE_URL",
    "PUBLIC_BASE_URL",
    "GIT_SHA",
    "LOG_LEVEL",
    "AUTH_SECRET",
    "PROJECT_ROOT",
  ])("names %s when it is missing or empty", (name) => {
    expect(() => loadConfig({ ...VALID, [name]: undefined })).toThrow(
      `${name} is not set`,
    );
    expect(() => loadConfig({ ...VALID, [name]: "" })).toThrow(
      `${name} is not set`,
    );
  });

  it.each([
    ["DATABASE_URL", "not a url", "DATABASE_URL is not a URL"],
    [
      "DATABASE_URL",
      "mysql://api_rw@db/metrics_book",
      "DATABASE_URL must be a postgres:// or postgresql:// URL",
    ],
    ["PUBLIC_BASE_URL", "metrics.example.com", "PUBLIC_BASE_URL is not a URL"],
    [
      "PUBLIC_BASE_URL",
      "ftp://metrics.example.com",
      "PUBLIC_BASE_URL must be a http:// or https:// URL",
    ],
    ["GIT_SHA", "main", "GIT_SHA must be a commit sha"],
    [
      "LOG_LEVEL",
      "verbose",
      "LOG_LEVEL must be one of debug, info, warn, error",
    ],
    ["PORT", "80a", "PORT must be a whole number from 1 to 65535"],
    ["PORT", "70000", "PORT must be a whole number from 1 to 65535"],
    ["AUTH_SECRET", "a".repeat(62), SECRET_MESSAGE],
    ["AUTH_SECRET", "A".repeat(42), SECRET_MESSAGE],
    ["AUTH_SECRET", "a+".repeat(32), SECRET_MESSAGE],
    ["TRUSTED_PROXIES", "10.0.0.1,proxy", ": proxy is neither"],
    ["TRUSTED_PROXIES", "10.0.0.0/33", ": 10.0.0.0/33 is neither"],
    ["TRUSTED_PROXIES", "10.0.0.1, 0.0.0.0/0", ": 0.0.0.0/0 would believe"],
    ["TRUSTED_PROXIES", "::/0", ": ::/0 would believe any client's"],
    ["TRUSTED_PROXIES", "10.0.0.0/00", ": 10.0.0.0/00 would believe"],
    ["TRUSTED_PROXIES", "fe80::1%eth0", ": fe80::1%eth0 is neither"],
    [
      "TRUSTED_PROXIES",
      "::ffff:10.0.0.0/104",
      ": ::ffff:10.0.0.0/104 is neither",
    ],
    ["BETTER_AUTH_SECRET", "x", "BETTER_AUTH_SECRET must not be set"],
    ["BETTER_AUTH_URL", "", "BETTER_AUTH_URL must not be set"],
    ["ALLOW_DEV_SIGN_IN", "true", "ALLOW_DEV_SIGN_IN must be 1, 0 or unset"],
    ["GOOGLE_CLIENT_SECRET", "", "GOOGLE_CLIENT_SECRET is not set, though"],
    ["MICROSOFT_CLIENT_ID", "", "MICROSOFT_CLIENT_ID is not set, though"],
    ["MICROSOFT_TENANT_ID", undefined, "MICROSOFT_TENANT_ID is not set"],
    ["MICROSOFT_TENANT_ID", "common", "must be the organisation's tenant id"],
    ["MICROSOFT_TENANT_ID", "organizations", "a GUID"],
    ["MICROSOFT_TENANT_ID", "acme.onmicrosoft.com", "a GUID"],
    ["OIDC_PROVIDER_ID", undefined, "OIDC_PROVIDER_ID is not set"],
    [
      "OIDC_PROVIDER_ID",
      "google",
      "and not google, microsoft, dev or password",
    ],
    ["OIDC_PROVIDER_ID", "dev", "and not google, microsoft, dev or password"],
    [
      "OIDC_PROVIDER_ID",
      "password",
      "and not google, microsoft, dev or password",
    ],
    ["OIDC_PROVIDER_ID", "Okta SSO", "a lowercase name like okta"],
    ["OIDC_ISSUER", undefined, "OIDC_ISSUER is not set"],
    ["OIDC_ISSUER", "http://okta.example", "unless its host is loopback"],
  ])("names %s when it is %j", (name, value, message) => {
    expect(() => loadConfig({ ...VALID, ...PROVIDERS, [name]: value })).toThrow(
      message,
    );
  });

  it("turns on each provider whose client is set, and only those", () => {
    expect(loadConfig({ ...VALID, ...PROVIDERS }).signInProviders).toEqual({
      google: { clientId: "google-client", clientSecret: "google-secret" },
      microsoft: {
        clientId: "microsoft-client",
        clientSecret: "microsoft-secret",
        tenantId: TENANT,
      },
      oidc: {
        id: "okta",
        issuer: new URL(PROVIDERS.OIDC_ISSUER),
        clientId: "oidc-client",
        clientSecret: "oidc-secret",
      },
    });
    const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = PROVIDERS;
    expect(
      loadConfig({ ...VALID, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET })
        .signInProviders,
    ).toEqual({
      google: {
        clientId: GOOGLE_CLIENT_ID,
        clientSecret: GOOGLE_CLIENT_SECRET,
      },
    });
  });

  it("refuses to start with the loader's sentence when an access file is invalid or missing", () => {
    const project = projectWith(RULE);
    writeFileSync(
      join(project, "access/assignments.yml"),
      "- roles: [admin]\n  team: x\n",
    );
    expect(() => loadConfig({ ...VALID, PROJECT_ROOT: project })).toThrow(
      /^project\.assignments_retired:/,
    );
    expect(() =>
      loadConfig({ ...VALID, PROJECT_ROOT: join(project, "missing") }),
    ).toThrow("access/service_accounts.yml: not found in");
  });

  it("reads access/apps.yml, and refuses to start when an app names the stack's own origin", () => {
    const project = projectWith(RULE);
    const declare = (redirect: string) => {
      writeFileSync(
        join(project, "access/apps.yml"),
        `apps:\n  - name: portal\n    redirect_uris: [${redirect}]\n    scopes: [metrics:read]\n`,
      );
    };
    declare("https://portal.example.com/callback");
    expect(
      loadConfig({ ...VALID, PROJECT_ROOT: project }).access.apps.get("portal")
        ?.redirect_uris,
    ).toEqual(["https://portal.example.com/callback"]);
    declare("https://metrics.example.com/callback");
    expect(() => loadConfig({ ...VALID, PROJECT_ROOT: project })).toThrow(
      /\(apps\.own_origin\)/u,
    );
    // Two apps of one name are refused, not folded into one.
    writeFileSync(
      join(project, "access/apps.yml"),
      "apps:\n" +
        "  - {name: portal, redirect_uris: [https://a.example.com/cb], scopes: [metrics:read]}\n" +
        "  - {name: portal, redirect_uris: [https://b.example.com/cb], scopes: [metrics:read]}\n",
    );
    expect(() => loadConfig({ ...VALID, PROJECT_ROOT: project })).toThrow(
      /\(apps\.name_repeated\)/u,
    );
  });

  it("refuses to start with an app on plain http loopback when PUBLIC_BASE_URL is https, and starts when it is http", () => {
    const project = projectWith(RULE);
    for (const [key, value] of [
      ["redirect_uris", "http://localhost:5173/auth/callback"],
      ["redirect_uris", "http://127.0.0.1:8080/callback"],
      ["origins", "http://localhost:5173"],
    ] as const) {
      writeFileSync(
        join(project, "access/apps.yml"),
        "apps:\n  - name: portal\n" +
          (key === "origins"
            ? `    redirect_uris: [https://portal.example.com/cb]\n    origins: [${value}]\n`
            : `    redirect_uris: [${value}]\n`) +
          "    scopes: [metrics:read]\n",
      );
      expect(
        () => loadConfig({ ...VALID, PROJECT_ROOT: project }),
        value,
      ).toThrow(/PUBLIC_BASE_URL is https.*\(apps\.not_https\)/u);
      expect(
        loadConfig({
          ...VALID,
          PUBLIC_BASE_URL: "http://127.0.0.1",
          PROJECT_ROOT: project,
        }).access.apps.has("portal"),
        value,
      ).toBe(true);
    }
  });

  it("takes a secret of 32 bytes as hex or as base64url", () => {
    const base64url = Buffer.alloc(32, 255).toString("base64url");
    expect(base64url).toMatch(/^_+8$/);
    for (const secret of ["0f".repeat(32), base64url])
      expect(loadConfig({ ...VALID, AUTH_SECRET: secret }).authSecret).toBe(
        secret,
      );
  });

  it("requires TRUSTED_PROXIES in production alone", () => {
    for (const unset of [undefined, "", " "])
      expect(() =>
        loadConfig({
          ...VALID,
          NODE_ENV: "production",
          TRUSTED_PROXIES: unset,
        }),
      ).toThrow(
        "TRUSTED_PROXIES is not set: in production it must name the reverse proxy's address",
      );
    for (const mode of ["development", "test", undefined])
      expect(loadConfig({ ...VALID, NODE_ENV: mode }).trustedProxies).toEqual(
        [],
      );
  });

  it("refuses plain http in production unless the host is loopback", () => {
    const production = {
      ...VALID,
      NODE_ENV: "production",
      TRUSTED_PROXIES: "127.0.0.1",
    };
    expect(() =>
      loadConfig({
        ...production,
        PUBLIC_BASE_URL: "http://metrics.example.com",
      }),
    ).toThrow("PUBLIC_BASE_URL must be https://, unless its host is loopback");
    for (const url of [
      "https://metrics.example.com",
      "http://localhost:3000",
      "http://127.0.0.1:3000",
      "http://[::1]:3000",
    ])
      expect(
        loadConfig({ ...production, PUBLIC_BASE_URL: url }).publicBaseUrl,
      ).toEqual(new URL(url));
    // The audience of every OAuth token: https, or loopback while developing.
    for (const mode of ["development", "test", undefined])
      expect(() =>
        loadConfig({
          ...VALID,
          NODE_ENV: mode,
          PUBLIC_BASE_URL: "http://metrics.example.com",
        }),
      ).toThrow(
        "PUBLIC_BASE_URL must be https://, unless its host is loopback",
      );
  });
});

describe("the dev sign-in's three locks", () => {
  const LOCAL = "http://localhost:3000";
  it.each([
    ["development", "1", LOCAL, true],
    ["test", "1", "http://127.0.0.1:3000", true],
    ["production", "1", LOCAL, false],
    [undefined, "1", LOCAL, false],
    ["Development", "1", LOCAL, false],
    ["development", undefined, LOCAL, false],
    ["test", "", LOCAL, false],
    ["test", "0", LOCAL, false],
    ["test", "1", "https://metrics.example.com", false],
    ["development", "1", "https://localhost.example.com", false],
  ])(
    "with NODE_ENV %j, ALLOW_DEV_SIGN_IN %j and PUBLIC_BASE_URL %s, opens it: %j",
    (mode, flag, url, open) => {
      const config = loadConfig({
        ...VALID,
        NODE_ENV: mode,
        ALLOW_DEV_SIGN_IN: flag,
        PUBLIC_BASE_URL: url,
        TRUSTED_PROXIES: "127.0.0.1",
      });
      expect(config.devSignIn).toBe(open);
    },
  );
});

describe("what an assistant's change does", () => {
  const LOCAL = "http://localhost:3000";
  const read = (writes?: string, mode = "development", url = LOCAL) =>
    readAssistantsRunAtOnce(
      { NODE_ENV: mode, MB_ASSISTANT_WRITES: writes },
      new URL(url),
    );
  it("asks the person unless a development stack says otherwise", () => {
    for (const asks of [undefined, "", "ask"])
      for (const mode of ["development", "production"])
        expect(read(asks, mode)).toBe(false);
    expect(read("run")).toBe(true);
    expect(read("run", "test")).toBe(true);
  });
  it("does not start anywhere else with it, nor with another word", () => {
    expect(() => read("run", "production")).toThrow("development stack");
    expect(() => read("run", "staging")).toThrow("development stack");
    expect(() =>
      read("run", "development", "https://metrics.example.com"),
    ).toThrow("development stack");
    expect(() => read("true")).toThrow("ask, run or unset");
  });
  it("lets twenty requests wait for one person, or as many as the operator says", () => {
    expect(readAssistantRequests({})).toBe(20);
    expect(readAssistantRequests({ MB_ASSISTANT_REQUESTS: "200" })).toBe(200);
    for (const value of ["0", "201", "many"])
      expect(() =>
        readAssistantRequests({ MB_ASSISTANT_REQUESTS: value }),
      ).toThrow("MB_ASSISTANT_REQUESTS must be an integer from 1 to 200");
  });
});

describe("developing", () => {
  it.each([
    ["development", true],
    ["test", true],
    ["production", false],
    [undefined, false],
  ])("with NODE_ENV %j is %j", (mode, developing) => {
    expect(
      loadConfig({ ...VALID, NODE_ENV: mode, TRUSTED_PROXIES: "127.0.0.1" })
        .developing,
    ).toBe(developing);
  });
});

describe("service accounts with source ranges", () => {
  const project = projectWith(RULE);
  writeFileSync(
    join(project, "access/service_accounts.yml"),
    JSON.stringify([
      {
        name: "agent_readonly",
        owner: "data@example.com",
        roles: ["ops_reader"],
        attributes: {},
        credential_kinds: ["key_pair"],
        max_key_age_days: 90,
        source_cidrs: ["10.0.0.0/8"],
      },
    ]),
  );

  it("need TRUSTED_PROXIES, since the api reads no client address without it", () => {
    expect(() => loadConfig({ ...VALID, PROJECT_ROOT: project })).toThrow(
      /agent_readonly sets source_cidrs, but TRUSTED_PROXIES is empty/,
    );
    const config = loadConfig({
      ...VALID,
      PROJECT_ROOT: project,
      TRUSTED_PROXIES: "127.0.0.1",
    });
    expect(config.access.serviceAccounts.has("agent_readonly")).toBe(true);
  });
});

describe("readDatabaseUrl", () => {
  it("reads the variable it is given by name", () => {
    expect(
      readDatabaseUrl(
        {
          MIGRATOR_DATABASE_URL: "postgres://migrator@db/metrics_book",
          DATABASE_ALLOWED_HOSTS: "db",
        },
        "MIGRATOR_DATABASE_URL",
      ),
    ).toBe("postgres://migrator@db/metrics_book");
    expect(() => readDatabaseUrl({}, "MIGRATOR_DATABASE_URL")).toThrow(
      "MIGRATOR_DATABASE_URL is not set",
    );
  });
});

describe("the service addresses", () => {
  it.each([
    [readCerbosUrl, "CERBOS_URL", "http://cerbos:3592"],
    [readAnfraUrl, "ANFRA_URL", "http://anfra:7878"],
  ])("are read from their variable", (read, name, value) => {
    expect(read({ [name]: value }).href).toBe(`${value}/`);
    expect(() => read({})).toThrow(`${name} is not set`);
    expect(() => read({ [name]: "cerbos" })).toThrow(`${name} is not a URL`);
    expect(() => read({ [name]: "ftp://x" })).toThrow(
      `${name} must be a http:// or https:// URL`,
    );
  });

  it("reads the SPA's folder from SPA_DIR, with no folder of its own", () => {
    expect(readSpaDir({ SPA_DIR: "/app/apps/web/dist" })).toBe(
      "/app/apps/web/dist",
    );
    expect(() => readSpaDir({})).toThrow("SPA_DIR is not set");
    expect(() => readSpaDir({ SPA_DIR: "" })).toThrow("SPA_DIR is not set");
  });
});

it("reads search settings at startup and refuses an unpriced model", () => {
  const stack = z
    .object({
      search: z.object({
        provider: z.enum(["openai", "gemini"]),
        model: z.string(),
      }),
    })
    .parse(
      parse(
        readFileSync(join(CHECKOUT, "examples/ecommerce/stack.yml"), "utf8"),
      ),
    );
  expect(
    loadConfig({
      ...VALID,
      MB_SEARCH_PROVIDER: stack.search.provider,
      MB_SEARCH_MODEL: stack.search.model,
      OPENAI_API_KEY: "test-only",
    }).search,
  ).toEqual({
    provider: stack.search.provider,
    model: stack.search.model,
    apiKey: "test-only",
  });
  expect(() =>
    loadConfig({
      ...VALID,
      MB_SEARCH_PROVIDER: "openai",
      MB_SEARCH_MODEL: "unknown",
    }),
  ).toThrow("MB_SEARCH_MODEL");
});

it("leaves image-baked search settings alone in every shipped Compose file", () => {
  const compose = z.looseObject({
    services: z.object({
      api: z.object({
        environment: z.record(z.string(), z.unknown()),
      }),
    }),
  });
  for (const file of [
    "stack/compose.yml",
    "stack/dev/compose.dev.yml",
    "apps/cli/src/metrics_book/assets/compose.yml",
    "apps/cli/src/metrics_book/dev/shipped/dev/compose.dev.yml",
    "examples/ecommerce/compose.yml",
  ]) {
    const source = readFileSync(join(CHECKOUT, file), "utf8");
    const api = compose.parse(parse(source)).services.api;
    expect(api.environment, file).not.toHaveProperty("MB_SEARCH_PROVIDER");
    expect(api.environment, file).not.toHaveProperty("MB_SEARCH_MODEL");
  }
});
