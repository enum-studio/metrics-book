import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ModelManifest } from "./manifest";

const text = (manifest: Parameters<typeof ModelManifest>[0]["manifest"]) =>
  renderToStaticMarkup(<ModelManifest manifest={manifest} />).replace(
    /<[^>]+>/gu,
    " ",
  );

it("shows every fact the model declares", () => {
  const shown = text({
    access: "public",
    contract_enforced: true,
    version: "2",
    deprecation_date: "2027-03-01",
    grain: "One row per invoice",
    primary_key: ["invoice_id", "line"],
  });
  expect(shown).toMatch(/Access\s+Public/u);
  expect(shown).toMatch(/Contract enforced\s+Yes/u);
  expect(shown).toMatch(/Version\s+2/u);
  expect(shown).toMatch(/Deprecation date\s+1 Mar 2027/u);
  // The page opens with it, so it is not said twice.
  expect(shown).not.toContain("One row per invoice");
  expect(shown).toMatch(/Primary key\s+invoice_id\s*,\s*line/u);
});

it("leaves out the facts the model does not declare", () => {
  const shown = text({
    access: null,
    contract_enforced: false,
    version: null,
    deprecation_date: null,
    grain: null,
    primary_key: [],
  });
  expect(shown).toMatch(/Contract enforced\s+No/u);
  for (const name of [
    "Access",
    "Version",
    "Deprecation",
    "Grain",
    "Primary key",
  ])
    expect(shown).not.toContain(name);
});

it("renders nothing without a manifest", () => {
  expect(text(undefined).trim()).toBe("");
});

it("leaves out the primary key when it is null", () => {
  expect(
    text({
      access: null,
      contract_enforced: false,
      version: null,
      deprecation_date: null,
      grain: null,
      primary_key: null,
    }),
  ).not.toContain("Primary key");
});
