import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Users } from "lucide-react";
import { ApiError } from "../api/client";
import { RequestFailure } from "../shell/states";
import { sentence } from "../shell/text";
import { savedPreviewInput } from "./alert-preview-data";
import {
  AlertGroup,
  AlertRow,
  RuleNumbers,
  RuleSentence,
  type RuleShape,
} from "./alert-row";
import { personalAlertsQuery } from "./personal-alert-data";
import {
  editorNames,
  isVisible,
  muteTeamAlert,
  WITHHELD_ALERT,
  type AlertTeam,
  type TeamAlert,
  type VisibleTeamAlert,
} from "./team-alert-data";

export function AlertFailure({ error }: { error: Error | null }) {
  // An edit that changes nothing is not worth a message.
  if (error instanceof ApiError && error.kind === "alerts.no_change")
    return null;
  return <RequestFailure error={error} />;
}

/** How a team alert reaches the reader, and putting its channels back. */
type TeamNotify = {
  channels: (name: string) => string[];
  toggle?: (name: string) => void;
  pending?: boolean;
};

/** Opens a team alert: its numbers, and its editor where the reader may edit. */
export type OpenTeamAlert = (
  alert: VisibleTeamAlert,
  team: AlertTeam,
  opener: HTMLElement,
) => void;

/** A team alert's preview input, or none where the preview cannot draw it. */
export const teamPreviewInput = (alert: TeamAlert) =>
  isVisible(alert) && !("outside" in alert.when)
    ? savedPreviewInput({ kind: "team", id: alert.id })
    : null;

export const teamShape = (alert: VisibleTeamAlert): RuleShape => ({
  metric: alert.metric,
  when: alert.when,
  grain: alert.grain,
});

function TeamRow({
  alert,
  team,
  notice,
  notify,
  onOpen,
}: {
  alert: TeamAlert;
  team: AlertTeam;
  notice: (text: string) => void;
  notify: TeamNotify;
  onOpen: OpenTeamAlert;
}) {
  const client = useQueryClient();
  const visible = isVisible(alert) ? alert : null;
  const label = visible ? visible.label : WITHHELD_ALERT;
  const mute = useMutation({
    mutationFn: () => muteTeamAlert(alert),
    onSuccess: async () => {
      // Unmuting is not "you get it" while no channel is left to send it by.
      if (!alert.muted)
        notice(
          `Muted ${label} for you. The rest of ${sentence(alert.team)} still gets it.`,
        );
      else if (notify.channels(alert.name).length > 0)
        notice(`You get ${label} again`);
      await client.invalidateQueries({
        queryKey: personalAlertsQuery.queryKey,
      });
    },
  });
  // Off is either a mute on this alert or no channel left to send it by.
  const channels = notify.channels(alert.name);
  const on = !alert.muted && channels.length > 0;
  const quiet = !alert.enabled || !on;
  return (
    <AlertRow
      title={label}
      detail={
        visible ? (
          <RuleSentence
            rule={{
              ...teamShape(visible),
              filters: visible.filters ?? [],
              by: visible.by,
            }}
          />
        ) : undefined
      }
      meta={
        !alert.enabled
          ? "Paused for everyone"
          : alert.muted
            ? "Muted for you"
            : undefined
      }
      numbers={
        visible && (
          <RuleNumbers
            input={teamPreviewInput(alert)}
            rule={teamShape(visible)}
            quiet={quiet}
          />
        )
      }
      marks={[<Users key="team" size={14} />]}
      reaches={
        alert.recipient_count === team.member_count
          ? `${sentence(alert.team)}, ${String(alert.recipient_count)} ${alert.recipient_count === 1 ? "person" : "people"}`
          : `${String(alert.recipient_count)} of ${String(team.member_count)} in ${sentence(alert.team)}`
      }
      channels={on ? channels : []}
      quiet={quiet}
      onOpen={
        visible
          ? (opener) => {
              onOpen(visible, team, opener);
            }
          : undefined
      }
      notify={{
        label: `Notify me: ${label}`,
        checked: on,
        disabled: mute.isPending || notify.pending,
        onChange: () => {
          if (on) {
            mute.mutate();
            return;
          }
          if (alert.muted) mute.mutate();
          if (channels.length === 0) notify.toggle?.(alert.name);
        },
      }}
    >
      {mute.error !== null && <AlertFailure error={mute.error} />}
    </AlertRow>
  );
}

export function TeamAlerts({
  teams,
  alerts,
  notice,
  notify,
  onOpen,
}: {
  teams: AlertTeam[];
  alerts: TeamAlert[];
  notice: (text: string) => void;
  notify: TeamNotify;
  onOpen: OpenTeamAlert;
}) {
  return teams.map((team) => {
    const rows = alerts.filter((alert) => alert.team === team.role);
    if (!rows.length) return null;
    const title = `${sentence(team.role)} team`;
    return (
      <AlertGroup
        key={team.role}
        title={title}
        hint={`Every member gets these. ${
          team.editors.length
            ? `${editorNames(team.editors)} can change them.${team.can_edit ? "" : " You can mute one for yourself."}`
            : "No one can change these yet. An admin chooses alert editors in Teams."
        }`}
      >
        {rows.map((alert) => (
          <TeamRow
            key={alert.id}
            alert={alert}
            team={team}
            notice={notice}
            notify={notify}
            onOpen={onOpen}
          />
        ))}
      </AlertGroup>
    );
  });
}
