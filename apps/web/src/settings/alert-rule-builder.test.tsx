import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DEMO_RECIPIENTS } from "./alert-recipients";
import { AlertRuleBuilder } from "./alert-rule-builder";
import type { PersonalAlertInput } from "./personal-alert-data";
import type { AlertTeam, TeamInput } from "./team-alert-data";

const PROJECT_CHOICE = "Everyone the project names (a reviewed file)";

function renderBuilder(
  demo: boolean,
  metric?: string,
  savePersonal?: (input: PersonalAlertInput) => void,
  teams?: AlertTeam[],
  onCancel?: () => void,
) {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(
      <AlertRuleBuilder
        demo={demo}
        metric={metric}
        recipients={{
          ...DEMO_RECIPIENTS,
          people: DEMO_RECIPIENTS.me
            ? [DEMO_RECIPIENTS.me, ...(DEMO_RECIPIENTS.people ?? [])]
            : DEMO_RECIPIENTS.people,
        }}
        savePersonal={savePersonal}
        teams={teams}
        onCancel={onCancel}
        delivery={{
          available: ["inbox", "email", "slack"],
          defaults: ["inbox"],
        }}
      />,
    );
  });
  return {
    container,
    input(name: string, value: string) {
      const field = container.querySelector<HTMLInputElement>(
        `input[name="${name}"]`,
      );
      if (!field) throw new Error(`Missing field ${name}`);
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )?.set?.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    },
    select(name: string, value: string) {
      const field = container.querySelector<HTMLSelectElement>(
        `select[name="${name}"]`,
      );
      if (!field) throw new Error(`Missing field ${name}`);
      act(() => {
        field.value = value;
        field.dispatchEvent(new Event("change", { bubbles: true }));
      });
    },
    clickButton(label: string) {
      const button = Array.from(container.querySelectorAll("button")).find(
        (control) => control.textContent.trim() === label,
      );
      if (!button) throw new Error(`Missing button ${label}`);
      act(() => {
        button.click();
      });
    },
    clickChoice(label: string) {
      const choice = Array.from(container.querySelectorAll("label")).find(
        (control) => control.textContent.trim() === label,
      );
      const field = choice?.querySelector("input");
      if (!field) throw new Error(`Missing choice ${label}`);
      act(() => {
        field.click();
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

it("starts from the originating metric and makes an export only for a complete draft", () => {
  const builder = renderBuilder(false, "sales.net_revenue");
  try {
    const { container } = builder;
    expect(
      container.querySelector<HTMLInputElement>('input[name="metric"]')?.value,
    ).toBe("sales.net_revenue");
    builder.clickChoice(PROJECT_CHOICE);
    expect(container.querySelector("button[disabled]")?.textContent).toContain(
      "Download YAML",
    );
    const picker = container.querySelector("details.alert-recipient-picker");
    expect(picker?.querySelector("summary")?.textContent).toBe(
      "Metric business owner",
    );
    expect(
      picker?.querySelector('input[value="owner"]:checked'),
    ).not.toBeNull();
    expect(
      picker?.querySelectorAll(
        'input[value="person:77da88ae-5b07-4e4b-a8e3-4078ef62ff1a"]',
      ),
    ).toHaveLength(1);
    builder.input("name", "weekly_revenue_outside_range");
    builder.clickChoice("Me");
    builder.clickChoice("maya.chen@example.com");
    builder.clickChoice("Finance");
    builder.select("condition", "outside");
    builder.input("by", "orders.country");
    expect(container.querySelector("pre")?.textContent).toBe(
      [
        'metric: "sales.net_revenue"',
        "when:",
        "  outside: expected",
        'by: ["orders.country"]',
        "grain: week",
        "severity: warning",
        'notify: ["owner", "person:77da88ae-5b07-4e4b-a8e3-4078ef62ff1a", "person:222b9f10-fc4d-49c4-8225-eed7e625a9e4", "finance"]',
        "",
      ].join("\n"),
    );
    expect(container.textContent).toContain(
      "alerts/weekly_revenue_outside_range.yml",
    );
    expect(container.querySelector("button[disabled]")).toBeNull();
    builder.input("by", "country");
    expect(container.querySelector("button[disabled]")).not.toBeNull();
    builder.input("by", "orders.country");
    for (const recipient of [
      "Metric business owner",
      "Me",
      "maya.chen@example.com",
      "Finance",
    ]) {
      builder.clickChoice(recipient);
    }
    expect(container.querySelector("button[disabled]")).not.toBeNull();
  } finally {
    builder.close();
  }
});

it("creates a personal alert for the signed-in person with inherited or chosen delivery", () => {
  const save = vi.fn<(value: PersonalAlertInput) => void>();
  const builder = renderBuilder(false, "sales.net_revenue", save);
  try {
    const { container } = builder;
    expect(
      container.querySelector<HTMLInputElement>('input[value=""]')?.checked,
    ).toBe(true);
    expect(container.querySelector("button[aria-pressed]")).toBeNull();
    expect(container.querySelector(".alert-recipient-picker")).toBeNull();
    builder.input("label", "Weekly sales alert");
    builder.submit();
    const expected = {
      label: "Weekly sales alert",
      metric: "sales.net_revenue",
      when: { change: "-10%", against: "prior_period" },
      grain: "week",
      severity: "warning",
    };
    expect(save).toHaveBeenNthCalledWith(1, expected);
    builder.clickChoice("Choose channels");
    builder.clickChoice("Inbox");
    builder.clickChoice("Slack");
    builder.submit();
    expect(save).toHaveBeenNthCalledWith(2, {
      ...expected,
      channels: ["slack"],
    });
  } finally {
    builder.close();
  }
});

it("shows both demo flows without offering active write controls", () => {
  const builder = renderBuilder(true);
  try {
    const { container } = builder;
    expect(
      container.querySelector<HTMLInputElement>('input[value=""]')?.checked,
    ).toBe(true);
    expect(container.querySelector("button[aria-pressed]")).toBeNull();
    expect(
      container.querySelector<HTMLFieldSetElement>("fieldset.alert-rule-fields")
        ?.disabled,
    ).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>('button[type="submit"]')
        ?.disabled,
    ).toBe(true);
    builder.clickChoice(PROJECT_CHOICE);
    expect(container.textContent).toContain("alerts/net_sales_down.yml");
    expect(container.querySelector("pre")?.textContent).toContain(
      'change: "-10%"',
    );
    expect(container.querySelector("pre")?.textContent).toContain(
      'notify: ["owner"]',
    );
    builder.clickChoice("Me");
    expect(container.querySelector("pre")?.textContent).toContain(
      'notify: ["owner", "person:77da88ae-5b07-4e4b-a8e3-4078ef62ff1a"]',
    );
    expect(
      container.querySelector<HTMLButtonElement>('button[type="submit"]')
        ?.disabled,
    ).toBe(true);
  } finally {
    builder.close();
  }
});

it("searches recipient names and closes the picker with Escape", () => {
  const builder = renderBuilder(false, "sales.net_revenue");
  try {
    builder.clickChoice(PROJECT_CHOICE);
    const picker = builder.container.querySelector<HTMLDetailsElement>(
      ".alert-recipient-picker",
    );
    const summary = picker?.querySelector<HTMLElement>("summary");
    const search = picker?.querySelector<HTMLInputElement>(
      'input[type="search"]',
    );
    if (!picker || !summary || !search)
      throw new Error("Missing Notify controls");
    act(() => {
      summary.click();
    });
    expect(picker.open).toBe(true);

    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(search, "maya");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(picker.textContent).toContain("maya.chen@example.com");
    expect(picker.textContent).not.toContain("sam.rivera@example.com");
    expect(
      search.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      ),
    ).toBe(false);
    act(() => {
      search.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(picker.open).toBe(false);
  } finally {
    builder.close();
  }
});

it("keeps the selected metric in a read-only example from the catalog", () => {
  const builder = renderBuilder(true, "finance.gross_margin_rate");
  try {
    const { container } = builder;
    builder.clickChoice(PROJECT_CHOICE);
    expect(container.textContent).toContain("alerts/example_metric_drop.yml");
    expect(container.querySelector("pre")?.textContent).toContain(
      'metric: "finance.gross_margin_rate"',
    );
    expect(
      container.querySelector<HTMLButtonElement>('button[type="submit"]')
        ?.disabled,
    ).toBe(true);
  } finally {
    builder.close();
  }
});

const TEAM: AlertTeam = {
  role: "finance",
  member_count: 12,
  declared: true,
  editors: [
    { id: "ana", name: "Ana" },
    { id: "bo", name: "Bo" },
  ],
  can_edit: true,
};

it("offers one Who gets it chooser: only me, each team the person edits, then the project file", () => {
  const builder = renderBuilder(false, "sales.net_revenue", undefined, [
    TEAM,
    { ...TEAM, role: "marketing", can_edit: false },
    { ...TEAM, role: "viewer", declared: false },
  ]);
  try {
    const choices = Array.from(
      builder.container.querySelectorAll('input[type="radio"][name$="-scope"]'),
    ).map((input) =>
      (input.closest("label")?.textContent ?? "").replace(/\s+/gu, " ").trim(),
    );
    expect(choices).toEqual([
      "Only me",
      "The Finance team 12 people get it · changed by Ana and Bo",
      "Everyone the project names (a reviewed file)",
    ]);
    expect(builder.container.textContent).not.toContain("Marketing team");
    expect(builder.container.textContent).not.toContain("Shared rule");
    expect(
      builder.container.querySelector(".alert-recipient-picker"),
    ).toBeNull();
    builder.clickChoice(PROJECT_CHOICE);
    expect(
      builder.container.querySelector(".alert-recipient-picker"),
    ).not.toBeNull();
    expect(builder.container.textContent).toContain("Download YAML");
    expect(builder.container.textContent).toContain("mb check");
  } finally {
    builder.close();
  }
});

it("says plainly that only the person gets it when they edit no team", () => {
  const builder = renderBuilder(false, "sales.net_revenue", undefined, [
    { ...TEAM, can_edit: false },
  ]);
  try {
    expect(builder.container.textContent).toContain(
      "Only you get this. You can make team alerts for teams where you are an alert editor.",
    );
    expect(builder.container.textContent).not.toContain("people get it");
  } finally {
    builder.close();
  }
});

it("closes with Cancel", () => {
  const cancel = vi.fn<() => void>();
  const builder = renderBuilder(
    false,
    "sales.net_revenue",
    undefined,
    undefined,
    cancel,
  );
  try {
    builder.clickButton("Cancel");
    expect(cancel).toHaveBeenCalledTimes(1);
  } finally {
    builder.close();
  }
});

it("sets a range on a personal alert and refuses one that points the wrong way", () => {
  const save = vi.fn<(value: PersonalAlertInput) => void>();
  const builder = renderBuilder(false, "sales.net_revenue", save);
  try {
    builder.input("label", "Visitors");
    builder.select("condition", "above");
    builder.input("threshold", "50");
    builder.input("limit", "100");
    builder.submit();
    expect(save).toHaveBeenLastCalledWith({
      label: "Visitors",
      metric: "sales.net_revenue",
      when: { above: 50, at_most: 100 },
      grain: "week",
      severity: "warning",
    });
    builder.input("limit", "50");
    expect(builder.container.querySelector("button[disabled]")).not.toBeNull();
    expect(builder.container.textContent).toContain("Use a number above 50.");
    builder.submit();
    expect(save).toHaveBeenCalledTimes(1);
    builder.select("condition", "below");
    expect(builder.container.textContent).not.toContain("Use a number");
    expect(
      builder.container.querySelector<HTMLInputElement>('input[name="limit"]')
        ?.value,
    ).toBe("");
    builder.input("threshold", "100");
    builder.input("limit", "50");
    builder.submit();
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ when: { below: 100, at_least: 50 } }),
    );
  } finally {
    builder.close();
  }
});

