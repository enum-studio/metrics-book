import { PERIOD_LABELS, ConditionText, RuleMetric } from "./alert-rule-summary";
import { TeamAlerts, AlertFailure } from "./team-alerts";
import { AlertGroup, AlertRow } from "./alert-row";
import { Building2, Settings2 } from "lucide-react";
import { api, read } from "../api/client";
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
import { ConfirmButton } from "../admin/ui";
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

/** Turns one alert's delivery to the reader off or back on. */
type Notify = {
  channels: (name: string, chosen?: readonly string[] | null) => string[];
  /** `chosen` is the personal alert's own channel list, where it has one. */
  toggle?: (name: string, chosen?: readonly string[] | null) => void;
  pending?: boolean;
};

function PersonalAlerts({
  alerts,
  notify,
  owner,
  remove,
  removing = false,
}: {
  alerts: PersonalAlert[];
  notify: Notify;
  /** The reader's initials. */
  owner: string;
  remove?: (id: string) => void;
  removing?: boolean;
}) {
  if (alerts.length === 0) return null;
  return (
    <AlertGroup
      title="Made by you"
      // The demo offers nothing to press.
      hint={remove ? "Only you get these." : undefined}
    >
      {alerts.map((alert) => {
        const channels = notify.channels(alert.name, alert.channels);
        return (
          <AlertRow
            key={alert.id}
            title={alert.label}
            detail={
              <>
                <RuleMetric name={alert.metric} /> ·{" "}
                {PERIOD_LABELS[alert.grain]} ·{" "}
                <ConditionText metric={alert.metric} when={alert.when} />
              </>
            }
            meta={alert.enabled ? undefined : "Paused"}
            mark={owner}
            reaches="You"
            channels={channels}
            quiet={!alert.enabled || channels.length === 0}
            notify={{
              label: `Notify me: ${alert.label}`,
              checked: channels.length > 0,
              disabled: !notify.toggle || notify.pending,
              onChange: () => {
                notify.toggle?.(alert.name, alert.channels);
              },
            }}
            actions={
              remove ? (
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
              ) : (
                <a className="mb-button" href="#draft-alert">
                  View example rule
                </a>
              )
            }
          />
        );
      })}
    </AlertGroup>
  );
}

