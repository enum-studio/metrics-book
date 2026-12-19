import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Plus, X } from "lucide-react";
import { useId, useRef, useState } from "react";
import { ApiError } from "../api/client";
import {
  EmptyState,
  isRefusal,
  Loading,
  RequestFailure,
} from "../shell/states";
import { Refused } from "./ui";
import { Popover } from "../shell/popover";
import { sentence } from "../shell/text";
import { peopleQuery } from "./data";
import {
  alertEditorsQuery,
  setAlertEditors,
  type EditorSet,
} from "./alert-editor-data";

function EditorForm({ initial }: { initial: EditorSet }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const people = useQuery(peopleQuery);
  const list = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [selected, select] = useState(
    initial.editors.map((editor) => editor.email),
  );
  // A role that is no team gets new editors only to remove its alerts.
  const adds = initial.declared || initial.team_alert_count > 0;
  const save = useMutation({
    mutationFn: () =>
      setAlertEditors({
        role: initial.role,
        revision: initial.revision,
        people: selected,
      }),
    onSuccess: async () => {
      // The last editor of a role that is no team: nothing of it is left here.
      if (!adds && selected.length === 0)
        await navigate({ to: "/admin/curation" });
      await client.invalidateQueries({ queryKey: alertEditorsQuery.queryKey });
    },
    onError: async (error: Error) => {
      if (error instanceof ApiError && error.kind === "access.stale_revision")
        await client.invalidateQueries({
          queryKey: alertEditorsQuery.queryKey,
        });
    },
  });
  if (people.isPending) return <Loading what="team members" />;
  if (people.isError) return <RequestFailure error={people.error} />;
  const members = people.data.people.filter((person) =>
    person.roles.includes(initial.role),
  );
  const candidates = members.filter(
    (person) => !selected.includes(person.email),
  );
  const needle = typed.trim().toLowerCase();
  const matches = candidates.filter(
    (person) =>
      person.email.toLowerCase().includes(needle) ||
      (person.title ?? "").toLowerCase().includes(needle),
  );
  const add = (email: string) => {
    select([...selected, email]);
    setTyped("");
    setOpen(false);
  };
  return (
    <form
      className="grid min-w-0 max-w-(--measure) gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      {adds && !members.length && (
        <EmptyState title="No team members">
          Give a person this role in Access first.
        </EmptyState>
      )}
      <div className="grid min-w-0 gap-2">
        <span id={`${list}-chips`}>Alert editors</span>
        {selected.length ? (
          <ul
            aria-labelledby={`${list}-chips`}
            className="flex min-w-0 flex-wrap gap-2"
          >
            {selected.map((email) => (
              <li key={email}>
                <button
                  type="button"
                  className="badge max-w-full gap-1 text-left [overflow-wrap:anywhere]"
                  aria-label={`Remove ${email}`}
                  disabled={save.isPending}
                  onClick={() => {
                    select(selected.filter((each) => each !== email));
                  }}
                >
                  {email}
                  <X size={12} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-ink-secondary">None yet</p>
        )}
      </div>
      {adds && (
        <div className="grid min-w-0 justify-items-start gap-1">
          <button
            ref={anchor}
            type="button"
            className="mb-button"
            aria-haspopup="dialog"
            aria-expanded={open}
            disabled={save.isPending || !members.length}
            onClick={() => {
              setTyped("");
              setOpen(!open);
            }}
          >
            <Plus size={14} aria-hidden="true" />
            Add an editor
          </button>
          <Popover
            anchor={anchor}
            open={open}
            title="Add an editor"
            onClose={() => {
              setOpen(false);
            }}
          >
            {candidates.length === 0 ? (
              <p className="pop-note">
                Everyone in {sentence(initial.role)} is already an editor
              </p>
            ) : (
              <>
                <input
                  className="field pop-search"
                  type="search"
                  autoComplete="off"
                  aria-label="Search team members"
                  placeholder="Name or email"
                  value={typed}
                  onChange={(event) => {
                    setTyped(event.target.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    const first = matches[0];
                    if (first) add(first.email);
                  }}
                />
                {matches.length === 0 && (
                  <p className="pop-note">No one matches</p>
                )}
                {matches.map((person) => (
                  <button
                    key={person.email}
                    type="button"
                    className="opt-row"
                    onClick={() => {
                      add(person.email);
                    }}
                  >
                    <span className="min-w-0 truncate">{person.email}</span>
                    {person.title && (
                      <span className="opt-meta truncate">{person.title}</span>
                    )}
                  </button>
                ))}
              </>
            )}
          </Popover>
        </div>
      )}
      {!people.data.complete && (
        <p className="text-ink-secondary">
          Only the first {people.data.people.length} people are available.
        </p>
      )}
      <button
        className="mb-button primary justify-self-start"
        type="submit"
        disabled={save.isPending}
      >
        Save alert editors
      </button>
      {save.isSuccess && (
        <p role="status">Saved alert editors for {sentence(initial.role)}.</p>
      )}
      {isRefusal(save.error) ? (
        <Refused
          error={save.error}
          suggestion={
            save.error instanceof ApiError &&
            save.error.kind === "alert_editors.not_member"
              ? "Only members of this team can be alert editors. Give the person this role in Access first."
              : undefined
          }
        />
      ) : (
        <RequestFailure error={save.error} />
      )}
    </form>
  );
}
export function AlertEditors({ role }: { role: string }) {
  const editors = useQuery(alertEditorsQuery);
  const team = editors.data?.teams.find((each) => each.role === role);
  return (
    <section
      className="grid min-w-0 gap-3 border-t border-border pt-5"
      aria-label="Alert editors"
    >
      <h2 className="section-title">Alert editors</h2>
      <p className="text-ink-secondary">
        Alert editors make and change the alerts every member of this team gets.
        Admins are not editors unless they add themselves.
      </p>
      {editors.isPending ? (
        <Loading what="alert editors" />
      ) : editors.isError ? (
        <RequestFailure error={editors.error} />
      ) : team ? (
        <EditorForm key={team.role} initial={team} />
      ) : (
        <EmptyState title="No editor set available">
          Reload Teams to read this team's editors.
        </EmptyState>
      )}
    </section>
  );
}
