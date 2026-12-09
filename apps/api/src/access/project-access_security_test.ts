import { describe, expect, it } from "vitest";
import { type AssignmentRule, rolesForPerson } from "./project-access.js";

type Person = Parameters<typeof rolesForPerson>[1];

/** The roles the rules give a person with this address: verified, signed in through google, unless said. */
function rolesOf(
  rules: AssignmentRule[],
  email: string,
  person: Partial<Person> = {},
) {
  return rolesForPerson(
    { assignments: rules, serviceAccounts: new Map(), apps: new Map() },
    {
      email,
      emailVerified: true,
      domainVerified: true,
      groups: [],
      provider: "google",
      ...person,
    },
  );
}

const RULES = [
  { email: "Martin@Example.com", roles: ["admin"] },
  { domain: "example.com", roles: ["viewer"] },
];
const [EMAIL, DOMAIN] = RULES as [AssignmentRule, AssignmentRule];
const GROUP = { idp_group: "finance", provider: "okta", roles: ["analyst"] };
const FROM_OKTA = {
  emailVerified: false,
  domainVerified: false,
  provider: "okta",
};
const FINANCE = { groups: ["finance"] };

describe("rolesForPerson", () => {
  it("matches an email rule ignoring the case of either side", () => {
    expect(rolesOf(RULES, "mARTIN@example.COM")?.roles).toEqual([
      "admin",
      "viewer",
    ]);
  });

  it.each([
    "eve@evil-example.com",
    "eve@sub.example.com",
    "eve@example.com.evil.net",
    "example.com@evil.net",
    "eve@example.com@evil.net",
    "example.com",
  ])("does not let %s match the domain example.com", (email) => {
    expect(rolesOf(RULES, email)).toBeNull();
  });

  it("matches the domain after the last @ only", () => {
    expect(rolesOf(RULES, '"a@evil.net"@example.com')?.roles).toEqual([
      "viewer",
    ]);
  });

  it("does not fold a non-ASCII letter into the ASCII one it lowercases to", () => {
    // The Kelvin sign lowercases to k.
    const rules = [
      { email: "kim@example.org", roles: ["admin"] },
      { domain: "kompany.com", roles: ["viewer"] },
    ];
    expect(rolesOf(rules, "Kim@example.org")).toBeNull();
    expect(rolesOf(rules, "eve@Kompany.com")).toBeNull();
  });

  const NO_MATCHER = { roles: ["admin"] } as unknown as AssignmentRule;
  // The person is verified both ways and signed in through google unless said.
  it.each([
    [EMAIL, { domainVerified: false }, true],
    [EMAIL, { emailVerified: false }, false],
    [{ ...EMAIL, provider: "google" }, {}, true],
    [{ ...EMAIL, provider: "okta" }, {}, false],
    [DOMAIN, { emailVerified: false }, true],
    [DOMAIN, { domainVerified: false }, false],
    [{ ...DOMAIN, provider: "google" }, {}, true],
    [{ ...DOMAIN, provider: "okta" }, {}, false],
    [GROUP, { ...FROM_OKTA, ...FINANCE }, true],
    [GROUP, FINANCE, false],
    [NO_MATCHER, {}, false],
  ])("%j gives %j roles: %s", (rule, person, matches) => {
    const roles = rolesOf([rule], "martin@example.com", person);
    expect(roles !== null).toBe(matches);
  });

  it("gives an address ending in a rule's address nothing from it", () => {
    expect(rolesOf([EMAIL], "xmartin@example.com")).toBeNull();
  });

  it("matches a group its provider asserted, exactly", () => {
    const asserted = (groups: string[]) =>
      rolesOf([GROUP], "eve@evil.net", { ...FROM_OKTA, groups });
    expect(asserted(["finance"])?.roles).toEqual(["analyst"]);
    for (const groups of [["Finance"], ["finance-team"], [" finance "], []]) {
      expect(asserted(groups)).toBeNull();
    }
  });

  it("merges every matching rule: roles as a set, attributes sorted and unique", () => {
    const rules: AssignmentRule[] = [
      {
        domain: "example.com",
        roles: ["viewer", "analyst"],
        attributes: { m: ["SE", "NO"] },
      },
      {
        ...GROUP,
        roles: ["viewer"],
        attributes: { m: ["DK", "SE"], b: ["x"] },
      },
      { email: "someone.else@example.com", roles: ["admin"] },
    ];
    const person = { ...FINANCE, provider: "okta" };
    expect(rolesOf(rules, "martin@example.com", person)).toEqual({
      roles: ["analyst", "viewer"],
      attributes: { b: ["x"], m: ["DK", "NO", "SE"] },
    });
  });

  it("answers null when no rule matches", () => {
    expect(rolesOf([], "martin@example.com")).toBeNull();
  });

  it("keeps an attribute named __proto__ as data, not as a prototype", () => {
    const attributes = JSON.parse('{"__proto__": ["DK"]}') as Record<
      string,
      string[]
    >;
    const result = rolesOf(
      [{ domain: "example.com", roles: [], attributes }],
      "martin@example.com",
    );
    expect(Object.getPrototypeOf(result?.attributes)).toBe(Object.prototype);
    expect(Object.entries(result?.attributes ?? {})).toEqual([
      ["__proto__", ["DK"]],
    ]);
  });
});
