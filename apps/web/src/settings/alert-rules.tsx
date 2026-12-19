import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { Building2, Plus, Settings2 } from "lucide-react";
import { useState, type ReactNode } from "react";
import { api, read } from "../api/client";
import { EmptyState, Loading } from "../shell/states";
import { sentence } from "../shell/text";
import { meQuery } from "../shell/theme";
import { AlertEditor, type EditorSubject } from "./alert-editor";
import {
  alertPreviewQuery,
  isOver,
  savedPreviewInput,
  type AlertPreviewInput,
} from "./alert-preview-data";
import {
  AlertGroup,
  AlertRow,
  RuleNumbers,
  RuleSentence,
  type RuleShape,
} from "./alert-row";
import { AlertStarterList } from "./alert-starter-list";
import { channelTrouble } from "./channel-states";
import { AlertView, type OpenRule } from "./alert-view";
import { messageLimitText } from "./alert-words";
import { useFilterWords } from "./alert-filters";
import {
  DEMO_ALERT_RULES,
  DEMO_PERSONAL_ALERT,
  isProjectRule,
  notificationSettingsQuery,
  type NotificationSettings,
} from "./notification-data";
import { personalAlertsQuery, type PersonalAlert } from "./personal-alert-data";
import {
  AlertFailure,
  TeamAlerts,
  teamPreviewInput,
  teamShape,
  type OpenTeamAlert,
} from "./team-alerts";
import {
  isVisible,
  type AlertTeam,
  type VisibleTeamAlert,
} from "./team-alert-data";

const alertRulesRoute = getRouteApi("/shell/notree/settings/alerts");

type ProjectRule = NotificationSettings["rules"][number];

/** Turns one alert's delivery to the reader off or back on. */
type Notify = {
  channels: (name: string, chosen?: readonly string[] | null) => string[];
  /** `chosen` is the personal alert's own channel list, where it has one. */
  toggle?: (name: string, chosen?: readonly string[] | null) => void;
  pending?: boolean;
};

/** What the sheet holds: an alert to edit, or one opened to read. */
type Sheet =
  | { kind: "edit"; subject: EditorSubject; opener: HTMLElement | null }
  | { kind: "open"; rule: OpenRule; opener: HTMLElement | null };

const personalShape = (alert: PersonalAlert): RuleShape => ({
  metric: alert.metric,
  when: alert.when,
  grain: alert.grain,
});

export const personalPreviewInput = (alert: PersonalAlert) =>
  savedPreviewInput({ kind: "personal", id: alert.id });

/** A project rule's shape, where it names one the screen can draw. */
function projectShape(rule: ProjectRule): RuleShape | null {
  if (!rule.metric || !rule.when || !rule.grain) return null;
  return { metric: rule.metric, when: rule.when, grain: rule.grain };
}

export const projectPreviewInput = (rule: ProjectRule) => {
  const shape = projectShape(rule);
  return shape && !("outside" in shape.when)
    ? savedPreviewInput({ kind: "project", name: rule.name })
    : null;
};

const initialsOf = (name: string) =>
  name
    .split(/\s+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word.slice(0, 1).toUpperCase())
    .join("") || "You";

