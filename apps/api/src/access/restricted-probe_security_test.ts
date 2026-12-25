import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cerbosUrl } from "../../test/database.js";
import {
  type PolicyCerbos,
  startPolicyCerbos,
} from "../../test/policy-cerbos.js";
import {
  type Authorizer,
  AuthorizerUnavailable,
  createAuthorizer,
} from "./authorize.js";
import {
  assertRestrictedClosed,
  PoliciesOutdated,
  PROBE_DATASET,
} from "./restricted-probe.js";

// A policy Cerbos of its own has to start.
vi.setConfig({ testTimeout: 60_000 });

const SHIPPED = resolve(
  "../cli/src/metrics_book/assets/project/access/policies",
);
// dataset_readers.yaml as it was before domains decided access: viewer read
// every tagged dataset unless a tag said sensitive or restricted.
const OUTDATED_READERS = `apiVersion: api.cerbos.dev/v1
derivedRoles:
  name: dataset_readers
  definitions:
    - name: open_reader
      parentRoles: [viewer]
      condition:
        match:
          all:
            of:
              - expr: type(R.attr.tags) == list && size(R.attr.tags) > 0
              - none:
                  of:
                    - expr: >-
                        R.attr.tags.exists(tag,
                        !tag.matches("^[ -~]*$")
                        || tag.lowerAscii().contains("sensitiv")
                        || tag.lowerAscii().contains("restricted"))
    - name: domain_reader
      parentRoles: ["*"]
      condition:
        match:
          all:
            of:
              - expr: has(R.attr.tags)
              - expr: type(R.attr.tags) == list && size(R.attr.tags) > 0
              - expr: >-
                  R.attr.tags.exists(tag, tag.startsWith("domain:")
                  && size(tag) > 7 && tag.substring(7) + "_viewer" in P.roles)
`;

const quiet = () => undefined;

describe("the start-up probe of a restricted domain", () => {
  let outdated: PolicyCerbos | undefined;
  let directory = "";
  beforeAll(() => {
    const state = resolve("../../.metrics_book/state");
    mkdirSync(state, { recursive: true });
    directory = mkdtempSync(join(state, "outdated-policies-"));
    const policies = join(directory, "policies");
    cpSync(SHIPPED, policies, { recursive: true });
    writeFileSync(join(policies, "dataset_readers.yaml"), OUTDATED_READERS);
    outdated = startPolicyCerbos({ policies });
  }, 120_000);
  afterAll(() => {
    outdated?.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("passes on the shipped policies, for viewer and the anonymous roles", async () => {
    const authorizer = createAuthorizer(cerbosUrl());

    await expect(
      assertRestrictedClosed(authorizer, ["viewer"], quiet),
    ).resolves.toBeUndefined();
    await expect(
      assertRestrictedClosed(authorizer, null, quiet),
    ).resolves.toBeUndefined();
    // The probe is a real restricted dataset: its own domain's reader opens it.
    const [opened] = await authorizer.authorize(
      {
        kind: "person",
        id: "probe-reader",
        roles: ["mb_start_probe_viewer"],
        attributes: {},
        via: "api",
        client_id: null,
      },
      "query",
      [PROBE_DATASET],
    );
    expect(opened).toBe(true);
  });

  it("stops the start on a Cerbos image with policies older than the api", async () => {
    if (outdated === undefined)
      throw new Error("the policy Cerbos did not start");
    const authorizer = createAuthorizer(outdated.url);

    const refused = assertRestrictedClosed(authorizer, null, quiet);

    await expect(refused).rejects.toBeInstanceOf(PoliciesOutdated);
    await expect(refused).rejects.toThrow(
      /^domains\.policies_outdated: Cerbos lets viewer read a dataset in a restricted domain/,
    );
  });

  it("stops the start when the anonymous roles read a restricted domain", async () => {
    const viewerDenied: Authorizer = {
      hasAdminPermission: () => Promise.resolve(false),
      authorize: (principal) =>
        Promise.resolve([principal.kind === "anonymous"]),
    };

    await expect(
      assertRestrictedClosed(viewerDenied, ["demo"], quiet),
    ).rejects.toThrow(/Cerbos lets the anonymous roles \(demo\) read/);
    await expect(
      assertRestrictedClosed(viewerDenied, null, quiet),
    ).resolves.toBeUndefined();
  });

  it("stops the start when Cerbos cannot decide", async () => {
    const down: Authorizer = {
      hasAdminPermission: () => Promise.resolve(false),
      authorize: () => Promise.reject(new AuthorizerUnavailable()),
    };

    await expect(
      assertRestrictedClosed(down, null, quiet, 1_200),
    ).rejects.toBeInstanceOf(AuthorizerUnavailable);
  });

  it("asks a Cerbos that cannot decide yet again, and holds it to its answer", async () => {
    const late = (answer: boolean) => {
      let asked = 0;
      const authorizer: Authorizer = {
        hasAdminPermission: () => Promise.resolve(false),
        authorize: () => {
          asked += 1;
          return asked < 3
            ? Promise.reject(new AuthorizerUnavailable())
            : Promise.resolve([answer]);
        },
      };
      return { authorizer, asked: () => asked };
    };
    const denies = late(false);
    const allows = late(true);
    const waiting = vi.fn();

    await expect(
      assertRestrictedClosed(denies.authorizer, null, waiting),
    ).resolves.toBeUndefined();
    await expect(
      assertRestrictedClosed(allows.authorizer, null, quiet),
    ).rejects.toBeInstanceOf(PoliciesOutdated);
    expect([denies.asked(), allows.asked()]).toEqual([3, 3]);
    expect(waiting).toHaveBeenCalledTimes(2);
  });

  it("stops at once on an error that is not Cerbos failing to decide", async () => {
    const authorize = vi.fn(() => Promise.reject(new Error("a fault")));

    await expect(
      assertRestrictedClosed(
        { hasAdminPermission: () => Promise.resolve(false), authorize },
        null,
        quiet,
      ),
    ).rejects.toThrow("a fault");
    expect(authorize).toHaveBeenCalledTimes(1);
  });
});
