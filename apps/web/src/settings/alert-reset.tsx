import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { ConfirmButton } from "../admin/ui";
import { personalAlertsQuery, resetPersonalAlert } from "./personal-alert-data";
import { resetTeamAlert, type Alerts } from "./team-alert-data";

type Saved = {
  id: string;
  enabled: boolean;
  checking: boolean;
  last_checked_at: string | null;
  /** The team whose alert it is, or null for the reader's own. */
  team: string | null;
  canReset: boolean;
};

/** The personal or team alert of this name; a project's alert is not one. */
function savedAlert(
  alerts: Alerts | undefined,
  name: string,
): Saved | undefined {
  const own = alerts?.alerts.find((each) => each.name === name);
  if (own) return { ...own, team: null, canReset: own.enabled };
  const team = alerts?.team_alerts.find((each) => each.name === name);
  return team && { ...team, canReset: team.enabled && team.can_edit };
}

/** The alert an open sheet shows, read again until its own check has ended. */
export function useSavedAlert(name: string): Saved | undefined {
  const client = useQueryClient();
  const { data } = useQuery({
    ...personalAlertsQuery,
    refetchInterval: (query) =>
      savedAlert(query.state.data, name)?.checking ? 4000 : false,
  });
  const saved = savedAlert(data, name);
  const checking = saved?.checking ?? false;
  useEffect(() => {
    if (!checking) return;
    // The check that just ended may have told the reader something.
    return () => {
      void client.invalidateQueries({ queryKey: ["notifications"] });
    };
  }, [checking, client]);
  return saved;
}

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

/** "08:12" today, "18 Dec, 08:12" before that, on the reader's clock. */
export function checkedAt(iso: string, now = new Date()) {
  const at = new Date(iso);
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    ...(!sameDay(at, now) && { day: "numeric", month: "short" }),
  }).format(at);
}

/** When the alert was last checked, and what checks it next. */
export function LastChecked({ alert }: { alert: Saved | undefined }) {
  if (!alert?.enabled) return null;
  return (
    <p role="status" className="text-meta text-ink-secondary">
      {alert.checking
        ? "Checking now"
        : alert.last_checked_at === null
          ? "Checked after each data refresh."
          : `Checked ${checkedAt(alert.last_checked_at)}. Checked again after each data refresh.`}
    </p>
  );
}

/** Makes the alert start over: it is checked again and tells its people again. */
export function useReset() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, team }: Saved) => {
      await (team === null ? resetPersonalAlert(id) : resetTeamAlert(team, id));
    },
    // Also after a refusal: it says the alert is not as this screen shows it.
    onSettled: () => {
      for (const queryKey of [
        personalAlertsQuery.queryKey,
        ["notifications"],
        ["alert-preview"],
      ])
        void client.invalidateQueries({ queryKey });
    },
  });
}

export function ResetButton({
  alert,
  reset,
}: {
  alert: Saved | undefined;
  reset: ReturnType<typeof useReset>;
}) {
  if (!alert?.canReset) return null;
  return (
    <ConfirmButton
      label="Reset"
      question={
        alert.team === null
          ? "You are told again if it is still over its limit."
          : "Everyone who gets this alert is told again if it is still over its limit."
      }
      confirm="Reset alert"
      disabled={alert.checking || reset.isPending}
      onConfirm={() => {
        reset.mutate(alert);
      }}
    />
  );
}
