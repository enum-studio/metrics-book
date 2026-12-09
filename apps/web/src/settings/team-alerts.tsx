import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Lock } from "lucide-react";
import { useState } from "react";
import { ApiError } from "../api/client";
import { ConfirmButton, stamp } from "../admin/ui";
import { EmptyState, Loading, RequestFailure } from "../shell/states";
import { sentence } from "../shell/text";
import { AlertRuleBuilder } from "./alert-rule-builder";
import { changeSentence } from "./alert-change";
import { personalAlertsQuery } from "./personal-alert-data";
import {
  conditionSummary,
  RuleMetric,
  useThresholdFormat,
} from "./alert-rule-summary";
import {
  deleteTeamAlert,
  editorNames,
  isVisible,
  WITHHELD_ALERT,
  muteTeamAlert,
  teamHistoryQuery,
  updateTeamAlert,
  type AlertTeam,
  type TeamAlert,
  type TeamPatch,
} from "./team-alert-data";

export function AlertFailure({ error }: { error: Error | null }) {
  // An edit that changes nothing is not worth a message.
  if (error instanceof ApiError && error.kind === "alerts.no_change")
    return null;
  return <RequestFailure error={error} />;
}
function History({ alert }: { alert: TeamAlert }) {
  const history = useQuery(teamHistoryQuery(alert));
  const format = useThresholdFormat(alert.metric);
  if (history.isPending) return <Loading what="alert history" />;
  if (history.isError) return <AlertFailure error={history.error} />;
  if (!history.data.history.length)
    return (
      <EmptyState title="No history yet">Changes will appear here.</EmptyState>
    );
  return (
    <ol className="grid gap-2">
      {history.data.history.map((entry, index) => (
        <li key={`${entry.at}:${String(index)}`}>
          {changeSentence(entry, Date.now(), format)}{" "}
          <time className="text-ink-secondary" dateTime={entry.at}>
            {stamp(entry.at)}
          </time>
        </li>
      ))}
    </ol>
  );
}
function TeamRow({
  alert,
  team,
  notice,
}: {
  alert: TeamAlert;
  team: AlertTeam;
  notice: (text: string) => void;
}) {
  const client = useQueryClient();
  const visible = isVisible(alert) ? alert : null;
  const label = visible ? visible.label : WITHHELD_ALERT;
  const format = useThresholdFormat(visible?.metric ?? null);
  const [editing, setEditing] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const refresh = () =>
    client.invalidateQueries({ queryKey: personalAlertsQuery.queryKey });
  const onError = async (error: Error) => {
    if (error instanceof ApiError && error.kind === "alerts.stale_revision") {
      setEditing(false);
      await refresh();
    }
  };
  const mute = useMutation({
    mutationFn: () => muteTeamAlert(alert),
    onSuccess: async () => {
      notice(
        alert.muted
          ? `You get ${label} again`
          : `Muted ${label} for you. The rest of ${sentence(alert.team)} still gets it.`,
      );
      await refresh();
    },
  });
  const save = useMutation({
    mutationFn: (body: TeamPatch) => updateTeamAlert(alert, body),
    onError: async (error: Error) => {
      if (error instanceof ApiError && error.kind === "alerts.no_change")
        notice("Nothing changed");
      else await onError(error);
    },
    onSuccess: async ({ alert: saved }) => {
      notice(`Saved ${saved.label ?? label} for ${sentence(alert.team)}`);
      setEditing(false);
      await refresh();
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteTeamAlert(alert),
    onError,
    onSuccess: async () => {
      notice(`Deleted ${label} for everyone in ${sentence(alert.team)}`);
      await refresh();
    },
  });
  return (
    <li className="grid min-w-0 gap-3 border-t border-border p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
        <div className="min-w-0 wrap-anywhere sm:flex-1">
          <h3 className="font-medium">
            {visible ? (
              <RuleMetric name={visible.metric} label={visible.label} />
            ) : (
              WITHHELD_ALERT
            )}
          </h3>
          <p className="text-ink-secondary">
            {visible && (
              <>
                <RuleMetric name={visible.metric} /> ·{" "}
                {conditionSummary(visible.when, format)}
              </>
            )}
            {!alert.enabled && `${visible ? " · " : ""}Paused for everyone`}
          </p>
          <p className="text-meta text-ink-muted">
            Made by {alert.created_by.name ?? "Someone"} ·{" "}
            {alert.latest_change?.action === "create"
              ? ""
              : `${changeSentence(alert.latest_change, Date.now(), format)} · `}
            {alert.last_fired_at === null
              ? "never fired"
              : `last fired ${stamp(alert.last_fired_at)}`}
            {alert.muted && " · Muted for you"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <span className="text-ink-secondary">
            {alert.recipient_count === team.member_count
              ? `Reaches ${String(alert.recipient_count)} in ${sentence(alert.team)}`
              : `Reaches ${String(alert.recipient_count)} of ${String(team.member_count)} in ${sentence(alert.team)}`}
          </span>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              role="switch"
              aria-label={`Notify me: ${label}`}
              checked={!alert.muted}
              disabled={mute.isPending}
              onChange={() => {
                mute.mutate();
              }}
            />
            Notify me
          </label>
          {alert.can_edit && visible ? (
            <button
              className="mb-button"
              onClick={() => {
                setEditing(!editing);
              }}
            >
              {editing ? "Cancel" : "Edit"}
            </button>
          ) : (
            <span className="flex items-center gap-1 text-ink-muted">
              <Lock size={14} aria-hidden="true" />
              View only
            </span>
          )}
        </div>
      </div>
      <AlertFailure error={mute.error ?? save.error ?? remove.error} />
      {editing && visible && alert.can_edit && (
        <div className="grid gap-3">
          <AlertRuleBuilder
            demo={false}
            teams={[team]}
            initial={visible}
            saveTeam={(_role, input) => {
              save.mutate({
                revision: alert.revision,
                label: input.label,
                when: input.when,
                grain: input.grain,
                severity: input.severity,
                enabled: visible.enabled,
              });
            }}
            saving={save.isPending}
          />
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              role="switch"
              checked={alert.enabled}
              disabled={save.isPending}
              onChange={() => {
                save.mutate({
                  revision: alert.revision,
                  enabled: !alert.enabled,
                });
              }}
            />
            {alert.enabled ? "Pause for everyone" : "Resume for everyone"}
          </label>
          <ConfirmButton
            label="Delete"
            question={`Delete ${label} for everyone in ${sentence(alert.team)}?`}
            confirm="Delete alert"
            disabled={remove.isPending}
            onConfirm={() => {
              remove.mutate();
            }}
          />
          <details
            onToggle={(event) => {
              setHistoryOpen(event.currentTarget.open);
            }}
          >
            <summary>History</summary>
            {historyOpen && <History alert={alert} />}
          </details>
        </div>
      )}
    </li>
  );
}
export function TeamAlerts({
  teams,
  alerts,
  notice,
}: {
  teams: AlertTeam[];
  alerts: TeamAlert[];
  notice: (text: string) => void;
}) {
  return teams.map((team) => {
    const rows = alerts.filter((alert) => alert.team === team.role);
    if (!rows.length) return null;
    return (
      <section
        key={team.role}
        aria-label={`${sentence(team.role)} team`}
        className="min-w-0 rounded-lg border border-border"
      >
        <header className="p-4">
          <h2 className="section-title" title={team.role}>
            {sentence(team.role)} team
          </h2>
          <p className="text-ink-secondary">
            Every member gets these.{" "}
            {team.editors.length
              ? `${editorNames(team.editors)} can change them.${team.can_edit ? "" : " You can mute one for yourself."}`
              : "No one can change these yet. An admin chooses alert editors in Teams."}
          </p>
        </header>
        <ul>
          {rows.map((alert) => (
            <TeamRow key={alert.id} alert={alert} team={team} notice={notice} />
          ))}
        </ul>
      </section>
    );
  });
}
