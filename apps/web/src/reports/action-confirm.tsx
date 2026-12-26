import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { SideSheet } from "../shell/side-sheet";
import { sentence } from "../shell/text";
import { otherPageSearch } from "../url-state";
import { onReader, personOf } from "../api/reader";
import {
  type Answer,
  type Confirm,
  type HeldRecord,
  type Look,
  lookAtRecord,
  type Save,
} from "./calls";
import { spelled } from "./unseen";
import type { Action } from "../pages/blocks/records/data";
import { LeavingValues, Said } from "../pages/blocks/records/leaving-row";
import { RowName } from "../pages/blocks/records/row-name";
import { fieldRows, servicesOf } from "../pages/blocks/records/said-rows";
import type { ResultRow } from "../pages/blocks/table/action-answer";
import { ResultRows } from "../pages/blocks/table/action-send";

/**
 * An action as the api declares it to the reader. A page names its target and its
 * fields; an app's list marks each of its actions `confirm`, and names in `to` the app
 * one is sent to.
 */
type Declaration = {
  name: string;
  label: string;
  confirm?: boolean;
  to?: string;
  /** An app's list names those alone whose value needs its type or unit to be said. */
  fields?: readonly (Pick<Action["fields"][number], "name" | "type"> &
    Partial<Pick<Action["fields"][number], "unit" | "options">>)[];
} & Partial<Pick<Action, "target" | "services">>;

type Pending = Save & {
  action: Declaration | undefined;
  /** What the dialog calls the action. */
  called: string;
  /** The label of the app whose script asks. */
  asker: string | undefined;
  /** What the api said of it before the dialog opened. */
  found: Look;
  /** The record it changes or hides, as the reader has it now. */
  held: HeldRecord | undefined;
  answer: (confirmed: boolean) => void;
};

/**
 * The confirm step for a save a script asks for. The script names the action
 * and its values, so the person reads both outside the frame before anything is
 * posted. It asks for every hide, every action with `confirm: true`, every
 * action whose target is not a record (a connection, a handler, an app or a kind
 * added later), since that sends the script's values outside, and every action
 * it was given no declaration for.
 *
 * The api is asked first, and the script waits: one dialog has what the row is
 * called, the values of it that go with an action with `from_row`, and that a delete
 * deletes, also one on no row. A row the person may not see is refused, and nobody is asked. One they may
 * not do it on is said in the api's words, with nothing to confirm. A second dialog
 * comes only where the press found something else than was shown. `asker` is the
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
    const { body } = save;
    const target = action?.target;
    const outside = target !== undefined && !("records" in target);
    if (
      action !== undefined &&
      action.confirm !== true &&
      !outside &&
      !("hide" in body) &&
      save.deletes === undefined &&
      save.row === undefined
    )
      return true;
    const gone = () => signal.aborted || left.current;
    if (gone()) return false;
    const record =
      "record_id" in body && target !== undefined && "records" in target
        ? await lookAtRecord(save.name, target.records, body.record_id, signal)
        : undefined;
    const found: Look = save.row
      ? { row: save.row.values, units: save.row.units }
      : ((await save.look?.()) ?? {});
    // What was read of the row, or of the record, is somebody else's to see.
    const theirs =
      others.current && (found.row !== undefined || record !== undefined);
    if (gone() || theirs) return false;
    return new Promise<Answer>((resolve) => {
      const answer = (confirmed: boolean) => {
        signal.removeEventListener("abort", abort);
        waiting.current = undefined;
        setPending(undefined);
        // Whatever pressed it: nothing is confirmed that nobody may do.
        resolve(confirmed && found.refused === undefined && { seen: found });
      };
      const abort = () => {
        answer(false);
      };
      signal.addEventListener("abort", abort, { once: true });
      waiting.current = answer;
      setPending({
        ...save,
        action,
        called: calledIn(declared.current, save.name),
        asker: asking.current,
        found,
        held: record,
        answer,
      });
    });
  }, []);
  return {
    confirm,
    dialog: pending === undefined ? null : <SaveDialog {...pending} />,
  };
}

const plain = (label: string) =>
  label.trim().replace(/\s+/gu, " ").toLowerCase();

/**
 * The action's label, or its name in words where nothing declares it. The name itself
 * follows where another action of the list reads the same, so no two look alike.
 */
function calledIn(declared: readonly Declaration[], name: string): string {
  const label =
    declared.find((each) => each.name === name)?.label ?? sentence(name);
  return declared.some(
    (each) => each.name !== name && plain(each.label) === plain(label),
  )
    ? `${label} (${name})`
    : label;
}

