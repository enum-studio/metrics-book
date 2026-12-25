import { Link } from "@tanstack/react-router";
import { Select } from "../shell/page";
import { Clock3 } from "lucide-react";
import { useId, useState, type SubmitEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, read, ApiError } from "../api/client";
import type { paths } from "../api/schema";
import {
  notificationSettingsQuery,
  type NotificationSettings,
} from "./notification-data";
import { Page } from "../admin/ui";
import { ErrorState, Loading, RefusalState } from "../shell/states";
import { personalAlertsQuery } from "./personal-alert-data";
import { NotificationMatrix } from "./notification-matrix";
import { AlertStarterList } from "./alert-starter-list";
import "./notifications.css";

type Input =
  paths["/api/v1/me/notification-settings"]["put"]["requestBody"]["content"]["application/json"];

const DIGEST_LABELS = { off: "Send each notification", daily: "Daily digest" };

export function AlertSetupLink() {
  return (
    <div className="grid max-w-[46rem] gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-ink-secondary">
          Choose what triggers an alert.
        </span>
        <Link className="mb-button shrink-0" to="/settings/alerts">
          Set up alerts
        </Link>
      </div>
      <AlertStarterList />
    </div>
  );
}

export function NotificationForm({
  settings,
  saving,
  save,
  mutedTeamRules,
}: {
  settings: NotificationSettings;
  saving: boolean;
  save?: (settings: Input) => void;
  mutedTeamRules?: ReadonlySet<string>;
}) {
  const [value, setValue] = useState(settings);
  const [defaultChannels, changeDefaults] = useState<string[] | null>(null);
  const defaults = defaultChannels ?? settings.channels;
  const [ruleChanges, setRuleChanges] = useState<
    Record<string, string[] | null>
  >({});
  const routable = new Set([
    ...settings.rules.map(({ name }) => name),
    ...settings.questions.map(({ name }) => name),
    ...(settings.work ?? []).map(({ name }) => name),
  ]);
  const overrides = Object.fromEntries(
    [...routable].flatMap((name) => {
      const channels = Object.hasOwn(ruleChanges, name)
        ? ruleChanges[name]
        : Object.hasOwn(settings.rule_channels, name)
          ? settings.rule_channels[name]
          : undefined;
      return channels ? [[name, channels]] : [];
    }),
  );
  function changeRule(rule: string, channels: string[] | null) {
    setRuleChanges((previous) => ({ ...previous, [rule]: channels }));
  }
  const id = useId();
  const daily = value.digest === "daily";
  const hasQuietHours = value.quiet_start !== null || value.quiet_end !== null;
  const changes = Object.fromEntries(
    Object.entries(ruleChanges).filter(([name, selection]) => {
      if (!routable.has(name)) return false;
      const current = Object.hasOwn(settings.rule_channels, name)
        ? (settings.rule_channels[name] ?? null)
        : null;
      return selection === null || current === null
        ? selection !== current
        : selection.length !== current.length ||
            selection.some((channel) => !current.includes(channel));
    }),
  );
  const defaultsChanged =
    defaults.length !== settings.channels.length ||
    defaults.some((channel) => !settings.channels.includes(channel));
  const changed =
    defaultsChanged ||
    Object.keys(changes).length > 0 ||
    value.timezone !== settings.timezone ||
    value.quiet_start !== settings.quiet_start ||
    value.quiet_end !== settings.quiet_end ||
    value.digest !== settings.digest ||
    value.digest_hour !== settings.digest_hour;
  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!save || !changed || saving) return;
    save({
      ...(defaultsChanged && { channels: defaults }),
      timezone: value.timezone,
      quiet_start: value.quiet_start,
      quiet_end: value.quiet_end,
      digest: value.digest,
      digest_hour: value.digest_hour,
      ...(Object.keys(changes).length > 0 && { rule_channels: changes }),
    });
  }
  return (
    <form className="notification-form" onSubmit={submit}>
      <fieldset disabled={saving || !save} className="notification-sections">
        <legend className="sr-only">Notification preferences</legend>
        <NotificationMatrix
          available={settings.available_channels}
          defaults={defaults}
          rules={settings.rules}
          questions={settings.questions}
          work={settings.work}
          overrides={overrides}
          editable={Boolean(save)}
          mutedTeamRules={mutedTeamRules}
          changeDefaults={changeDefaults}
          changeRule={changeRule}
        />
        <section
          className="notification-section"
          aria-label="Delivery schedule"
        >
          <header className="notification-section-header">
            <Clock3
              size={19}
              aria-hidden="true"
              className="notification-section-icon"
            />
            <div>
              <h2 className="section-title">Delivery schedule</h2>
              <p className="text-ink-secondary">
                Email and Slack follow this schedule. Inbox alerts appear as
                they happen.
              </p>
            </div>
          </header>
          <div className="notification-row notification-schedule-row">
            <label
              className="notification-label"
              htmlFor={save ? `${id}-digest` : undefined}
            >
              Frequency
            </label>
            {save ? (
              <Select
                id={`${id}-digest`}
                className="notification-control"
                value={value.digest}
                onChange={(event) => {
                  setValue({ ...value, digest: event.target.value });
                }}
              >
                <option value="off">{DIGEST_LABELS.off}</option>
                <option value="daily">{DIGEST_LABELS.daily}</option>
              </Select>
            ) : (
              <span className="notification-value">
                {daily ? DIGEST_LABELS.daily : DIGEST_LABELS.off}
              </span>
            )}
          </div>
          {daily && (
            <div className="notification-row notification-schedule-row">
              <label
                className="notification-label"
                htmlFor={save ? `${id}-digest-hour` : undefined}
              >
                Digest hour
              </label>
              {save ? (
                <input
                  className="field notification-control"
                  id={`${id}-digest-hour`}
                  type="number"
                  min={0}
                  max={23}
                  value={value.digest_hour}
                  onChange={(event) => {
                    setValue({
                      ...value,
                      digest_hour: Number(event.target.value),
                    });
                  }}
                />
              ) : (
                <span className="notification-value">
                  {String(value.digest_hour).padStart(2, "0")}:00
                </span>
              )}
            </div>
          )}
          <div className="notification-row notification-schedule-row">
            <label
              className="notification-label"
              htmlFor={save ? `${id}-timezone` : undefined}
            >
              Time zone
            </label>
            {save ? (
              <input
                className="field notification-control"
                id={`${id}-timezone`}
                value={value.timezone}
                onChange={(event) => {
                  setValue({ ...value, timezone: event.target.value });
                }}
                required
              />
            ) : (
              <span className="notification-value">{value.timezone}</span>
            )}
          </div>
          <div className="notification-row notification-schedule-row">
            <div>
              <div className="notification-label">Quiet hours</div>
              <p className="notification-description">
                Delivery resumes when quiet hours end.
              </p>
            </div>
            {save ? (
              <div className="notification-quiet-controls">
                <div className="notification-time-range">
                  <label>
                    <span className="notification-description">Start</span>
                    <input
                      className="field"
                      type="time"
                      required={hasQuietHours}
                      aria-label="Quiet hours start"
                      value={value.quiet_start ?? ""}
                      onChange={(event) => {
                        setValue({
                          ...value,
                          quiet_start: event.target.value || null,
                        });
                      }}
                    />
                  </label>
                  <label>
                    <span className="notification-description">End</span>
                    <input
                      className="field"
                      type="time"
                      required={hasQuietHours}
                      aria-label="Quiet hours end"
                      value={value.quiet_end ?? ""}
                      onChange={(event) => {
                        setValue({
                          ...value,
                          quiet_end: event.target.value || null,
                        });
                      }}
                    />
                  </label>
                </div>
                {hasQuietHours && (
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      setValue({
                        ...value,
                        quiet_start: null,
                        quiet_end: null,
                      });
                    }}
                  >
                    Turn off quiet hours
                  </button>
                )}
              </div>
            ) : (
              <span className="notification-value">
                {value.quiet_start && value.quiet_end
                  ? `${value.quiet_start} to ${value.quiet_end}`
                  : "Off"}
              </span>
            )}
          </div>
        </section>
        {save && (
          <div className="notification-actions">
            <button
              type="submit"
              className="mb-button primary notification-save"
              disabled={saving || !changed}
            >
              {saving ? "Saving…" : "Save notifications"}
            </button>
          </div>
        )}
      </fieldset>
    </form>
  );
}
export default function Notifications() {
  const client = useQueryClient();
  const settings = useQuery(notificationSettingsQuery);
  // Mutes live with the team alerts; a failed read only drops the "Muted" label.
  const alerts = useQuery(personalAlertsQuery);
  const mutedTeamRules = new Set(
    alerts.data?.team_alerts
      .filter((alert) => alert.muted)
      .map((alert) => alert.name),
  );
  const [savedVersion, setSavedVersion] = useState(0);
  const save = useMutation({
    mutationFn: (body: Input) =>
      read(api.PUT("/api/v1/me/notification-settings", { body })),
    onSuccess: (data) => {
      client.setQueryData(notificationSettingsQuery.queryKey, data);
      setSavedVersion((version) => version + 1);
    },
  });
  return (
    <Page
      title="Notifications"
      note="Choose how and when Metrics Book tells you about alerts."
    >
      {settings.isPending ? (
        <Loading what="notification settings" />
      ) : settings.error ? (
        settings.error instanceof ApiError && settings.error.status === 403 ? (
          <RefusalState error={settings.error} />
        ) : (
          <ErrorState error={settings.error} />
        )
      ) : (
        <NotificationForm
          key={savedVersion}
          settings={settings.data}
          mutedTeamRules={mutedTeamRules}
          saving={save.isPending}
          save={(body) => {
            save.mutate(body);
          }}
        />
      )}
      {save.error && <ErrorState error={save.error} />}
      {save.isSuccess && <p role="status">Notification settings saved.</p>}
      <AlertSetupLink />
    </Page>
  );
}
