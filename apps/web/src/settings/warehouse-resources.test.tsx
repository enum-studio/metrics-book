import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import resourceMetadata from "../../../../stack/runner/src/metrics_book_runner/warehouses/resource_metadata.json";
import {
  DemoWarehouseResources,
  WarehouseResourceForm,
} from "./warehouse-resources";

type Resources = ComponentProps<typeof WarehouseResourceForm>["resources"];

const { warehouses, defaults } = resourceMetadata;

function resourcesFor(unit: Resources["unit"], supported = true): Resources {
  const warehouse = (Object.keys(warehouses) as Resources["warehouse"][]).find(
    (id) =>
      warehouses[id].unit === unit &&
      warehouses[id].policy_supported === supported,
  );
  if (warehouse === undefined)
    throw new Error(`Missing ${unit} policy fixture`);
  return {
    revision: "0",
    warehouse,
    unit,
    configured: false,
    usage: { overall: 0, profiling: 0 },
    policy: {
      ...defaults,
      profile_timeout_seconds:
        warehouses[warehouse].profile_timeout_default_seconds,
    },
  };
}

const BYTE_DEFAULTS = resourcesFor("bytes");
const BYTES: Resources = {
  ...BYTE_DEFAULTS,
  revision: "1",
  configured: true,
  usage: { overall: 81_000_000_000, profiling: 2_000_000_000 },
  policy: {
    ...BYTE_DEFAULTS.policy,
    profile_max_bytes: 2_000_000_001,
    overall_daily_limit: 100_000_000_000,
    profile_daily_limit: 10_000_000_000,
  },
};

const container = document.createElement("div");
let root: ReturnType<typeof createRoot> | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.append(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container.remove();
  vi.unstubAllGlobals();
});

function input(label: string) {
  const id = [...container.querySelectorAll("label")].find(
    (node) => node.textContent === label,
  )?.htmlFor;
  const target = [...container.querySelectorAll("input")].find(
    (node) => node.id === id,
  );
  if (!target) throw new Error(`Missing field "${label}"`);
  return target;
}

function fill(label: string, value: string) {
  const target = input(label);
  act(() => {
    // The native setter simulates browser input without updating React's tracker.
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(target, value);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function click(label: string) {
  const button = [...container.querySelectorAll("button")].find(
    (node) => node.textContent === label,
  );
  if (!button) throw new Error(`Missing button "${label}"`);
  act(() => {
    button.click();
  });
}

it("edits byte budgets in decimal GB and preserves byte precision", () => {
  const save = vi.fn();
  root = createRoot(container);
  act(() =>
    root?.render(<WarehouseResourceForm resources={BYTES} onSave={save} />),
  );
  expect(container.textContent).toContain(
    `Use ${warehouses[BYTES.warehouse].name} project quotas to cover other clients.`,
  );
  expect(input("Maximum data per profile").value).toBe("2.000000001");
  expect(
    container.querySelector("progress.resource-warning")?.getAttribute("value"),
  ).toBe("81000000000");
  expect(container.textContent).not.toContain("Profile statement timeout");

  fill("Daily profiling limit", "120");
  click("Save limits");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "must fit within the warehouse limit",
  );
  expect(save).not.toHaveBeenCalled();

  fill("Daily profiling limit", "5.125");
  click("Save limits");
  expect(save).toHaveBeenCalledWith({
    ...BYTES.policy,
    profile_daily_limit: 5_125_000_000,
  });
});

it("requires confirmation to restore a configured policy", () => {
  const reset = vi.fn();
  root = createRoot(container);
  act(() =>
    root?.render(
      <WarehouseResourceForm
        resources={BYTES}
        onSave={vi.fn()}
        onReset={reset}
      />,
    ),
  );
  click("Use project defaults");
  expect(reset).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Today’s usage will still count");
  click("Restore defaults");
  expect(reset).toHaveBeenCalledOnce();
});

it("can enable a zero cloud allowance without changing a number", () => {
  const save = vi.fn();
  root = createRoot(container);
  act(() =>
    root?.render(
      <WarehouseResourceForm resources={BYTE_DEFAULTS} onSave={save} />,
    ),
  );
  expect(container.textContent).toContain("monitors new dbt and dlt jobs");
  expect(container.textContent).toContain("Usage can rise");
  click("Enable budgets");
  expect(save).toHaveBeenCalledWith(BYTE_DEFAULTS.policy);
});

it("edits metered statement limits in whole seconds", () => {
  const save = vi.fn();
  const resources = resourcesFor("warehouse_seconds");
  root = createRoot(container);
  act(() =>
    root?.render(<WarehouseResourceForm resources={resources} onSave={save} />),
  );
  expect(container.textContent).toContain(
    `Use a ${warehouses[resources.warehouse].name} resource monitor for credit quotas on the warehouse.`,
  );
  expect(container.textContent).toContain("Cloud profiling is unavailable.");
  expect(container.textContent).not.toContain("Maximum data per profile");
  expect(input("Profile statement timeout").value).toBe("30");

  fill("Profile statement timeout", "300.1");
  click("Enable budgets");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "Profile statement timeout must be between 1 and 300 seconds.",
  );
  expect(save).not.toHaveBeenCalled();

  fill("Profile statement timeout", "300");
  fill("Daily warehouse limit", "120");
  click("Enable budgets");
  expect(save).toHaveBeenCalledWith({
    ...resources.policy,
    profile_timeout_seconds: 300,
    overall_daily_limit: 120,
  });
});

it("edits local profiler controls and enforces their shorter timeout", () => {
  const save = vi.fn();
  const resources = resourcesFor("none");
  root = createRoot(container);
  act(() =>
    root?.render(<WarehouseResourceForm resources={resources} onSave={save} />),
  );
  expect(container.textContent).not.toContain("Daily budgets");
  expect(input("Working memory").value).toBe("64");
  expect(input("Threads").value).toBe("1");
  expect(input("Query timeout").value).toBe("5");

  fill("Query timeout", "31");
  click("Save limits");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "Query timeout must be between 1 and 30 seconds.",
  );
  expect(save).not.toHaveBeenCalled();

  fill("Working memory", "96");
  fill("Threads", "2");
  fill("Query timeout", "30");
  click("Save limits");
  expect(save).toHaveBeenCalledWith({
    ...resources.policy,
    profile_memory_mib: 96,
    profile_threads: 2,
    profile_timeout_seconds: 30,
  });
});

it("shows unavailable controls even for a user who can save or reset", () => {
  const resources = resourcesFor("none", false);
  root = createRoot(container);
  act(() =>
    root?.render(
      <WarehouseResourceForm
        resources={resources}
        onSave={vi.fn()}
        onReset={vi.fn()}
      />,
    ),
  );
  expect(container.textContent).toContain(
    `Resource controls are unavailable for ${warehouses[resources.warehouse].name}.`,
  );
  expect(container.querySelector("fieldset, input, button")).toBeNull();
});

it("shows local defaults without editing in the demo", () => {
  root = createRoot(container);
  act(() => root?.render(<DemoWarehouseResources />));
  expect(container.textContent).toContain("Working memory");
  expect(container.textContent).toContain("64 MiB");
  expect(container.textContent).toContain("5 seconds");
  expect(container.querySelector("input, button")).toBeNull();
});
