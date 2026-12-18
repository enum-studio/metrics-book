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

function Moves() {
  const field = <textarea aria-label="Question" />;
  return useLayoutWidth() === "desktop" ? (
    <div>{field}</div>
  ) : (
    <section>{field}</section>
  );
}

it("keeps a field, its text and its focus through a resize until both are let go", () => {
  vi.useFakeTimers();
  let wide = 1280;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: wide < Number(/width < (\d+)px/u.exec(query)?.[1]),
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => {
    root.render(<Moves />);
  });
  const resize = (next: number) => {
    wide = next;
    act(() => {
      dispatchEvent(new Event("resize"));
    });
  };
  const field = () => {
    const found = host.querySelector("textarea");
    if (found === null) throw new Error("no field");
    return found;
  };
  const type = (text: string) => {
    act(() => {
      field().value = text;
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const leave = () => {
    act(() => {
      field().blur();
      vi.runAllTimers();
    });
  };
  const first = field();

  // In use, though nothing is typed yet.
  first.focus();
  resize(375);
  expect(field()).toBe(first);
  type("Why did sales");
  resize(800);
  expect(field()).toBe(first);
  expect(document.activeElement).toBe(first);
  expect(first.value).toBe("Why did sales");

  // Left, with the text still unsent.
  leave();
  expect(field()).toBe(first);

  // Emptied and left: the layout follows the window.
  first.focus();
  type("");
  leave();
  expect(field()).not.toBe(first);
  expect(host.querySelector("section textarea")).not.toBeNull();

  act(() => {
    root.unmount();
  });
  host.remove();
  vi.useRealTimers();
});
