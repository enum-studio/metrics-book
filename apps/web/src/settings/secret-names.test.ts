import { expect, it } from "vitest";
import { alikeSecrets, secretTitle } from "./secret-names";

it.each([
  ["SOURCES__SHOP__ACCESS_TOKEN", "Shop access token"],
  ["SOURCES__SHOP__SE__CREDENTIALS", "Shop SE credentials"],
  ["DESTINATION__POSTGRES__CREDENTIALS__PASSWORD", "Postgres password"],
  ["DBT_ENV_SECRET_PACKAGE_TOKEN", "Package token"],
  ["OPENAI_API_KEY", "OpenAI API key"],
  ["SOURCES__", "SOURCES__"],
])("reads %s as %s", (name, title) => {
  expect(secretTitle(name)).toBe(title);
});

const parts = (names: string[]) =>
  Object.fromEntries(
    [...alikeSecrets(names)].map(([name, { part, rest }]) => [
      name,
      `${part} / ${rest}`,
    ]),
  );

it("finds the market wherever a name holds it", () => {
  for (const [before, after, rest] of [
    ["SOURCES__SHOP__", "__PASSWORD", "Shop password"],
    ["SOURCES__SHOP_", "__PASSWORD", "Shop password"],
    ["SOURCES__SHOP__", "_PASSWORD", "Shop password"],
    ["SOURCES__SHOP__PASSWORD_", "", "Shop password"],
  ] as const)
    expect(
      Object.values(
        parts(["SE", "UAE", "SAUDI_ARABIA"].map((m) => before + m + after)),
      ),
    ).toEqual([`SE / ${rest}`, `UAE / ${rest}`, `Saudi Arabia / ${rest}`]);
});

it("splits a login of several fields by market, not by field", () => {
  const names = ["SE", "DK", "NO"].flatMap((market) =>
    ["HOST", "USERNAME", "PASSWORD", "DATABASE"].map(
      (field) => `SOURCES__SHOP__${market}__${field}`,
    ),
  );
  expect(parts(names)).toMatchObject({
    SOURCES__SHOP__DK__HOST: "DK / Shop host",
    SOURCES__SHOP__DK__PASSWORD: "DK / Shop password",
  });
});

it("leaves two of a kind, the fields of one login and other sources alone", () => {
  expect(
    parts([
      "SOURCES__SHOP__SE__PASSWORD",
      "SOURCES__SHOP__DK__PASSWORD",
      "SOURCES__SHOP__ACCESS_TOKEN",
      "SOURCES__SHOP__REFRESH_TOKEN",
      "SOURCES__SHOP__CLIENT_SECRET",
      "SOURCES__ADS__ACCESS_TOKEN",
      "SOURCES__CRM__ACCESS_TOKEN",
    ]),
  ).toEqual({});
});
