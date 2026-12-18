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

function draw(count: number, snapshot: boolean, onHand = 7) {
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
      createQuery: () => stock,
      subscribe: (render: () => void) => {
        update = render;
      },
      execute: vi.fn(),
    }),
  });
  runInThisContext(`(() => {\n${script}\n})();`);
  document.head.lastElementChild?.setAttribute("data-planner-test", "");
  return (state: string) => {
    stock.state = state;
    update();
  };
}

it.each([false, true])(
  "keeps missing stock distinct from sufficient stock, snapshot %s",
  (snapshot) => {
    draw(0, snapshot);
    expect(document.body.textContent).toContain(
      "No stock data for this period.",
    );
    expect(document.body.textContent).not.toContain("No orders needed");
  },
);

it("keeps a covered range and a refused query distinct on the screen", () => {
  const setState = draw(1, false, 9);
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

it("includes every category in a bounded, read-only snapshot", () => {
  draw(9, true);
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
