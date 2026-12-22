import { createRoot } from "react-dom/client";
import { DataRow, DataTable } from "./data-table";
import { LINK_CARD_TARGET } from "./link-card";
import "../styles.css";

/*
 * A comparison table whose rows open as a whole, in a frame short enough to
 * scroll down. Mounted live, because the table itself measures the room its
 * scrollbar takes. Only link-card-scroll-browser.test.ts serves it.
 */
const BRANDS = Array.from(
  { length: 12 },
  (_, index) => `Brand ${String(index + 1)}`,
);

const root = document.querySelector("#root");
if (root === null) throw new Error("No root");
createRoot(root).render(
  <main className="p-6">
    <DataTable label="Brands" matrix head={["Brand", "Orders"]}>
      {BRANDS.map((brand) => (
        <DataRow
          key={brand}
          linked
          cells={[
            <a key="name" href="#opened" className={LINK_CARD_TARGET}>
              {brand}
            </a>,
            "10,422",
          ]}
        />
      ))}
    </DataTable>
  </main>,
);
