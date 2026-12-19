import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInThisContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";

const script = readFileSync(
  fileURLToPath(import.meta.url).replace(
    /apps\/web\/src\/pages\/blocks\/[^/]+$/u,
    "templates/ecommerce/blocks/reorder_planner.js",
  ),
  "utf8",
);

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  document.head.querySelector("style[data-planner-test]")?.remove();
});

async function draw(
  count: number,
  snapshot: boolean,
  onHand = 7,
  day: string | null = "2026-12-18",
  dayState = "success",
) {
  const rows = Array.from({ length: count }, (_, i) => ({
    product_id: String(i),
    product_title: "Item " + String(i),
    product_category: "Category " + String(i),
    unit_cost: 11,
    on_hand: onHand,
    per_week: 1,
  }));
  const stock = {
    state: "success",
    result: { rows },
    error: { message: "Stock unavailable" },
  };
  const lastDay = {
    state: dayState,
    result: dayState === "success" ? { rows: [{ day }] } : undefined,
    error: { message: "Day unavailable" },
  };
  const declared: string[] = [];
  let update: () => void = vi.fn();
  vi.stubGlobal("Anfra", {
    block: {
      snapshot,
      inputs: {
        settings: { weeks: [4, 8, 12], start_at: 8 },
        link: "products/[product]",
      },
      actions: ["save_reorder_decision"],
    },
    createApp: () => ({
      createQuery: (name: string, { aql }: { aql: string }) => {
        declared.push(aql);
        return name === "stock" ? stock : lastDay;
      },
      subscribe: (render: () => void) => {
        update = render;
      },
      execute: () => Promise.resolve(),
    }),
  });
  runInThisContext(`(() => {\n${script}\n})();`);
  document.head.lastElementChild?.setAttribute("data-planner-test", "");
  // The stock is asked for once the day's read has answered.
  await Promise.resolve();
  update();
  return Object.assign(
    (state: string) => {
      stock.state = state;
      update();
    },
    { declared },
  );
}

it.each([false, true])(
  "keeps missing stock distinct from sufficient stock, snapshot %s",
  async (snapshot) => {
    await draw(0, snapshot);
    expect(document.body.textContent).toContain(
      "No stock data for this period.",
    );
    expect(document.body.textContent).not.toContain("No orders needed");
  },
);

it("reads the stock of the warehouse's last day alone", async () => {
  const { declared } = await draw(1, false);
  expect(declared).toHaveLength(2);
  expect(declared[1]).toContain(
    "fct_ecommerce_high_level__variant_days.calendar_date == @2026-12-18",
  );
});

it("asks for no stock when the warehouse holds no day", async () => {
  const { declared } = await draw(0, false, 7, null);
  expect(declared).toHaveLength(1);
  expect(document.body.textContent).toContain("No stock data for this period.");
});

it("shows a refused read of the last day and asks for no stock", async () => {
  const { declared } = await draw(1, false, 7, null, "error");
  expect(declared).toHaveLength(1);
  expect(document.querySelector(".mb-error")?.textContent).toBe(
    "Day unavailable",
  );
  expect(document.querySelector("select")?.disabled).toBe(true);
});

it("keeps a covered range and a refused query distinct on the screen", async () => {
  const setState = await draw(1, false, 9);
  expect(document.body.textContent).toContain("No orders needed");
  const controls =
    document.querySelectorAll<HTMLButtonElement>(".controls button");
  controls[2]?.click();
  expect(document.querySelector(".sum")?.textContent).toContain("3 units");
  expect(document.querySelector(".list button")).not.toBeNull();
  const picker = document.querySelector("select");
  if (!picker) throw new Error("Missing category picker");
  picker.selectedIndex = 1;
  picker.dispatchEvent(new Event("change"));
  expect(picker.value).toBe("Category 0");
  setState("loading");
  expect(picker.options).toHaveLength(0);
  expect(picker.disabled).toBe(true);
  setState("success");
  expect(picker.value).toBe("");
  expect(picker.disabled).toBe(false);
  expect(picker.options).toHaveLength(2);
  setState("error");
  expect(picker.options).toHaveLength(0);
  expect(picker.disabled).toBe(true);
  expect(document.querySelector(".sum")?.textContent).toBe("");
  expect(document.querySelector(".mb-error")?.textContent).toBe(
    "Stock unavailable",
  );
  expect(document.querySelector(".list button")).toBeNull();
});

it("includes every category in a bounded, read-only snapshot", async () => {
  await draw(9, true);
  expect(document.querySelector("button,select")).toBeNull();
  expect(document.body.textContent).toContain("8 weeks");
  expect(document.querySelector(".sum")?.textContent).toContain("9 units");
  const rows = [...document.querySelectorAll("tbody tr")];
  expect(rows).toHaveLength(7);
  const last = [...(rows.at(-1)?.children ?? [])].map(
    (cell) => cell.textContent,
  );
  expect(last.slice(0, 3)).toEqual(["Remaining categories", "3", "3"]);
  expect(last[3]).toContain("33");
});
