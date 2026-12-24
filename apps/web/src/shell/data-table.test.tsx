import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { DataGroup, DataRow, DataSpan, DataTable } from "./data-table";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

function show() {
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <DataTable label="Joins" head={["From", "To", "Notes", ""]} grouped>
        <DataGroup label="Sales">
          <DataRow
            cells={["orders.date", "dates.day", ""]}
            actions={<button type="button">Open</button>}
            detail="What the row expands to"
          />
        </DataGroup>
      </DataTable>,
    );
  });
}

it("heads each row by its first cell and keeps an empty cell to hold its column", () => {
  show();
  const row = document.querySelector('table[aria-label="Joins"] tr.data-row');
  expect(row?.querySelector("th[scope=row]")?.textContent).toBe("orders.date");
  expect(row?.querySelectorAll("td")).toHaveLength(3);
  expect(document.querySelector("th[scope=rowgroup]")?.textContent).toBe(
    "Sales",
  );
});

it("labels each cell for its card, marks the empty one to leave out, and follows the row with what it expands to", () => {
  show();
  const row = document.querySelector("tr.data-row");
  const [to, notes, actions] = [...(row?.querySelectorAll("td") ?? [])];
  expect(to?.getAttribute("data-label")).toBe("To");
  expect(to?.textContent).toBe("dates.day");
  expect(to?.classList.contains("data-empty")).toBe(false);
  expect(notes?.classList.contains("data-empty")).toBe(true);
  expect(actions?.classList.contains("data-actions")).toBe(true);
  expect(actions?.hasAttribute("data-label")).toBe(false);
  expect(row?.nextElementSibling?.className).toBe("data-detail");
  expect(row?.nextElementSibling?.textContent).toBe("What the row expands to");
});

it("fixes the table layout on request and keeps a row's base classes beside its own", () => {
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <DataTable label="Fixed" head={["A", "B"]} fixed>
        <DataRow cells={["a", "b"]} className="bg-worse-soft" />
      </DataTable>,
    );
  });
  expect(
    document.querySelector("table")?.classList.contains("table-fixed"),
  ).toBe(true);
  const row = document.querySelector("tr.data-row");
  expect(row?.className).toBe("data-row bg-worse-soft");
});

it("sets column widths without constraining phone card cells", () => {
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <DataTable
        label="Fixed"
        head={["A", "B"]}
        fixed
        columnWidths={["w-1/3", "w-2/3"]}
      >
        <DataRow cells={["a", "b"]} />
      </DataTable>,
    );
  });
  expect(
    [...document.querySelectorAll("colgroup col")].map(
      (column) => column.className,
    ),
  ).toEqual(["w-1/3", "w-2/3"]);
  expect(document.querySelector(".data-row > th")?.className).not.toContain(
    "w-1/3",
  );
});

it("writes a column's card label out in place of its drawn label", () => {
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <DataTable
        label="Preview"
        head={[
          "id",
          {
            label: "email",
            heading: <b>email head</b>,
            card: <i data-card="email">email chips</i>,
          },
        ]}
      >
        <DataRow cells={["1", "h_3f9a"]} />
      </DataTable>,
    );
  });
  const cell = document.querySelector("tr.data-row td");
  expect(cell?.hasAttribute("data-label")).toBe(false);
  expect(cell?.classList.contains("data-carded")).toBe(true);
  expect(cell?.querySelector(".data-card-label [data-card]")).not.toBeNull();
  expect(cell?.querySelector(".data-value")?.textContent).toBe("h_3f9a");
  // The drawn heading shows on the table; cards name the column by its
  // label alone, with no control to tab onto.
  const th = document.querySelector("thead th:last-child");
  expect(th?.querySelector(".data-heading")?.textContent).toBe("email head");
  expect(th?.querySelector(".data-heading-text")?.textContent).toBe("email");
});

it("opens a linked row through its title's one link and leaves the rest alone", () => {
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <DataTable label="Datasets" head={["Dataset", "Models"]}>
        <DataRow
          linked
          cells={[
            <a key="name" href="/catalog/datasets/orders" className="row-link">
              Orders
            </a>,
            18,
          ]}
        />
        <DataRow cells={["Traffic", 10]} />
      </DataTable>,
    );
  });
  const [linked, plain] = [...document.querySelectorAll("tr.data-row")];
  expect(linked?.classList.contains("link-card")).toBe(true);
  expect(linked?.querySelectorAll("a")).toHaveLength(1);
  expect(linked?.querySelector("th[scope=row] a.row-link")?.textContent).toBe(
    "Orders",
  );
  expect(plain?.classList.contains("link-card")).toBe(false);
});

it("keeps a matrix a table: its header names the values, so no cell carries a card's label", () => {
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <DataTable
        label="Brands"
        matrix
        head={[
          "Brand",
          { label: "Sales", heading: <button>Sales</button>, card: "Sales" },
        ]}
      >
        <DataRow cells={["Nordlys", "10"]} />
      </DataTable>,
    );
  });
  expect(document.querySelector(".data-table")).toBeNull();
  expect(document.querySelector(".data-matrix tr.data-row")).not.toBeNull();
  expect(document.querySelector("[data-label]")).toBeNull();
  expect(
    document.querySelector(".data-card-label, .data-heading-text"),
  ).toBeNull();
  expect(document.querySelector("thead th:last-child")?.textContent).toBe(
    "Sales",
  );
});

it("spans what is done with a group over its lines, and names no value that stands alone", () => {
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <DataTable label="Apps" head={["App", "Can", "Who", "Do"]} grouped>
        <DataSpan
          title="Purchasing"
          lines={[
            { key: "see", cells: ["See orders", "Viewer"] },
            { key: "approve", cells: ["Approve orders", "Buyer"] },
          ]}
          actions={<button type="button">Pause</button>}
        />
      </DataTable>,
    );
  });
  const [first, second] = [...document.querySelectorAll("tr.data-row")];
  const actions = first?.querySelector("td.data-actions");
  expect(actions?.getAttribute("rowspan")).toBe("2");
  expect(actions?.textContent).toBe("Pause");
  expect(first?.lastElementChild).toBe(actions);
  expect(second?.textContent).toBe("Approve ordersBuyer");
  expect(document.querySelector("td[data-label]")).toBeNull();
  expect(document.querySelector("tbody")?.className).toBe(
    "data-span data-pairs",
  );
});
