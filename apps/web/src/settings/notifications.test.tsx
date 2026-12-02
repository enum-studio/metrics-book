import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { NotificationForm } from "./notifications";

const settings = {
  channels: ["inbox"],
  available_channels: ["inbox", "email"],
  timezone: "Europe/Copenhagen",
  quiet_start: "22:00",
  quiet_end: "07:00",
  digest: "daily",
  digest_hour: 8,
  rules: [
    { name: "sales_down", metric: "net_sales", severity: "warning" },
    { name: "returns_up", metric: "return_rate", severity: "info" },
    { name: "costs_up", metric: "costs", severity: "critical" },
  ],
  rule_channels: { returns_up: ["email"], costs_up: [] },
  questions: [
    { name: "question:asked", label: "A question is sent to you" },
    { name: "question:verified", label: "Your question or answer is verified" },
  ],
} satisfies React.ComponentProps<typeof NotificationForm>["settings"];

function renderForm(save?: (input: unknown) => void) {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(
      <NotificationForm settings={settings} saving={false} save={save} />,
    );
  });
  return {
    container,
    checkbox(label: string) {
      const control = container.querySelector<HTMLInputElement>(
        `input[aria-label="${label}"]`,
      );
      if (!control) throw new Error(`Missing checkbox ${label}`);
      return control;
    },
    click(label: string) {
      act(() => {
        const button = container.querySelector<HTMLButtonElement>(
          `button[aria-label="${label}"]`,
        );
        if (!button) throw new Error(`Missing button ${label}`);
        button.click();
      });
    },
    submit() {
      act(() => {
        container
          .querySelector("form")
          ?.dispatchEvent(
            new Event("submit", { bubbles: true, cancelable: true }),
          );
      });
    },
    close() {
      act(() => {
        root.unmount();
      });
    },
  };
}

it("updates inherited alerts when defaults change and leaves overrides alone", () => {
  const save = vi.fn();
  const form = renderForm(save);
  const submit = form.container.querySelector<HTMLButtonElement>(
    'button[type="submit"]',
  );
  expect(submit?.disabled).toBe(true);
  form.submit();
  expect(save).not.toHaveBeenCalled();
  expect(
    Array.from(form.container.querySelectorAll('th[scope="col"]')).map(
      (header) => header.textContent,
    ),
  ).toEqual(["Alert", "Inbox", "Email"]);
  expect(form.checkbox("Inbox for Sales down").checked).toBe(true);
  expect(form.checkbox("Inbox for Returns up").checked).toBe(false);
  act(() => {
    form.checkbox("Email for default channels").click();
  });

  expect(submit?.disabled).toBe(false);
  expect(form.checkbox("Email for Sales down").checked).toBe(true);
  expect(form.checkbox("Email for Returns up").checked).toBe(true);
  expect(form.checkbox("Email for Costs up").checked).toBe(false);
  form.submit();
  expect(save).toHaveBeenCalledWith({
    channels: ["inbox", "email"],
    timezone: "Europe/Copenhagen",
    quiet_start: "22:00",
    quiet_end: "07:00",
    digest: "daily",
    digest_hour: 8,
  });
  form.close();
});

it("lists the question events under Questions and saves a choice for one like a rule", () => {
  const save = vi.fn();
  const form = renderForm(save);
  const group = form.container.querySelector("[data-notification-questions]");
  expect(group?.textContent).toContain("Questions");
  expect(group?.textContent).toContain("A question is sent to you");
  expect(group?.querySelector("svg")).not.toBeNull();
  expect(form.checkbox("Inbox for A question is sent to you").checked).toBe(
    true,
  );
  act(() => {
    form.checkbox("Email for A question is sent to you").click();
  });
  form.submit();
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({
      rule_channels: { "question:asked": ["inbox", "email"] },
    }),
  );
  form.close();
});

