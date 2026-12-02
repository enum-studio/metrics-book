import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LineageBoundary } from "./lineage-boundary";

function Broken(): never {
  throw new Error("chunk failed");
}

it("shows the error and the fallback link when the lineage fails to load", () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const root = createRoot(
    document.body.appendChild(document.createElement("div")),
  );
  act(() => {
    root.render(
      <LineageBoundary fallbackLink={<a href="/lineage">Open full lineage</a>}>
        <Broken />
      </LineageBoundary>,
    );
  });
  expect(document.body.textContent).toContain("Lineage could not be loaded");
  expect(document.body.textContent).toContain("Open full lineage");
  act(() => {
    root.unmount();
  });
  document.body.replaceChildren();
});
