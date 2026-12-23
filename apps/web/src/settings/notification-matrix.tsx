import {
  Bell,
  CircleHelp,
  ClipboardList,
  Hash,
  Inbox,
  type LucideIcon,
  Mail,
} from "lucide-react";
import { useId } from "react";
import { sentence } from "../shell/text";
import type { NotificationSettings } from "./notification-data";
import { WITHHELD_ALERT } from "./team-alert-data";

const CHANNELS = [
  { name: "inbox", label: "Inbox", Icon: Inbox },
  { name: "email", label: "Email", Icon: Mail },
  { name: "slack", label: "Slack", Icon: Hash },
];

type Alert = Pick<
  NotificationSettings["rules"][number],
  "name" | "label" | "metric" | "severity" | "source" | "team" | "withheld"
>;

export function NotificationMatrix({
  defaults,
  available,
  rules,
  questions = [],
  work = [],
  overrides,
  editable,
  changeDefaults,
  changeRule,
  mutedTeamRules,
}: {
  defaults: string[];
  available: string[];
  rules: Alert[];
  /** Question events, chosen like rules under their own names. */
  questions?: { name: string; label: string }[];
  /**
   * The kinds of work in the person's apps, chosen likewise. Only email and
   * Slack are a choice: the inbox lists what waits whatever is chosen.
   */
  work?: NonNullable<NotificationSettings["work"]>;
  overrides: Record<string, string[]>;
  editable: boolean;
  changeDefaults: (channels: string[]) => void;
  changeRule: (rule: string, channels: string[] | null) => void;
  /** Names of team rules this person muted; a mute outranks any channel choice. */
  mutedTeamRules?: ReadonlySet<string>;
}) {
  const titleId = useId();
  const channels = CHANNELS.filter(({ name }) => available.includes(name));
  const sent = channels.some(({ name }) => name !== "inbox");
  function cells(
    label: string,
    selected: string[],
    change: (channels: string[]) => void,
    listed = false,
  ) {
    return channels.map((channel) => {
      if (listed && channel.name === "inbox")
        return (
          <td key={channel.name} className="text-center">
            <span className="notification-description">Always</span>
          </td>
        );
      const checked = selected.includes(channel.name);
      return (
        <td key={channel.name}>
          <label className="notification-choice">
            <input
              className="notification-checkbox"
              type="checkbox"
              aria-label={`${channel.label} for ${label}`}
              checked={checked}
              onChange={(event) => {
                change(
                  event.target.checked
                    ? [...selected, channel.name]
                    : selected.filter((item) => item !== channel.name),
                );
              }}
            />
          </label>
        </td>
      );
    });
  }

  /** Events chosen like rules under one heading; `listed` ones are in the inbox anyway. */
  function eventRows(
    heading: string,
    Icon: LucideIcon,
    events: { name: string; label: string }[],
    listed = false,
  ) {
    const chosen = (names: string[]) =>
      listed ? names.filter((name) => name !== "inbox") : names;
    return (
      <>
        <tr>
          <th scope="colgroup" colSpan={channels.length + 1}>
            <span className="notification-label flex items-center gap-2">
              <Icon size={15} aria-hidden="true" />
              {heading}
            </span>
          </th>
        </tr>
        {events.map((event) => {
          const override = Object.hasOwn(overrides, event.name)
            ? overrides[event.name]
            : undefined;
          const selected = chosen(override ?? defaults);
          return (
            <tr key={event.name} data-notification-rule={event.name}>
              <th scope="row">
                <span className="notification-label">{event.label}</span>
                <span className="notification-description">
                  {override
                    ? selected.length > 0
                      ? "Custom"
                      : "Muted"
                    : "Uses defaults"}
                </span>
                {editable && override && (
                  <span className="notification-rule-actions">
                    <button
                      type="button"
                      className="link"
                      aria-label={`Use defaults for ${event.label}`}
                      onClick={() => {
                        changeRule(event.name, null);
                      }}
                    >
                      Use defaults
                    </button>
                  </span>
                )}
              </th>
              {cells(
                event.label,
                selected,
                (choice) => {
                  changeRule(event.name, choice);
                },
                listed,
              )}
            </tr>
          );
        })}
      </>
    );
  }

  return (
    <section className="notification-section" aria-labelledby={titleId}>
      <header className="notification-section-header">
        <Bell
          size={19}
          aria-hidden="true"
          className="notification-section-icon"
        />
        <div>
          <h2 className="section-title" id={titleId}>
            Alert delivery
          </h2>
          <p className="text-ink-secondary">
            Choose your default channels and override them for individual
            alerts.
          </p>
        </div>
      </header>
      <table className="notification-matrix" aria-labelledby={titleId}>
        <thead>
          <tr>
            <th scope="col">Alert</th>
            {channels.map(({ name, label, Icon }) => (
              <th
                scope="col"
                key={name}
                className="notification-channel-column"
              >
                <span>
                  <Icon size={15} aria-hidden="true" />
                  {label}
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr className="notification-defaults">
            <th scope="row">
              <span className="notification-label">Default channels</span>
              <span className="notification-description">
                For alerts without their own choices
              </span>
            </th>
            {cells("default channels", defaults, changeDefaults)}
          </tr>
          {rules.map((rule) => {
            const name =
              rule.source === "team"
                ? `${sentence(rule.team ?? "")} team · ${rule.withheld ? WITHHELD_ALERT.toLowerCase() : (rule.label ?? sentence(rule.name))}`
                : (rule.label ?? sentence(rule.name));
            const override = Object.hasOwn(overrides, rule.name)
              ? overrides[rule.name]
              : undefined;
            const selected = override ?? defaults;
            return (
              <tr key={rule.name}>
                <th scope="row">
                  <span
                    className="notification-label"
                    title={rule.metric ?? undefined}
                  >
                    {name}
                  </span>
                  <span
                    className="notification-description"
                    title={rule.metric ?? undefined}
                  >
                    {rule.source === "personal" ? "Personal · " : ""}
                    {sentence(rule.severity)} ·{" "}
                    {mutedTeamRules?.has(rule.name)
                      ? "Muted for you"
                      : override
                        ? override.length > 0
                          ? "Custom"
                          : "Muted"
                        : "Uses defaults"}
                  </span>
                  {editable && (
                    <span className="notification-rule-actions">
                      {override && (
                        <button
                          type="button"
                          className="link"
                          aria-label={`Use defaults for ${name}`}
                          onClick={() => {
                            changeRule(rule.name, null);
                          }}
                        >
                          Use defaults
                        </button>
                      )}
                      {(!override || selected.length > 0) && (
                        <button
                          type="button"
                          className="link"
                          aria-label={`Mute ${name}`}
                          onClick={() => {
                            changeRule(rule.name, []);
                          }}
                        >
                          Mute
                        </button>
                      )}
                    </span>
                  )}
                </th>
                {cells(name, selected, (choice) => {
                  changeRule(rule.name, choice);
                })}
              </tr>
            );
          })}
        </tbody>
        {questions.length > 0 && (
          <tbody data-notification-questions>
            {eventRows("Questions", CircleHelp, questions)}
          </tbody>
        )}
        {sent && work.length > 0 && (
          <tbody data-notification-work>
            {eventRows(
              "Work in your apps",
              ClipboardList,
              work.map(({ name, app_label, label }) => ({
                name,
                label: `${app_label}: ${label}`,
              })),
              true,
            )}
          </tbody>
        )}
      </table>
      {rules.length === 0 && (
        <p className="notification-no-alerts text-ink-secondary">
          No alert rules are available to you.
        </p>
      )}
    </section>
  );
}
