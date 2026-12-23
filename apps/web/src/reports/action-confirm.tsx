import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { SideSheet } from "../shell/side-sheet";
import { otherPageSearch } from "../url-state";
import type { Confirm, Save } from "./calls";

/**
 * An action as the api declares it to the reader. A page names its target; an
 * app's list marks an action that calls a connection `confirm`.
 */
type Declaration = {
  name: string;
  label: string;
  confirm?: boolean;
  target?: object;
  does?: string;
};

type Pending = Save & {
  label: string;
  answer: (confirmed: boolean) => void;
};

/**
 * The confirm step for a save a script asks for. The script names the action
 * and its values, so the person reads both outside the frame before anything is
 * posted. It asks for every hide, every action with `confirm: true`, every
 * action that calls a connection or a handler, since that sends the script's
 * values outside, and every action it was given no declaration for. A delete is
 * asked about once, in the api's words, after the api refused it unconfirmed.
 * `dialog` must be rendered.
 */
export function useActionConfirm(declarations: readonly Declaration[]) {
  const [pending, setPending] = useState<Pending>();
  const declared = useRef(declarations);
  const waiting = useRef<Pending["answer"]>(undefined);
  useEffect(() => {
    declared.current = declarations;
  }, [declarations]);
  // Leaving the screen is a no.
  useEffect(() => () => waiting.current?.(false), []);
  const confirm = useCallback<Confirm>((save, signal) => {
    const action = declared.current.find(({ name }) => name === save.name);
    const hide = "hide" in save.body;
    const outside =
      action?.target !== undefined &&
      ("connection" in action.target || "handler" in action.target);
    if (save.deletes === undefined) {
      if (action?.does === "delete") return Promise.resolve(true);
      if (action !== undefined && action.confirm !== true && !outside && !hide)
        return Promise.resolve(true);
    }
    if (signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const answer = (confirmed: boolean) => {
        signal.removeEventListener("abort", abort);
        waiting.current = undefined;
        setPending(undefined);
        resolve(confirmed);
      };
      const abort = () => {
        answer(false);
      };
      signal.addEventListener("abort", abort, { once: true });
      waiting.current = answer;
      setPending({
        ...save,
        label: hide ? "Hide record" : (action?.label ?? save.name),
        answer,
      });
    });
  }, []);
  return {
    confirm,
    dialog: pending === undefined ? null : <SaveDialog {...pending} />,
  };
}

// Long enough that the second click of a double click in the frame, which
// opened this dialog, does not confirm it.
const READY_AFTER_MS = 500;

const shown = (value: unknown) =>
  value === ""
    ? "(empty)"
    : typeof value === "string"
      ? value
      : JSON.stringify(value);

function SaveDialog({ name, label, body, deletes, answer }: Pending) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setReady(true);
    }, READY_AFTER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  const rows: [string, string][] = [
    ["Action", name],
    ...("entity_key" in body
      ? [["For", body.entity_key] as [string, string]]
      : []),
    ...("record_id" in body
      ? [["Record", body.record_id] as [string, string]]
      : []),
    ...("fields" in body
      ? Object.entries(body.fields).map(([field, value]): [string, string] => [
          field,
          shown(value),
        ])
      : []),
  ];
  return (
    <SideSheet
      dialog
      label={label}
      heading={<span className="font-medium text-ink">{label}</span>}
      opener={null}
      onClose={() => {
        answer(false);
      }}
      footer={
        <>
          <button
            type="button"
            className="mb-button primary"
            disabled={!ready}
            onClick={(event) => {
              if (event.detail <= 1) answer(true);
            }}
          >
            {deletes === undefined ? "Confirm" : "Delete"}
          </button>
          <button
            type="button"
            className="mb-button"
            data-first
            onClick={() => {
              answer(false);
            }}
          >
            Cancel
          </button>
        </>
      }
    >
      {deletes !== undefined && (
        <p className="[overflow-wrap:anywhere] text-ink">
          <bdi>{deletes}</bdi>
        </p>
      )}
      <p className="text-ink-secondary">
        {"hide" in body
          ? "This hides the record. It is saved with your access and logged."
          : "This saves with your access and is logged."}
      </p>
      <dl className="facts mt-3">
        {rows.map(([term, value], at) => (
          // The list is fixed while the dialog is open.
          <div key={at} className="min-w-0">
            <dt>
              <bdi>{term}</bdi>
            </dt>
            <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
              {/* Isolated, so a value cannot reorder the text around it. */}
              <bdi>{value}</bdi>
            </dd>
          </div>
        ))}
      </dl>
    </SideSheet>
  );
}

/** Goes to an entity page of this project, keeping the filters. */
export function useOpenPage() {
  const navigate = useNavigate();
  return useCallback(
    (page: string) =>
      navigate({
        to: "/pages/$",
        params: { _splat: page },
        search: (previous) => otherPageSearch(previous),
      }),
    [navigate],
  );
}
