import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { mountReport } from "../../../reports/host";
import { pageFilters } from "../../filters";
import { blockDefinition } from ".";
import { blockPlugin, scriptInputs } from "./bridge";

const filters = pageFilters(
  [],
  {},
  { today: "2026-12-15", weekStarts: "monday" },
);
/** The block as the catalog carries it, its settings as pairs. */
const plugin = (settings: Record<string, unknown>) =>
  blockPlugin(
    {
      filters,
      parameter: null,
      width: "full",
      inputs: scriptInputs({
        script: "split_change",
        datasets: ["sales"],
        settings: Object.entries(settings).map(([name, value]) => ({
          name,
          value,
        })),
      }),
    },
    [],
    [],
    ["sales"],
  );

/** Runs the frame's scripts in order, since jsdom does not load srcdoc. */
function drawn(settings: Record<string, unknown>): Document {
  const mount = mountReport(
    document.body,
    blockDefinition(
      "document.body.dataset.settings = JSON.stringify(Anfra.block.inputs.settings);",
    ),
    {},
    "light",
    "Drawing",
    false,
    DEFAULT_NUMBER_BRAND,
    { plugins: [plugin(settings)] },
  );
  const frame = mount.frame.contentDocument;
  if (!frame) throw new Error("Missing drawing frame");
  const source = new DOMParser().parseFromString(
    mount.frame.srcdoc,
    "text/html",
  );
  for (const entry of source.scripts) {
    const script = frame.createElement("script");
    for (const { name, value } of entry.attributes)
      script.setAttribute(name, value);
    script.textContent = entry.textContent;
    frame.body.append(script);
  }
  mount.unmount();
  return frame;
}

it("hands the script its settings from the catalog as data, and runs none of them", () => {
  const run = "document.body.dataset.owned = 'yes'";
  const settings = {
    rows: "dim_stores.region",
    floor: 30,
    share: true,
    columns: ["web", 2.5, false],
    tag: `</script><script>${run}</script>`,
    comment: `<!--<script>${run}//`,
    text: `"}); ${run}; ({"`,
    single: `'; ${run}; '`,
    template: "${" + run + "}`",
    lines: ` ${run} \n${run}\\`,
  };
  const { body } = drawn(settings);
  expect(JSON.parse(body.dataset.settings ?? "")).toEqual(settings);
  expect(body.dataset.owned).toBeUndefined();
});

it("never hands a script the questions written on its block", () => {
  const about = [[{ section: "question", text: "Why did takings fall?" }]];
  expect(scriptInputs({ script: "split", title: "Takings", about })).toEqual({
    script: "split",
    title: "Takings",
  });
});

it("refuses a dataset, page or action that only a setting names", async () => {
  const { host } = plugin({
    datasets: ["payroll"],
    link: "people/[member]",
    links: ["people/[member]"],
    actions: ["add_note"],
  });
  const guard = host?.middleware?.find(
    ({ name }) => name === "declared-datasets",
  );
  const context = { signal: new AbortController().signal } as never;
  const ask = (dataset: string) =>
    guard?.handle({ dataset }, context, () => Promise.resolve("answer"));
  expect(() => ask("payroll")).toThrow("not declared");
  await expect(ask("sales")).resolves.toBe("answer");
  const call = async (name: "action" | "open", request: unknown) => {
    const definition = host?.calls?.[name];
    if (typeof definition !== "object") throw new Error(`No ${name} call`);
    return await definition.handler(request, context);
  };
  for (const request of [{ key: "M-1", page: "people/[member]" }, "M-1"])
    await expect(call("open", request)).rejects.toThrow("declares no link");
  await expect(
    call("action", {
      name: "add_note",
      body: { entity_key: "M-1", fields: {} },
    }),
  ).rejects.toThrow("not declared");
});
