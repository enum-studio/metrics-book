import { expect, it } from "vitest";
import { alikeSecrets, secretTitle, userTitle } from "./secret-names";

it.each([
  ["SOURCES__SHOP__ACCESS_TOKEN", "Shop access token"],
  ["SOURCES__SHOP__SE__CREDENTIALS", "Shop SE credentials"],
  ["DESTINATION__POSTGRES__CREDENTIALS__PASSWORD", "Postgres password"],
  ["DBT_ENV_SECRET_PACKAGE_TOKEN", "Package token"],
  ["OPENAI_API_KEY", "OpenAI API key"],
  ["PGPASSWORD", "Postgres password"],
  [
    "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON",
    "Warehouse BigQuery credentials JSON",
  ],
  ["SOURCES__", "SOURCES__"],
])("reads %s as %s", (name, title) => {
  expect(secretTitle(name)).toBe(title);
});

it("reads a name that holds a small word as one", () => {
  expect(userTitle("segments_to_crm")).toBe("Segments to CRM");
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
    ["SOURCES__ORDER_SERVICE__", "__PASSWORD", "Order service password"],
    ["SOURCES__SHOP__", "_STORE_PASSWORD", "Shop store password"],
  ] as const)
    expect(
      Object.values(
        parts(
          ["SE", "SAUDI_ARABIA", "UNITED_ARAB_EMIRATES"].map(
            (m) => before + m + after,
          ),
        ),
      ),
    ).toEqual([
      `SE / ${rest}`,
      `Saudi Arabia / ${rest}`,
      `United Arab Emirates / ${rest}`,
    ]);
});

it("keeps two sources that share a first word apart", () => {
  const names = ["ORDER_SERVICE", "ORDER_HISTORY"].flatMap((source) =>
    ["SE", "DK", "SAUDI_ARABIA"].map(
      (market) => `SOURCES__${source}__${market}__PASSWORD`,
    ),
  );
  expect(
    Object.values(parts([...names, "SOURCES__ORDER_ARCHIVE__PASSWORD"])),
  ).toEqual([
    "SE / Order service password",
    "DK / Order service password",
    "Saudi Arabia / Order service password",
    "SE / Order history password",
    "DK / Order history password",
    "Saudi Arabia / Order history password",
  ]);
});

it("splits a login of several fields by market, not by field", () => {
  const names = ["SE", "DK", "NO"].flatMap((market) =>
    ["HOST", "EMAIL", "PASSWORD", "SCHEMA"].map(
      (field) => `SOURCES__SHOP__${market}__${field}`,
    ),
  );
  expect(parts(names)).toMatchObject({
    SOURCES__SHOP__DK__EMAIL: "DK / Shop email",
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
      // Fields no list of field names holds.
      "SOURCES__LAKE__CREDENTIALS__REGION",
      "SOURCES__LAKE__CREDENTIALS__BUCKET",
      "SOURCES__LAKE__CREDENTIALS__ENDPOINT",
    ]),
  ).toEqual({});
});
