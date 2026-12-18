import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  chooseTheme,
  configureTheme,
  demoTheme,
  saveDemoTheme,
  shownTheme,
  startTheme,
  subscribeTheme,
} from "./theme";

/** The system's setting, which a test flips and announces as the browser does. */
const system = { dark: false, onChange: (): void => undefined };

beforeEach(() => {
  system.dark = false;
  vi.stubGlobal("matchMedia", () => ({
    get matches() {
      return system.dark;
    },
    addEventListener: (_: string, listener: () => void) => {
      system.onChange = listener;
    },
  }));
  chooseTheme("system");
  document.documentElement.removeAttribute("data-theme");
  startTheme();
});

const root = () => document.documentElement;

describe("the theme", () => {
  it("follows the system's setting until the person chooses, and as it changes", () => {
    expect(root().getAttribute("data-theme")).toBe("light");
    system.dark = true;
    system.onChange();
    expect(root().getAttribute("data-theme")).toBe("dark");
    expect(root().classList.contains("dark")).toBe(true);
  });

  it("keeps the theme the server painted when the brand's default_mode arrives", () => {
    system.dark = false;
    root().setAttribute("data-theme", "dark");
    startTheme();
    configureTheme(["light", "dark"], "system");
    expect(root().getAttribute("data-theme")).toBe("dark");
    configureTheme(["light"], "system");
    expect(root().getAttribute("data-theme")).toBe("light");
  });

  it("reads light where nothing reports the system's setting, as in a test's DOM", () => {
    chooseTheme("system");
    vi.stubGlobal("matchMedia", undefined);
    expect(shownTheme()).toBe("light");
  });

  it("keeps the person's choice over the system's setting", () => {
    chooseTheme("light");
    system.dark = true;
    system.onChange();
    expect(root().getAttribute("data-theme")).toBe("light");
    expect(root().classList.contains("dark")).toBe(false);
  });

  it("tells a listener, such as the charts, each time the shown theme is applied", () => {
    const listener = vi.fn();
    const stop = subscribeTheme(listener);
    chooseTheme("dark");
    stop();
    chooseTheme("light");
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

it.each(["light", "dark"] as const)(
  "keeps the server's %s theme while preferences are loading",
  (theme) => {
    document.documentElement.setAttribute("data-theme", theme);
    system.dark = theme === "light";
    startTheme();
    expect(root().getAttribute("data-theme")).toBe(theme);
    expect(root().classList.contains("dark")).toBe(theme === "dark");
  },
);

describe("a brand that offers light only", () => {
  const painted = () => {
    // The server paints the one mode it offers, whatever the person stored.
    root().setAttribute("data-theme", "light");
    root().classList.remove("dark");
    system.dark = true;
    startTheme();
  };
  const light = () => {
    expect(root().getAttribute("data-theme")).toBe("light");
    expect(root().classList.contains("dark")).toBe(false);
  };

  it("never turns the document dark for a person's stored dark", () => {
    painted();
    // The profile can answer before brand.json says which modes are offered.
    chooseTheme("dark");
    light();
    configureTheme(["light"], "light");
    light();
    chooseTheme("dark");
    system.onChange();
    light();
  });

  it("never turns the document dark for a visitor's stored dark", () => {
    painted();
    saveDemoTheme("dark");
    light();
    configureTheme(["light"], "light");
    chooseTheme(demoTheme());
    light();
    localStorage.removeItem("mb-demo-theme");
  });
});

it("holds the server's theme until a brand of both modes arrives, then shows the person's choice", () => {
  root().setAttribute("data-theme", "dark");
  startTheme();
  chooseTheme("light");
  expect(root().getAttribute("data-theme")).toBe("dark");
  configureTheme(["light", "dark"], "system");
  expect(root().getAttribute("data-theme")).toBe("light");
  expect(root().classList.contains("dark")).toBe(false);
});

it("keeps the demo choice in browser storage across a theme reset", () => {
  saveDemoTheme("dark");
  chooseTheme("system");
  expect(demoTheme()).toBe("dark");
  chooseTheme(demoTheme() ?? "system");
  expect(root().getAttribute("data-theme")).toBe("dark");
  localStorage.removeItem("mb-demo-theme");
});
it("reports no demo choice for a missing or unknown value, and keeps a stored system choice", () => {
  localStorage.removeItem("mb-demo-theme");
  expect(demoTheme()).toBeUndefined();
  localStorage.setItem("mb-demo-theme", "unknown");
  expect(demoTheme()).toBeUndefined();
  localStorage.setItem("mb-demo-theme", "system");
  expect(demoTheme()).toBe("system");
  localStorage.removeItem("mb-demo-theme");
});
