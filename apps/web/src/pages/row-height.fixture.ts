import "../styles.css";
import "./dashboard.css";
import "./row-height.css";

// Two half-width blocks of one section, as content.tsx draws them: a short
// card beside a tall one, then a drawing's frame beside a tall card.
const cell = (name: string, inner: string) =>
  `<div data-block="${name}" data-width="half" tabindex="-1" class="col-span-1 min-w-0 lg:col-span-3">${inner}</div>`;
const row = (...cells: string[]) =>
  `<div class="report-section-blocks grid grid-cols-1 gap-(--density-gap) lg:grid-cols-6">${cells.join("")}</div>`;
const card = (lines: number) =>
  `<div class="mb-card" data-card>${"<p>Line</p>".repeat(lines)}</div>`;
// A card that holds boxes of its own: a grid, a row, and a table in a wrapper.
const nested = `<div class="mb-card" data-card data-nested>
  <div data-inner-grid style="display:grid;grid-template-columns:1fr 1fr;gap:4px"><p>A</p><p>B</p></div>
  <div data-inner-row style="display:flex;gap:4px"><p>C</p><p>D</p></div>
  <div data-inner-wrap><div class="mb-table" data-inner-table><p>Table</p></div></div>
</div>`;
const root = document.getElementById("root");
if (root === null) throw new Error("No root");
root.innerHTML = `<section class="dashboard-section">${row(
  cell(
    "table",
    `<div><div class="mb-table" data-card><p>Short</p></div></div>`,
  ),
  cell("waterfall", card(14)),
)}${row(
  cell(
    "custom",
    `<iframe data-custom-settled="settled" aria-label="drawing" class="block w-full border-0" style="height:160px"></iframe>`,
  ),
  cell("pivot", card(14)),
)}${row(cell("notice", nested), cell("pivot", card(14)))}</section>`;