it("writes a range into a shared rule's file", () => {
  const builder = renderBuilder(false, "sales.net_revenue");
  try {
    builder.clickChoice(PROJECT_CHOICE);
    builder.input("name", "visitors_warning");
    builder.select("condition", "above");
    builder.input("threshold", "50");
    builder.input("limit", "100");
    expect(builder.container.querySelector("pre")?.textContent).toContain(
      "when:\n  above: 50\n  at_most: 100\n",
    );
  } finally {
    builder.close();
  }
});

// Saving an edit sends the whole condition, so a range must survive a change
// that does not touch it.
it.each([
  { above: 50, at_most: 100 },
  { below: 50, at_least: 10 },
])("keeps the range %j when only the label changes", (when) => {
  const save = vi.fn<(team: string, input: TeamInput) => void>();
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(
      <AlertRuleBuilder
        demo={false}
        teams={[TEAM]}
        saveTeam={save}
        initial={{
          id: "rule",
          name: "team_rule",
          team: "finance",
          label: "Watch margin",
          metric: "shop.sales",
          when,
          grain: "week",
          severity: "warning",
          filters: [],
          by: null,
          enabled: true,
          revision: "current-revision",
          muted: false,
          can_edit: true,
          created_by: { id: "ana", name: "Ana" },
          latest_change: null,
          last_fired_at: null,
          recipient_count: 12,
          withheld: false,
        }}
      />,
    );
  });
  try {
    const label = container.querySelector<HTMLInputElement>(
      'input[name="label"]',
    );
    if (!label) throw new Error("Missing label");
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(label, "Watch margin closely");
      label.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      container
        .querySelector("form")
        ?.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
    });
    expect(save).toHaveBeenCalledWith(
      "finance",
      expect.objectContaining({ label: "Watch margin closely", when }),
    );
  } finally {
    act(() => {
      root.unmount();
    });
  }
});
