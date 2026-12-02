// Redraws the reorder tool when someone picks how many weeks of stock to keep.
// The page shows it at 6 weeks without this script.
import { reorder } from "../lib/reorder";

for (const root of document.querySelectorAll<HTMLElement>("[data-reorder]")) {
  const buttons = [...root.querySelectorAll<HTMLButtonElement>("[data-weeks]")];
  const rows = [...root.querySelectorAll<HTMLTableRowElement>("tbody tr")];
  const summary = root.querySelector<HTMLElement>("[data-summary]");
  for (const button of buttons) {
    button.addEventListener("click", () => {
      const weeks = Number(button.dataset.weeks);
      for (const other of buttons)
        other.setAttribute("aria-pressed", String(other === button));
      const { lines, summary: text } = reorder(weeks);
      lines.forEach((line, index) => {
        const row = rows[index];
        const order = row.querySelector("b");
        if (order) order.textContent = line.order;
        row.classList.toggle("need", line.need);
      });
      if (summary) summary.textContent = text;
      // Someone using the tool keeps its tab: the tour stops rotating.
      document.dispatchEvent(new CustomEvent("pick-tab", { detail: "own" }));
    });
  }
}
