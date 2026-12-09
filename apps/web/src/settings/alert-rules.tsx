import { PERIOD_LABELS, ConditionText, RuleMetric } from "./alert-rule-summary";
import { CopyValue } from "../shell/page";
import { TeamAlerts, AlertFailure } from "./team-alerts";
import {
  createTeamAlert,
  type Alerts,
  type AlertTeam,
  type TeamInput,
} from "./team-alert-data";
import { EmptyState } from "../shell/states";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { alertRecipientDirectoryQuery } from "../admin/data";
import { ConfirmButton, Page } from "../admin/ui";
import { useState, type ReactNode } from "react";
import { Loading } from "../shell/states";
import { meQuery } from "../shell/theme";
import { sentence } from "../shell/text";
import type { AlertRecipientContext } from "./alert-recipients";
import { AlertRuleBuilder } from "./alert-rule-builder";
import { AlertStarterList } from "./alert-starter-list";
import type { AlertRuleStarter } from "./alert-rule-starters";
import {
  DEMO_ALERT_RULES,
  DEMO_PERSONAL_ALERT,
  isProjectRule,
  notificationSettingsQuery,
  ruleFile,
  type NotificationSettings,
} from "./notification-data";

import {
  createPersonalAlert,
  personalAlertsQuery,
  removePersonalAlert,
  type PersonalAlert,
  type PersonalAlertInput,
} from "./personal-alert-data";

const alertRulesRoute = getRouteApi("/shell/notree/settings/alerts");