// Long enough that the second click of a double click in the frame, which
// opened this dialog, does not confirm it.
const READY_AFTER_MS = 500;

/** What it is for: the row by its name, or what else we hold of a record. */
function aboutRows({ body, found, held, row }: Pending): ResultRow[] {
  if ("record_id" in body) {
    if (held?.key != null)
      return [
        ["For", <RowName key="" name={held.name} entityKey={held.key} />],
      ];
    if (held?.metric != null)
      return [
        ["For", sentence(held.metric.split(".").at(-1) ?? ""), held.metric],
      ];
    // Nothing better is at hand.
    return held === undefined ? [["Record", spelled(body.record_id)]] : [];
  }
  if (!("entity_key" in body)) return [];
  return [
    [
      "For",
      <RowName
        key=""
        name={found.row?.name}
        was={row?.before?.name?.text}
        entityKey={body.entity_key ?? ""}
      />,
    ],
  ];
}

/** The fields it saves with, or for a hide what the record holds. */
function valueRows({ body, action, found, held }: Pending): ResultRow[] {
  const declared = action?.fields ?? [];
  const unitOf = (name: string) => {
    const unit = declared.find((field) => field.name === name)?.unit;
    return found.units?.[name] ?? (typeof unit === "string" ? unit : null);
  };
  const rows =
    "fields" in body
      ? fieldRows(body.fields, declared, unitOf, held?.fields)
      : fieldRows(held?.fields ?? {}, declared, unitOf);
  return rows.map(([term, value, name]) => [
    term,
    <Said key={name} text={value} />,
    name,
  ]);
}

/** What the save does, and where it goes. */
function doing(
  { action, body, found }: Pending,
  deletes: boolean,
): { said: string; sends: boolean } {
  if ("hide" in body)
    return {
      said: "This hides the record. It is saved with your access and logged.",
      sends: false,
    };
  const target = action?.target;
  const sends =
    action?.to !== undefined ||
    deletes ||
    (found.row?.columns.length ?? 0) > 0 ||
    (target !== undefined && !("records" in target));
  const service = action?.to ?? servicesOf(action ?? {});
  return {
    said: `${deletes ? "This deletes it. It" : "This"} ${
      sends
        ? `is sent to ${service === "" ? "an outside service" : service}`
        : "saves"
    } with your access and is logged.`,
    sends,
  };
}

function SaveDialog(pending: Pending) {
  const { called, asker, body, row, found, answer } = pending;
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setReady(true);
    }, READY_AFTER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  const label =
    "hide" in body
      ? "Hide record"
      : "record_id" in body
        ? "Edit record"
        : called;
  const deletes =
    pending.deletes !== undefined ||
    row?.deletes === true ||
    found.deletes !== undefined;
  const { refused } = found;
  const { said, sends } = doing(pending, deletes);
  const rows: ResultRow[] = [
    ...(asker === undefined ? [] : [["Asked by", asker] as const]),
    ...aboutRows(pending),
    ...(refused === undefined ? valueRows(pending) : []),
  ];
  return (
    <SideSheet
      dialog
      label={label}
      heading={
        <h2 className="text-heading font-semibold break-words text-ink">
          {label}
        </h2>
      }
      opener={null}
      onClose={() => {
        answer(false);
      }}
      footer={
        <>
          {refused === undefined && (
            <button
              type="button"
              className={`mb-button ${deletes ? "destructive" : "primary"}`}
              disabled={!ready}
              onClick={(event) => {
                if (event.detail <= 1) answer(true);
              }}
            >
              {deletes ? "Delete" : "Confirm"}
            </button>
          )}
          <button
            type="button"
            className="mb-button"
            data-first
            onClick={() => {
              answer(false);
            }}
          >
            {refused === undefined ? "Cancel" : "Close"}
          </button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          {refused !== undefined ? (
            <p role="alert" className="font-semibold break-words text-ink">
              {refused}
            </p>
          ) : (
            <>
              {row !== undefined && (
                <p role="alert" className="font-semibold text-ink">
                  {row.said}
                </p>
              )}
              {found.again === true && (
                <p role="alert" className="font-semibold text-ink">
                  {sends
                    ? "This may have been sent already. If it was, nothing more is sent."
                    : "This may have been saved already. Look at the row before you confirm it again."}
                </p>
              )}
              <p className="text-ink-secondary">{said}</p>
            </>
          )}
        </div>
        <ResultRows rows={rows} />
        {found.row !== undefined && found.row.columns.length > 0 && (
          <LeavingValues leaving={{ row: found.row, before: row?.before }} />
        )}
      </div>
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
