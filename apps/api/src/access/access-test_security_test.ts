import { expect, it } from "vitest";
import {
  testPersonAccess,
  rolesForPerson,
  type ProjectAccess,
} from "./project-access.js";
const access: ProjectAccess = {
  serviceAccounts: new Map(),
  apps: new Map(),
  assignments: [
    {
      email: "Person@example.com",
      roles: ["viewer"],
      attributes: { markets: ["DK"] },
    },
    {
      domain: "example.com",
      provider: "google",
      roles: ["analyst"],
      attributes: { markets: ["SE"] },
    },
    { idp_group: "finance", provider: "google", roles: ["finance"] },
  ],
};
it("explains ordered conditional matches without claiming an address proves identity", () => {
  const tested = testPersonAccess(access, "person@example.com");
  expect(tested.definite).toBe(false);
  expect(
    tested.rules.map(({ rule, outcome, requires }) => ({
      rule,
      outcome,
      requires,
    })),
  ).toEqual([
    { rule: 0, outcome: "conditional", requires: ["email_verified"] },
    {
      rule: 1,
      outcome: "conditional",
      requires: ["provider:google", "domain_verified"],
    },
    {
      rule: 2,
      outcome: "conditional",
      requires: ["provider:google", "idp_group:finance"],
    },
  ]);
  expect(
    testPersonAccess({ ...access, assignments: [] }, "nobody@example.com")
      .definite,
  ).toBe(true);
  expect(
    testPersonAccess(access, "other@elsewhere.com").rules[0]?.outcome,
  ).toBe("no_match");
});
for (const provider of ["google", "oidc", "unknown"])
  for (const emailVerified of [false, true])
    for (const domainVerified of [false, true])
      for (const groups of [[], ["finance"]])
        it(`agrees with full sign-in: ${provider}, email ${String(emailVerified)}, domain ${String(domainVerified)}, groups ${groups.join()}`, () => {
          const person = {
            email: "person@example.com",
            provider,
            emailVerified,
            domainVerified,
            groups,
          };
          const satisfied = testPersonAccess(access, person.email).rules.filter(
            (rule) =>
              rule.outcome === "matches" ||
              (rule.outcome === "conditional" &&
                rule.requires.every((requirement) =>
                  requirement === "email_verified"
                    ? emailVerified
                    : requirement === "domain_verified"
                      ? domainVerified
                      : requirement.startsWith("provider:")
                        ? provider === requirement.slice(9)
                        : groups.includes(requirement.slice(10)),
                )),
          );
          const roles = [
            ...new Set(satisfied.flatMap((rule) => rule.roles)),
          ].sort();
          const expected = [
            ...(emailVerified ? ["viewer"] : []),
            ...(provider === "google" && domainVerified ? ["analyst"] : []),
            ...(provider === "google" && groups.length ? ["finance"] : []),
          ].sort();
          const actual = rolesForPerson(access, person);
          expect(roles).toEqual(expected);
          expect(actual?.roles ?? []).toEqual(roles);
          if (satisfied.length === 0) expect(actual).toBeNull();
          if (actual)
            expect(actual.attributes).toEqual({
              ...(emailVerified || (provider === "google" && domainVerified)
                ? {
                    markets: [
                      ...(emailVerified ? ["DK"] : []),
                      ...(provider === "google" && domainVerified
                        ? ["SE"]
                        : []),
                    ],
                  }
                : {}),
            });
          else expect(satisfied).toHaveLength(0);
        });

it("fails closed for rules with no matcher and groups with no provider", () => {
  // @ts-expect-error The loader refuses a rule without a matcher; evaluation must also fail closed.
  const noMatcher: import("./project-access.js").AssignmentRule = {
    provider: "google",
    roles: ["admin"],
  };
  // @ts-expect-error A group without its asserting provider is not a valid assignment.
  const noProvider: import("./project-access.js").AssignmentRule = {
    idp_group: "finance",
    roles: ["admin"],
  };
  for (const rule of [noMatcher, noProvider]) {
    const invalid = { ...access, assignments: [rule] };
    const person = {
      email: "person@example.com",
      provider: "google",
      emailVerified: true,
      domainVerified: true,
      groups: ["finance", "undefined"],
    };
    expect(rolesForPerson(invalid, person)).toBeNull();
    expect(testPersonAccess(invalid, person.email).rules[0]?.outcome).toBe(
      "no_match",
    );
  }
});

it("explains that Unicode case-folding aliases cannot prove a verified address", () => {
  const tested = testPersonAccess(access, "Kate@example.com");
  expect(tested.definite).toBe(false);
  expect(tested.summary).toContain("cannot be verified");
  expect(tested.summary).not.toContain("With verified email/domain");
});