export function DemoAlertRules() {
  const { metric, starter } = alertRulesRoute.useSearch();
  return (
    <AlertRulesContent
      rules={DEMO_ALERT_RULES}
      personal={
        <PersonalAlerts
          alerts={[DEMO_PERSONAL_ALERT]}
          owner="You"
          notify={{
            channels: (_name, chosen) => [...(chosen ?? ["inbox"])],
          }}
        />
      }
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
  notify = { channels: () => [] },
  empty = false,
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
  notify?: Notify;
  /** The reader has no alert yet, so the templates show without the form. */
  empty?: boolean;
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
    <div className="grid min-w-0 gap-6">
      {open && setup}
      {feedback}
      {personal}
      {teamGroups}
      {(rules.length > 0 || demo) && (
        <AlertGroup
          title={demo ? "Example shared rules" : "From your company"}
          hint={
            demo
              ? undefined
              : "Your company set these up. One reaches you only if it names you. The switch turns it off for you alone."
          }
        >
          {rules.map((rule) => {
            const channels = demo
              ? delivery.defaults
              : notify.channels(rule.name);
            return (
              <AlertRow
                key={rule.name}
                title={sentence(rule.name)}
                titleName={rule.name}
                detail={
                  <>
                    <RuleMetric name={rule.metric ?? rule.name} />
                    {rule.grain && ` · ${PERIOD_LABELS[rule.grain]}`}
                    {rule.when && (
                      <>
                        {" · "}
                        <ConditionText
                          metric={rule.metric ?? rule.name}
                          when={rule.when}
                        />
                      </>
                    )}
                  </>
                }
                mark={<Building2 size={15} />}
                reaches="Selected people"
                channels={channels.length ? undefined : channels}
                quiet={channels.length === 0}
                notify={{
                  label: `Notify me: ${sentence(rule.name)}`,
                  checked: channels.length > 0,
                  disabled: !notify.toggle || notify.pending,
                  onChange: () => {
                    notify.toggle?.(rule.name);
                  },
                }}
              />
            );
          })}
        </AlertGroup>
      )}
      {demo && (
        <p className="text-ink-secondary">
          Choose where alerts are sent in{" "}
          <Link className="link" to="/settings/notifications">
            Notification settings
          </Link>
          .
        </p>
      )}
      {(open || empty) && (
        <AlertStarterList metric={metric} selected={starter} />
      )}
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
  /** What a rule had before its switch turned it off; null is the defaults. */
  const [silenced, setSilenced] = useState<Record<string, string[] | null>>({});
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
  const mute = useMutation({
    mutationFn: ({
      name,
      channels,
    }: {
      name: string;
      channels: string[] | null;
    }) => {
      const current = settings.data as NotificationSettings;
      return read(
        api.PUT("/api/v1/me/notification-settings", {
          body: {
            timezone: current.timezone,
            quiet_start: current.quiet_start,
            quiet_end: current.quiet_end,
            digest: current.digest,
            digest_hour: current.digest_hour,
            rule_channels: { [name]: channels },
          },
        }),
      );
    },
    onSuccess: refresh,
  });
  const override = (name: string, own?: readonly string[] | null) =>
    own ?? settings.data?.rule_channels[name] ?? null;
  const chosen: Notify["channels"] = (name, own) => [
    ...(override(name, own) ?? settings.data?.channels ?? []),
  ];
  const notify: Notify = {
    channels: chosen,
    pending: mute.isPending,
    toggle: (name, own) => {
      setNotice(undefined);
      if (chosen(name, own).length > 0) {
        const before = override(name, own);
        setSilenced((value) => ({
          ...value,
          [name]: before && [...before],
        }));
        mute.mutate({ name, channels: [] });
        return;
      }
      // Back to what it had. With no default channel to fall back on, to the
      // inbox, so that on means something.
      const before = silenced[name] ?? null;
      mute.mutate({
        name,
        channels: before ?? (settings.data?.channels.length ? null : ["inbox"]),
      });
    },
  };
  const empty =
    settings.data?.rules.length === 0 &&
    personal.data?.alerts.length === 0 &&
    personal.data.team_alerts.length === 0;
  const initials = (me?.name ?? "")
    .split(/\s+/u)
    .slice(0, 2)
    .map((word) => word.slice(0, 1).toUpperCase())
    .join("");
  return (
    <div className="flex w-full max-w-[82rem] min-w-0 flex-col gap-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="page-title">Alert rules</h1>
        <div className="flex items-center gap-2">
          <Link
            className="icon-button"
            to="/settings/notifications"
            aria-label="Notification settings"
            title="Notification settings"
          >
            <Settings2 size={18} aria-hidden="true" />
          </Link>
          {settings.data && (
            <button
              className="mb-button primary"
              type="button"
              onClick={() => {
                setOpenNew(true);
              }}
            >
              New alert
            </button>
          )}
        </div>
      </header>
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
          notify={notify}
          empty={empty}
          teamGroups={
            personal.data && (
              <TeamAlerts
                teams={personal.data.teams}
                alerts={personal.data.team_alerts}
                notice={setNotice}
                notify={notify}
              />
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
                <>
                  <PersonalAlerts
                    alerts={personal.data.alerts}
                    owner={initials}
                    notify={notify}
                    removing={remove.isPending}
                    remove={(id) => {
                      setNotice(undefined);
                      remove.mutate(id);
                    }}
                  />
                  {empty && (
                    <EmptyState title="No alerts yet">
                      Create an alert to watch a metric.
                    </EmptyState>
                  )}
                  <AlertFailure error={remove.error} />
                </>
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
              <AlertFailure
                error={save.error ?? teamSave.error ?? mute.error}
              />
              {notice && <p role="status">{notice}</p>}
            </>
          }
        />
      )}
    </div>
  );
}