function PersonalAlerts({
  alerts,
  notify,
  owner,
  onOpen,
  previews = true,
}: {
  alerts: PersonalAlert[];
  notify: Notify;
  /** The reader's initials. */
  owner: string;
  onOpen?: (alert: PersonalAlert, opener: HTMLElement) => void;
  /** The demo reads no numbers. */
  previews?: boolean;
}) {
  if (alerts.length === 0) return null;
  return (
    <AlertGroup title="Made by you" hint="Only you get these.">
      {alerts.map((alert) => {
        const channels = notify.channels(alert.name, alert.channels);
        const quiet = !alert.enabled || channels.length === 0;
        return (
          <AlertRow
            key={alert.id}
            title={alert.label}
            detail={
              <RuleSentence
                rule={{
                  ...personalShape(alert),
                  filters: alert.filters,
                  by: alert.by,
                }}
              />
            }
            meta={alert.enabled ? undefined : "Paused"}
            numbers={
              previews ? (
                <RuleNumbers
                  input={personalPreviewInput(alert)}
                  rule={personalShape(alert)}
                  quiet={quiet}
                />
              ) : undefined
            }
            marks={[owner]}
            reaches="You"
            channels={channels}
            quiet={quiet}
            onOpen={
              onOpen
                ? (opener) => {
                    onOpen(alert, opener);
                  }
                : undefined
            }
            notify={{
              label: `Notify me: ${alert.label}`,
              checked: channels.length > 0,
              disabled: !notify.toggle || notify.pending,
              onChange: () => {
                notify.toggle?.(alert.name, alert.channels);
              },
            }}
          />
        );
      })}
    </AlertGroup>
  );
}

