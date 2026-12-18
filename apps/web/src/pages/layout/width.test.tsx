import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useLayoutWidth } from "./width";

afterEach(() => {
  vi.unstubAllGlobals();
});

function Width() {
  return <output>{useLayoutWidth()}</output>;
}

it("reads the window as phone under 640, tablet under 1024, else desktop, and follows a resize", () => {
  let wide = 1280;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: wide < Number(/width < (\d+)px/u.exec(query)?.[1]),
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => {
    root.render(<Width />);
  });
  const at = (next: number) => {
    wide = next;
    act(() => {
      dispatchEvent(new Event("resize"));
    });
    return host.textContent;
  };
  expect([1280, 1024, 1023, 640, 639, 375].map(at)).toEqual([
    "desktop",
    "desktop",
    "tablet",
    "tablet",
    "phone",
    "phone",
  ]);
  act(() => {
    root.unmount();
  });
});
