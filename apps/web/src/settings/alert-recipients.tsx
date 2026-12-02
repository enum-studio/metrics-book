import { ChevronDown } from "lucide-react";
import { useRef, useState } from "react";
import { sentence } from "../shell/text";

type RecipientPerson = { id: string; email: string };
export type AlertRecipientContext = {
  me?: RecipientPerson;
  people?: readonly RecipientPerson[];
  roles?: readonly string[];
  status?: "pending" | "success" | "error";
  load?: () => void;
};

export const DEMO_RECIPIENTS: AlertRecipientContext = {
  me: {
    id: "77da88ae-5b07-4e4b-a8e3-4078ef62ff1a",
    email: "alex.morgan@example.com",
  },
  people: [
    {
      id: "222b9f10-fc4d-49c4-8225-eed7e625a9e4",
      email: "maya.chen@example.com",
    },
    {
      id: "7ddeb0dc-e702-4216-95be-a925d7e0cda3",
      email: "sam.rivera@example.com",
    },
  ],
  roles: ["finance", "marketing"],
};

export function AlertRecipients({
  context,
  selected,
  onChange,
}: {
  context?: AlertRecipientContext;
  selected: string[];
  onChange: (selected: string[]) => void;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const summary = useRef<HTMLElement>(null);
  const [search, setSearch] = useState("");
  const me = context?.me;
  const people = (context?.people ?? []).filter(({ id }) => id !== me?.id);
  const roles = (context?.roles ?? []).filter((role) => role !== "owner");
  const builtin = [
    { value: "owner", label: "Metric business owner" },
    ...(me ? [{ value: `person:${me.id}`, label: "Me" }] : []),
  ];
  const peers = people.map(({ id, email }) => ({
    value: `person:${id}`,
    label: email,
  }));
  const roleOptions = roles.map((role) => ({
    value: role,
    label: sentence(role),
  }));
  const options = [...builtin, ...peers, ...roleOptions];
  const selectedLabels = options
    .filter(({ value }) => selected.includes(value))
    .map(({ label }) => label);
  const matching = (list: typeof builtin) =>
    list.filter(({ label }) =>
      label.toLowerCase().includes(search.trim().toLowerCase()),
    );
  const matchingPeople = matching(peers);
  const matchingRoles = matching(roleOptions);
  const selectedText =
    selectedLabels.length > 2
      ? `${selectedLabels.slice(0, 2).join(", ")} +${String(selectedLabels.length - 2)}`
      : selectedLabels.join(", ");

  function choice({ value, label }: { value: string; label: string }) {
    return (
      <label key={value}>
        <input
          type="checkbox"
          name="notify"
          value={value}
          checked={selected.includes(value)}
          onChange={(event) => {
            onChange(
              event.target.checked
                ? [...selected, value]
                : selected.filter((each) => each !== value),
            );
          }}
        />
        {label}
      </label>
    );
  }

  return (
    <fieldset className="alert-rule-recipients">
      <legend className="font-semibold">Notify</legend>
      <details
        ref={details}
        className="alert-recipient-picker"
        onToggle={(event) => {
          if (event.currentTarget.open) context?.load?.();
          else setSearch("");
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !details.current?.open) return;
          event.stopPropagation();
          details.current.open = false;
          summary.current?.focus();
        }}
      >
        <summary ref={summary} className="field">
          <span className="min-w-0 truncate">
            {selectedText || "Choose recipients"}
          </span>
          <ChevronDown size={14} aria-hidden="true" />
        </summary>
        <div className="alert-recipient-panel">
          <div className="grid" role="group" aria-label="Recipient shortcuts">
            {builtin.map(choice)}
          </div>
          {(peers.length > 0 || roleOptions.length > 0) && (
            <input
              aria-label="Find people or roles"
              className="field"
              type="search"
              placeholder="Find people or roles"
              value={search}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.preventDefault();
              }}
              onChange={(event) => {
                setSearch(event.target.value);
              }}
            />
          )}
          <div className="alert-recipient-results">
            {matchingPeople.length > 0 && (
              <fieldset>
                <legend>People</legend>
                {matchingPeople.map(choice)}
              </fieldset>
            )}
            {matchingRoles.length > 0 && (
              <fieldset>
                <legend>Project roles</legend>
                {matchingRoles.map(choice)}
              </fieldset>
            )}
            {search.trim() &&
              !matchingPeople.length &&
              !matchingRoles.length && (
                <p className="text-ink-secondary">No people or roles match.</p>
              )}
          </div>
          {context?.status === "pending" && (
            <p role="status">Loading people and roles…</p>
          )}
          {context?.status === "error" && (
            <p role="status">Could not load people and roles.</p>
          )}
        </div>
      </details>
    </fieldset>
  );
}