function PersonalAlerts({
  alerts,
  remove,
  removing = false,
  onCreate,
}: {
  alerts: PersonalAlert[];
  remove?: (id: string) => void;
  removing?: boolean;
  onCreate?: () => void;
}) {
  return (
    <section
      aria-labelledby="personal-alerts-heading"
      className="rounded-lg border border-border"
    >
      <header className="flex flex-wrap items-start justify-between gap-3 p-4">
        <div>
          <h2 className="section-title" id="personal-alerts-heading">
            Yours
          </h2>
          <p className="text-ink-secondary">Only you get these.</p>
        </div>
        {onCreate ? (
          <button className="mb-button" type="button" onClick={onCreate}>
            Create an alert
          </button>
        ) : (
          <a className="mb-button" href="#draft-alert">
            View example rule
          </a>
        )}
      </header>
      {alerts.length === 0 ? (
        <p className="border-t border-border p-4 text-ink-secondary">
          You haven’t created any personal alerts.
        </p>
      ) : (
        <ul className="divide-y divide-border border-t border-border">
          {alerts.map((alert) => (
            <li
              key={alert.id}
              className="flex flex-wrap items-start justify-between gap-3 px-4 py-3"
            >
              <div className="min-w-0">
                <h3 className="font-medium wrap-anywhere">{alert.label}</h3>
                <p className="text-ink-secondary wrap-anywhere">
                  <RuleMetric name={alert.metric} />
                </p>
                <p className="text-ink-secondary">
                  {PERIOD_LABELS[alert.grain]} ·{" "}
                  <ConditionText metric={alert.metric} when={alert.when} />
                </p>
                <p className="text-ink-secondary">
                  {alert.channels === null
                    ? "Uses notification defaults"
                    : alert.channels.length
                      ? alert.channels
                          .map((channel) => sentence(channel))
                          .join(", ")
                      : "Muted"}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-full border border-border px-2 py-0.5 text-xs text-ink-secondary">
                  {alert.enabled ? "Active" : "Paused"}
                </span>
                {remove && (
                  <ConfirmButton
                    label="Remove"
                    name={`Remove ${alert.label}`}
                    question={`Remove ${alert.label}? Future checks will stop sending it.`}
                    confirm="Remove alert"
                    disabled={removing}
                    onConfirm={() => {
                      remove(alert.id);
                    }}
                  />
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function DemoAlertRules() {
  const { metric, starter } = alertRulesRoute.useSearch();
  return (
    <AlertRulesContent
      rules={DEMO_ALERT_RULES}
      personal={<PersonalAlerts alerts={[DEMO_PERSONAL_ALERT]} />}
      delivery={{
        available: ["inbox", "email", "slack"],
        defaults: ["inbox", "email"],
      }}
      demo
      open
      metric={metric}
      starter={starter}
    />
  );
}

function AlertRulesContent({
  rules,
  demo = false,
  open = false,
  onClose,
  metric,
  starter,
  personal,
  delivery,
  recipients,
  savePersonal,
  saving = false,
  revision = 0,
  feedback,
  teams = [],
  teamGroups,
  saveTeam,
  summary,
}: {
  rules: NotificationSettings["rules"];
  demo?: boolean;
  open?: boolean;
  onClose?: () => void;
  metric?: string;
  starter?: AlertRuleStarter;
  personal: ReactNode;
  delivery: { available: string[]; defaults: string[] };
  recipients?: AlertRecipientContext;
  savePersonal?: (input: PersonalAlertInput) => void;
  saving?: boolean;
  revision?: number;
  feedback?: ReactNode;
  teams?: AlertTeam[];
  teamGroups?: ReactNode;
  saveTeam?: (role: string, input: TeamInput) => void;
  summary?: ReactNode;
}) {
  const setup = (
    <div className="grid max-w-[46rem] gap-4">
      <AlertRuleBuilder
        onCancel={demo ? undefined : onClose}
        key={`${metric ?? ""}:${starter ?? ""}:${String(revision)}`}
        demo={demo}
        teams={teams}
        saveTeam={saveTeam}
        metric={metric}
        starter={starter}
        delivery={delivery}
        recipients={recipients}
        savePersonal={savePersonal}
        saving={saving}
      />
    </div>
  );
  return (
    <div className="grid max-w-[64rem] gap-5">
      {summary}
      {open && setup}
      {feedback}
      {personal}
      {teamGroups}
      {(rules.length > 0 || demo) && (
        <section
          aria-labelledby="alert-rules-heading"
          className="rounded-lg border border-border"
        >
          <header className="flex flex-wrap items-start justify-between gap-3 p-4">
            <div>
              <h2 className="section-title" id="alert-rules-heading">
                {demo ? "Example shared rules" : "From the project"}
              </h2>
              <p className="mt-1 text-ink-secondary">
                {demo
                  ? "Rules that the workspace can send to selected recipients."
                  : "Set in the project's files. You get these as the metric's owner."}
              </p>
            </div>
          </header>
          {rules.length === 0 ? (
            <p className="border-t border-border p-4 text-ink-secondary">
              No shared rules are available to you yet.
            </p>
          ) : (
            <ul className="divide-y divide-border border-t border-border">
              {rules.map((rule) => (
                <li
                  key={rule.name}
                  className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-4 py-3"
                >
                  <div className="min-w-0">
                    <h3 className="font-medium wrap-anywhere" title={rule.name}>
                      {sentence(rule.name)}
                    </h3>
                    <p className="wrap-anywhere text-ink-secondary">
                      <RuleMetric name={rule.metric ?? rule.name} />
                    </p>
                    {(rule.when || rule.grain) && (
                      <p className="wrap-anywhere text-ink-secondary">
                        {rule.grain && PERIOD_LABELS[rule.grain]}
                        {rule.grain && rule.when && " · "}
                        {rule.when && (
                          <ConditionText
                            metric={rule.metric ?? rule.name}
                            when={rule.when}
                          />
                        )}
                      </p>
                    )}
                  </div>
                  <div className="grid gap-2">
                    <code className="wrap-anywhere">{ruleFile(rule)}</code>
                    <CopyValue
                      label="Propose a change"
                      value={`Ask your agent to draft a change to ${ruleFile(rule)}`}
                      name={`Copy the request to change ${ruleFile(rule)}`}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      <AlertStarterList metric={metric} selected={starter} />
      <p className="text-ink-secondary">
        Choose where alerts are sent in{" "}
        <Link className="link" to="/settings/notifications">
          Notification settings
        </Link>
        .
      </p>
    </div>
  );
}

export default function AlertRules() {
  const client = useQueryClient();
  const settings = useQuery(notificationSettingsQuery);
  const personal = useQuery(personalAlertsQuery);
  const { data: me } = useQuery(meQuery);
  const [showDirectory, setShowDirectory] = useState(false);
  const directory = useQuery({
    ...alertRecipientDirectoryQuery,
    enabled: showDirectory && me?.kind === "person",
  });
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState<string>();
  const [openNew, setOpenNew] = useState(false);
  const navigate = useNavigate();
  const { metric, starter } = alertRulesRoute.useSearch();
  const open = openNew || Boolean(metric || starter);
  const closeForm = () => {
    setOpenNew(false);
    if (metric || starter)
      void navigate({ to: "/settings/alerts", search: {}, replace: true });
  };
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: personalAlertsQuery.queryKey }),
      client.invalidateQueries({
        queryKey: notificationSettingsQuery.queryKey,
      }),
    ]);
  const save = useMutation({
    mutationFn: createPersonalAlert,
    onSuccess: async (created) => {
      client.setQueryData<Alerts>(personalAlertsQuery.queryKey, (data) =>
        data ? { ...data, alerts: [created, ...data.alerts] } : undefined,
      );
      setNotice("Personal alert is active.");
      closeForm();
      setRevision((value) => value + 1);
      await refresh();
    },
  });
  const teamSave = useMutation({
    mutationFn: ({ role, input }: { role: string; input: TeamInput }) =>
      createTeamAlert(role, {
        label: input.label,
        metric: input.metric,
        when: input.when,
        grain: input.grain,
        severity: input.severity,
      }),
    onSuccess: async ({ alert }) => {
      setNotice(
        `Created ${alert.label ?? "the alert"}. All ${String(alert.recipient_count)} people in ${sentence(alert.team)} get it.`,
      );
      setRevision((value) => value + 1);
      closeForm();
      await refresh();
    },
  });
  const remove = useMutation({
    mutationFn: removePersonalAlert,
    onSuccess: async (_result, id) => {
      client.setQueryData<Alerts>(personalAlertsQuery.queryKey, (data) =>
        data
          ? { ...data, alerts: data.alerts.filter((alert) => alert.id !== id) }
          : undefined,
      );
      setNotice("Personal alert removed.");
      await refresh();
    },
  });
  const projectRules = settings.data?.rules.filter(isProjectRule) ?? [];
  const reach =
    (personal.data?.alerts.length ?? 0) +
    (personal.data?.team_alerts.length ?? 0) +
    projectRules.length;
  return (
    <Page
      title="Alert rules"
      note="Alert rules decide which changes and thresholds trigger a notification."
    >
      {settings.isPending ? (
        <Loading what="alert rules" />
      ) : settings.isError ? (
        <AlertFailure error={settings.error} />
      ) : (
        <AlertRulesContent
          open={open}
          onClose={closeForm}
          teams={personal.data?.teams}
          saveTeam={(role, input) => {
            teamSave.mutate({ role, input });
          }}
          teamGroups={
            personal.data && (
              <TeamAlerts
                teams={personal.data.teams}
                alerts={personal.data.team_alerts}
                notice={setNotice}
              />
            )
          }
          summary={
            personal.data && (
              <div className="flex flex-wrap items-center justify-between gap-3">
                {reach > 0 ? (
                  <p className="text-ink-secondary">
                    {reachSentence(
                      personal.data.alerts.length,
                      personal.data.team_alerts.length,
                      projectRules.length,
                    )}
                  </p>
                ) : (
                  <span />
                )}
                <button
                  className="mb-button"
                  type="button"
                  onClick={() => {
                    setOpenNew(true);
                  }}
                >
                  New alert
                </button>
              </div>
            )
          }
          rules={settings.data.rules.filter(isProjectRule)}
          metric={metric}
          starter={starter}
          personal={
            <>
              {personal.isPending ? (
                <Loading what="alerts" />
              ) : personal.isError ? (
                <AlertFailure error={personal.error} />
              ) : (
                (() => {
                  const { alerts } = personal.data;
                  return (
                    <>
                      {alerts.length > 0 && (
                        <PersonalAlerts
                          alerts={alerts}
                          onCreate={() => {
                            setOpenNew(true);
                          }}
                          removing={remove.isPending}
                          remove={(id) => {
                            setNotice(undefined);
                            remove.mutate(id);
                          }}
                        />
                      )}
                      {alerts.length === 0 &&
                        personal.data.team_alerts.length === 0 &&
                        settings.data.rules.length === 0 && (
                          <EmptyState title="No alerts yet">
                            Create an alert to watch a metric.
                          </EmptyState>
                        )}
                      <AlertFailure error={remove.error} />
                    </>
                  );
                })()
              )}
            </>
          }
          delivery={{
            available: settings.data.available_channels,
            defaults: settings.data.channels,
          }}
          recipients={{
            me: me?.kind === "person" ? me : undefined,
            people: directory.data?.people,
            roles: directory.data?.roles,
            status:
              showDirectory && me?.kind === "person"
                ? directory.status
                : undefined,
            load: () => {
              setShowDirectory(true);
            },
          }}
          savePersonal={(input) => {
            setNotice(undefined);
            save.mutate(input);
          }}
          saving={save.isPending || teamSave.isPending}
          revision={revision}
          feedback={
            <>
              <AlertFailure error={save.error ?? teamSave.error} />
              {notice && <p role="status">{notice}</p>}
            </>
          }
        />
      )}
    </Page>
  );
}

/** How many alerts reach a person, and from where. */
export function reachSentence(own: number, team: number, project: number) {
  const reach = own + team + project;
  return `${String(reach)} ${reach === 1 ? "alert reaches" : "alerts reach"} you: ${String(own)} of your own, ${String(team)} from your teams, ${String(project)} from the project.`;
}
