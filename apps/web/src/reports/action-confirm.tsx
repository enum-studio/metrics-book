import { useNavigate } from "@tanstack/react-router";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { LeavingRow } from "../api/client";
import { SideSheet } from "../shell/side-sheet";
import { otherPageSearch } from "../url-state";
import { onReader, personOf } from "../api/reader";
import type { Confirm, Save } from "./calls";
import { spelled } from "./unseen";
import { leavingRows } from "../pages/blocks/records/leaving-row";
import { ALSO_SENT } from "../pages/blocks/records/leaving-words";
import { RowName } from "../pages/blocks/records/row-name";

/**
 * An action as the api declares it to the reader. A page names its target; an
 * app's list marks each of its actions `confirm`, and names in `to` the app one
 * is sent to.
 */
type Declaration = {
  name: string;
  label: string;
  confirm?: boolean;
  target?: object;
  /** The labels of where a page's action goes, by name. */
  services?: Record<string, string>;
  /** The columns of its row that go with it, where a page declares them. */
  from_row?: readonly string[];
  to?: string;
};

/** The app a declaration goes to, by the label it came with. */
const destination = (action: Declaration | undefined) => {
  if (action?.to !== undefined) return action.to;
  const { target, services } = action ?? {};
  if (target === undefined || !("app" in target)) return undefined;
  const app = String(target.app);
  return services?.[app] ?? app;
};

type Pending = Save & {
  /** What the row is called for this person, as the api read it. */
  called: LeavingRow["name"];
  label: string;
  /** The label of the app whose script asks. */
  asker: string | undefined;
  /** The label of the app it is sent to. */
  to: string | undefined;
  /** Values of the row go too: the api gives them once this is answered. */
  more: boolean;
  answer: (confirmed: boolean) => void;
};

/**
 * The confirm step for a save a script asks for. The script names the action
 * and its values, so the person reads both outside the frame before anything is
 * posted. It asks for every hide, every action with `confirm: true`, every
 * action whose target is not a record (a connection, a handler, an app or a kind
 * added later), since that sends the script's values outside, and every action
 * it was given no declaration for. A delete is asked about again in the api's
 * words of what goes, after the api refused it unconfirmed, and so are the values
 * of its row that an action with `from_row` sends. The row is named as the api reads
 * it for the person, before the dialog opens: one they may not see is refused, and
 * nobody is asked. `asker` is the
 * label of the app that asks, where one does. `dialog` must be rendered.
 */
export function useActionConfirm(
  declarations: readonly Declaration[],
  asker?: string,
  /** The person on the screen, as `kind:id`: nobody else is shown values of a row. */
  person?: string,
) {
  const [pending, setPending] = useState<Pending>();
  const declared = useRef(declarations);
  const waiting = useRef<Pending["answer"]>(undefined);
  const asking = useRef(asker);
  useEffect(() => {
    declared.current = declarations;
    asking.current = asker;
  }, [declarations, asker]);
  // An answer of this tab was read for somebody else, and so may the next one be.
  const others = useRef(false);
  useEffect(() => {
    others.current = false;
    if (person === undefined) return;
    return onReader((reader) => {
      if (personOf(reader) === person) return;
      others.current = true;
      waiting.current?.(false);
    });
  }, [person]);
  const left = useRef(false);
  // Leaving the screen is a no.
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
      waiting.current?.(false);
    };
  }, []);
  const confirm = useCallback<Confirm>(async (save, signal) => {
    const action = declared.current.find(({ name }) => name === save.name);
    const hide = "hide" in save.body;
    const outside =
      action?.target !== undefined && !("records" in action.target);
    const deletes = save.deletes !== undefined;
    if (
      action !== undefined &&
      action.confirm !== true &&
      !outside &&
      !hide &&
      !deletes &&
      save.row === undefined
    )
      return true;
    const gone = () => signal.aborted || left.current;
    if (gone()) return false;
    const read = save.row?.values ?? (await save.look?.());
    if (
      gone() ||
      // What was read of the row is somebody else's to see.
      (read !== undefined && others.current)
    )
      return false;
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
        called: read?.name,
        label: hide ? "Hide record" : (action?.label ?? save.name),
        asker: asking.current,
        to: destination(action),
        more: action?.from_row !== undefined && save.row === undefined && !hide,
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
    : spelled(typeof value === "string" ? value : JSON.stringify(value), true);

function SaveDialog({
  name,
  label,
  asker,
  to,
  body,
  deletes,
  row,
  called,
  more,
  answer,
}: Pending) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setReady(true);
    }, READY_AFTER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  const rows: [string, ReactNode][] = [
    ...(asker === undefined
      ? []
      : [["Asked by", asker] as [string, ReactNode]]),
    ["Action", name],
    ...("entity_key" in body
      ? [
          [
            "For",
            <RowName
              key="for"
              name={called}
              entityKey={body.entity_key ?? ""}
            />,
          ] as [string, ReactNode],
        ]
      : []),
    ...("record_id" in body
      ? [["Record", spelled(body.record_id)] as [string, ReactNode]]
      : []),
    ...("fields" in body
      ? Object.entries(body.fields).map(
          ([field, value]): [string, ReactNode] => [
            spelled(field),
            shown(value),
          ],
        )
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
      {row !== undefined && (
        <p className="font-semibold text-ink">{row.said}</p>
      )}
      <p className="text-ink-secondary">
        {"hide" in body
          ? "This hides the record. It is saved with your access and logged."
          : to !== undefined
            ? `This is sent to ${to} with your access and is logged.`
            : more || row !== undefined
              ? "This is sent to an outside service with your access and is logged."
              : "This saves with your access and is logged."}
        {more &&
          " It also sends values of the row. You see them next, before anything is sent."}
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
      {row !== undefined && (
        <section aria-label={ALSO_SENT} className="mt-6">
          <h3 className="text-meta font-semibold text-ink-secondary">
            {ALSO_SENT}
          </h3>
          <dl className="facts mt-3">
            {leavingRows(row.values).map(([term, value, exact]) => (
              <div key={exact} className="min-w-0">
                <dt title={exact}>
                  <bdi>{term}</bdi>
                </dt>
                <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {value}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      )}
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