it("saves email without Inbox, explicit mute, and reset as distinct rule changes", () => {
  const save = vi.fn();
  const form = renderForm(save);
  act(() => {
    form.checkbox("Email for Sales down").click();
  });
  act(() => {
    form.checkbox("Inbox for Sales down").click();
  });
  form.click("Mute Returns up");
  form.click("Use defaults for Costs up");

  expect(form.checkbox("Email for Sales down").checked).toBe(true);
  expect(form.checkbox("Inbox for Sales down").checked).toBe(false);
  expect(form.checkbox("Email for Returns up").checked).toBe(false);
  expect(form.checkbox("Inbox for Costs up").checked).toBe(true);
  form.submit();
  expect(save).toHaveBeenCalledWith({
    timezone: "Europe/Copenhagen",
    quiet_start: "22:00",
    quiet_end: "07:00",
    digest: "daily",
    digest_hour: 8,
    rule_channels: { sales_down: ["email"], returns_up: [], costs_up: null },
  });
  form.close();
});

it("can explicitly mute an inherited alert when all defaults are off", () => {
  const save = vi.fn();
  const form = renderForm(save);
  act(() => {
    form.checkbox("Inbox for default channels").click();
  });
  expect(form.checkbox("Inbox for Sales down").checked).toBe(false);

  form.click("Mute Sales down");
  form.submit();
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({
      channels: [],
      rule_channels: { sales_down: [] },
    }),
  );
  form.close();
});

it("shows the per-alert choices and schedule without editable settings", () => {
  const form = renderForm();
  const checkboxes = Array.from(
    form.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
  );
  expect(checkboxes.map((control) => control.checked)).toEqual([
    true,
    false,
    true,
    false,
    false,
    true,
    false,
    false,
    // The question events follow the defaults.
    true,
    false,
    true,
    false,
  ]);
  expect(checkboxes.every((control) => control.matches(":disabled"))).toBe(
    true,
  );
  expect(form.container.textContent).toContain("Muted");
  expect(form.container.textContent).toContain("Daily digest");
  expect(form.container.textContent).toContain("08:00");
  expect(form.container.textContent).toContain("22:00 to 07:00");
  expect(form.container.textContent).toContain("Europe/Copenhagen");
  expect(
    form.container.querySelector("select, button, input[type=time]"),
  ).toBeNull();
  form.close();
});
it("labels team rules by team and keeps withheld ones generic", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(
      <NotificationForm
        settings={{
          ...settings,
          rules: [
            {
              name: "team_a",
              source: "team",
              team: "finance",
              label: "Margin",
              metric: "shop.margin",
              severity: "warning",
              withheld: false,
            },
            {
              name: "team_b",
              source: "team",
              team: "finance",
              label: null,
              metric: null,
              severity: "warning",
              withheld: true,
            },
          ],
          rule_channels: {},
        }}
        saving={false}
      />,
    );
  });
  const text = container.textContent;
  expect(text).toContain("Finance team · Margin");
  expect(text).toContain("Finance team · an alert on a metric you can't see");
  act(() => {
    root.unmount();
  });
});

it("says a muted team alert is muted for you instead of using defaults", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const team = {
    source: "team" as const,
    team: "finance",
    severity: "warning" as const,
    withheld: false,
  };
  act(() => {
    root.render(
      <NotificationForm
        settings={{
          ...settings,
          rules: [
            { ...team, name: "team_a", label: "Margin", metric: "shop.margin" },
            { ...team, name: "team_b", label: "Sales", metric: "shop.sales" },
          ],
          rule_channels: {},
        }}
        saving={false}
        mutedTeamRules={new Set(["team_a"])}
      />,
    );
  });
  const rows = Array.from(container.querySelectorAll("tbody tr")).map(
    (row) => row.textContent,
  );
  expect(rows.find((row) => row.includes("Margin"))).toContain("Muted for you");
  expect(rows.find((row) => row.includes("Sales"))).toContain("Uses defaults");
  act(() => {
    root.unmount();
  });
});