function ProjectAlerts({
  rules,
  notify,
  onOpen,
  demo = false,
}: {
  rules: ProjectRule[];
  notify: Notify;
  onOpen?: (rule: ProjectRule, opener: HTMLElement) => void;
  demo?: boolean;
}) {
  if (rules.length === 0) return null;
  return (
    <AlertGroup
      title={demo ? "Example shared rules" : "From your company"}
      hint={
        demo
          ? undefined
          : "Your company set these up. One reaches you only if it names you. The switch turns it off for you alone."
      }
    >
      {rules.map((rule) => {
        const channels = notify.channels(rule.name);
        const shape = projectShape(rule);
        const quiet = channels.length === 0;
        return (
          <AlertRow
            key={rule.name}
            title={sentence(rule.name)}
            titleName={rule.name}
            detail={shape ? <RuleSentence rule={shape} /> : undefined}
            meta={channelTrouble(rule.slack_channels)}
            numbers={
              shape && !demo ? (
                <RuleNumbers
                  input={projectPreviewInput(rule)}
                  rule={shape}
                  quiet={quiet}
                />
              ) : undefined
            }
            marks={[<Building2 key="company" size={14} />]}
            reaches="Selected people"
            channels={channels}
            quiet={quiet}
            onOpen={
              onOpen && shape
                ? (opener) => {
                    onOpen(rule, opener);
                  }
                : undefined
            }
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
  );
}

/** The public demo: the example rules, with no numbers and nothing to save. */
export function DemoAlertRules() {
  const defaults = ["inbox", "email"];
  const notify: Notify = {
    channels: (_name, chosen) => [...(chosen ?? defaults)],
  };
  return (
    <div className="grid min-w-0 gap-6">
      <PersonalAlerts
        alerts={[DEMO_PERSONAL_ALERT]}
        owner="You"
        notify={notify}
        previews={false}
      />
      <ProjectAlerts rules={DEMO_ALERT_RULES} notify={notify} demo />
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

/** How many of the reader's alerts are over their limit in the latest period. */
function useOverCount(inputs: readonly AlertPreviewInput[]) {
  return useQueries({
    queries: inputs.map((input) => alertPreviewQuery(input)),
    combine: (results) =>
      results.filter((result) => isOver(result.data)).length,
  });
}

export default function AlertRules() {
  const client = useQueryClient();
  const settings = useQuery(notificationSettingsQuery);
  const personal = useQuery(personalAlertsQuery);
  const { data: me } = useQuery(meQuery);
  const filterWords = useFilterWords();
  const [notice, setNotice] = useState<string>();
  const [sheet, setSheet] = useState<Sheet | null>(null);
  /** What a rule had before its switch turned it off; null is the defaults. */
  const [silenced, setSilenced] = useState<Record<string, string[] | null>>({});
  const navigate = useNavigate();
  const { metric, starter, alert, period } = alertRulesRoute.useSearch();
  const closeSheet = () => {
    setSheet(null);
    if (metric || starter || alert)
      void navigate({ to: "/settings/alerts", search: {}, replace: true });
  };
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: personalAlertsQuery.queryKey }),
      client.invalidateQueries({
        queryKey: notificationSettingsQuery.queryKey,
      }),
    ]);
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
  const projectRules = settings.data?.rules.filter(isProjectRule) ?? [];
  const personalAlerts = personal.data?.alerts ?? [];
  const teamAlerts = personal.data?.team_alerts ?? [];
  const teams = personal.data?.teams ?? [];
  // Only the rules that still reach the reader count, as only their rows are red.
  const reaching = (name: string, own?: readonly string[] | null) =>
    notify.channels(name, own).length > 0;
  const inputs = [
    ...personalAlerts
      .filter((alert) => alert.enabled && reaching(alert.name, alert.channels))
      .map(personalPreviewInput),
    ...teamAlerts
      .filter((alert) => alert.enabled && !alert.muted && reaching(alert.name))
      .map(teamPreviewInput),
    ...projectRules
      .filter((rule) => reaching(rule.name))
      .map(projectPreviewInput),
  ].filter((input): input is AlertPreviewInput => input !== null);
  const over = useOverCount(inputs);
  const empty =
    personal.isSuccess &&
    settings.data?.rules.length === 0 &&
    personalAlerts.length === 0 &&
    teamAlerts.length === 0;
  const myName = me?.kind === "person" ? me.name : "";
  const initials = initialsOf(myName);
  const edit = (subject: EditorSubject, opener: HTMLElement | null) => {
    setNotice(undefined);
    setSheet({ kind: "edit", subject, opener });
  };
  const personalRule = (
    alert: PersonalAlert,
    opener: HTMLElement | null,
  ): OpenRule => ({
    title: alert.label,
    name: alert.name,
    shape: personalShape(alert),
    input: personalPreviewInput(alert),
    filtersText: alert.filters.map(filterWords).join(", ").toLowerCase(),
    messageLimit: alert.max_messages
      ? messageLimitText(alert.max_messages, "you")
      : undefined,
    onEdit: () => {
      edit({ kind: "personal", alert }, opener);
    },
  });
  const teamRule = (
    alert: VisibleTeamAlert,
    team: AlertTeam,
    opener: HTMLElement | null,
  ): OpenRule => ({
    title: alert.label,
    name: alert.name,
    shape: teamShape(alert),
    input: teamPreviewInput(alert),
    filtersText: (alert.filters ?? [])
      .map(filterWords)
      .join(", ")
      .toLowerCase(),
    messageLimit: alert.max_messages
      ? messageLimitText(alert.max_messages, "each person")
      : undefined,
    onEdit: alert.can_edit
      ? () => {
          edit({ kind: "team", alert, team }, opener);
        }
      : undefined,
  });
  const projectOpenRule = (rule: ProjectRule): OpenRule | null => {
    const shape = projectShape(rule);
    return (
      shape && {
        title: sentence(rule.name),
        name: rule.name,
        shape,
        input: projectPreviewInput(rule),
        messageLimit: rule.max_messages
          ? messageLimitText(
              rule.max_messages,
              "each person",
              (rule.slack_channels ?? []).length > 0,
            )
          : undefined,
        channels: rule.slack_channels,
      }
    );
  };
  const openPersonal = (alert: PersonalAlert, opener: HTMLElement) => {
    setSheet({ kind: "open", opener, rule: personalRule(alert, opener) });
  };
  const openTeam: OpenTeamAlert = (alert, team, opener) => {
    setSheet({ kind: "open", opener, rule: teamRule(alert, team, opener) });
  };
  const openProject = (rule: ProjectRule, opener: HTMLElement) => {
    const open = projectOpenRule(rule);
    if (open) setSheet({ kind: "open", opener, rule: open });
  };
  /**
   * The alert a notification's link names (?alert=<rule>&period=<day>),
   * among the rules the reader sees, opened on that period. Undefined while
   * the lists load; null when the reader has no such rule, so the list shows
   * with nothing said.
   */
  const named = ((): OpenRule | null | undefined => {
    if (!alert) return null;
    if (!personal.isSuccess || !settings.isSuccess)
      return personal.isError || settings.isError ? null : undefined;
    const team = teamAlerts
      .filter(isVisible)
      .find((each) => each.name === alert);
    const found =
      personalAlerts
        .filter((each) => each.name === alert)
        .map((each) => personalRule(each, null))[0] ??
      (team
        ? (() => {
            const of = teams.find((each) => each.role === team.team);
            return of ? teamRule(team, of, null) : undefined;
          })()
        : undefined) ??
      projectRules
        .filter((each) => each.name === alert)
        .map(projectOpenRule)[0] ??
      null;
    return found && period && found.input
      ? { ...found, period, input: { ...found.input, period } }
      : found;
  })();
  // A link to a metric or a template opens a new alert on it; a link to an
  // alert opens that alert.
  const linked: Sheet | null =
    metric || starter
      ? {
          kind: "edit",
          subject: { kind: "new", metric, starter },
          opener: null,
        }
      : named
        ? { kind: "open", rule: named, opener: null }
        : null;
  const shown = sheet ?? linked;
  let content: ReactNode;
  if (settings.isPending) content = <Loading what="alert rules" />;
  else if (settings.isError) content = <AlertFailure error={settings.error} />;
  else
    content = (
      <div className="grid min-w-0 gap-6">
        <AlertFailure error={mute.error} />
        {notice && <p role="status">{notice}</p>}
        {personal.isPending ? (
          <Loading what="alerts" />
        ) : personal.isError ? (
          <AlertFailure error={personal.error} />
        ) : (
          <>
            <PersonalAlerts
              alerts={personalAlerts}
              owner={initials}
              notify={notify}
              onOpen={openPersonal}
            />
            <TeamAlerts
              teams={teams}
              alerts={teamAlerts}
              notice={setNotice}
              notify={notify}
              onOpen={openTeam}
            />
          </>
        )}
        <ProjectAlerts
          rules={projectRules}
          notify={notify}
          onOpen={openProject}
        />
        {empty && (
          <>
            <EmptyState title="No alerts yet">
              Create an alert to hear when a metric goes past a limit.
            </EmptyState>
            <AlertStarterList />
          </>
        )}
      </div>
    );
  return (
    <div className="flex w-full max-w-[82rem] min-w-0 flex-col gap-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="page-title">Alert rules</h1>
          {over > 0 && (
            <span className="rounded-full bg-worse-soft px-2.5 py-0.5 text-meta font-semibold text-worse">
              {String(over)} over the limit
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Link
            className="icon-button"
            to="/settings/notifications"
            aria-label="Notification settings"
            title="Notification settings"
          >
            <Settings2 size={18} aria-hidden="true" />
          </Link>
          {settings.data && me?.kind === "person" && (
            <button
              className="mb-button primary"
              type="button"
              onClick={(event) => {
                edit({ kind: "new" }, event.currentTarget);
              }}
            >
              <Plus size={16} aria-hidden="true" />
              New alert
            </button>
          )}
        </div>
      </header>
      {content}
      {shown?.kind === "edit" && settings.data && (
        <AlertEditor
          key={JSON.stringify(
            shown.subject.kind === "new"
              ? shown.subject
              : shown.subject.alert.id,
          )}
          subject={shown.subject}
          teams={teams}
          me={{ name: myName, initials }}
          delivery={{
            available: settings.data.available_channels,
            defaults: settings.data.channels,
          }}
          opener={shown.opener}
          onClose={closeSheet}
          onDone={(text) => {
            setNotice(text);
            closeSheet();
          }}
        />
      )}
      {shown?.kind === "open" && (
        <AlertView
          rule={shown.rule}
          opener={shown.opener}
          onClose={closeSheet}
        />
      )}
    </div>
  );
}
