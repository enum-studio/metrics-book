import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, read } from "../../api/client";
import { viewingQueryReference } from "../../api/account-reference";
import { Labelled, Modal } from "../../admin/modal";
import { INPUT } from "../../admin/ui";
import { usePageNameOf } from "../value-names";
import type { MetricRef, Page } from "../data";
import type { PageFilters } from "../filters";
import type { PageViewer } from "../viewer";
import { ANNOTATION_TYPE, type Annotation } from "./data";
import { ActionField, fieldValues } from "./records/action-field";
import { usePageDefinition, type Action } from "./records/data";
import { scopedInput, type Parameter } from "./types";

type RecordType = NonNullable<Page["record_types"]>[number];

/**
 * What a reader may do to a trend's notes: the page's declared actions that
 * write the `annotation` record type, which the page answer already limits to
 * the ones Cerbos lets this reader run, and the type's own declaration. Nothing
 * here decides anything; the write goes through the same action route, which
 * decides and audits it again.
 */
export type NoteWriter = {
  actions: readonly Action[];
  /** Whether a note covers one day or a range, and the dimensions it may be limited to. */
  date: "point" | "range";
  narrowBy: readonly string[];
  /** The signed-in person's id: a note they wrote is theirs to edit or hide. */
  me: string;
};

const sameMetric = (type: RecordType, metric: MetricRef) =>
  type.attach !== undefined &&
  (type.attach.metrics === "any" ||
    type.attach.metrics.some(
      (each) =>
        each.dataset === metric.dataset && each.metric === metric.metric,
    ));

/** The writer for one metric's trend, or null where this reader has no way to add a note. */
export function useNoteWriter(
  metric: MetricRef,
  viewer: PageViewer | null,
): NoteWriter | null {
  const page = usePageDefinition();
  // Only observed: the app shell asks, and the page preview bundle must not.
  const viewing = useQuery({ ...viewingQueryReference, enabled: false }).data;
  // Only the signed-in person's own page: not a preview, an export or a view as
  // someone else. Until the shell has answered that nobody is viewed, show nothing.
  if (viewer === null || !viewer.startsWith("person:") || viewing !== null)
    return null;
  const type = page?.record_types?.find(
    (each) => each.name === ANNOTATION_TYPE,
  );
  const actions =
    page?.actions?.filter(
      (each) =>
        "records" in each.target && each.target.records === ANNOTATION_TYPE,
    ) ?? [];
  if (
    type?.attach === undefined ||
    type.attach.date === "period" ||
    actions.length === 0 ||
    !sameMetric(type, metric)
  )
    return null;
  return {
    actions,
    date: type.attach.date,
    narrowBy: type.attach.narrow_by,
    me: viewer.slice("person:".length),
  };
}

export type NoteSheetState =
  | { kind: "add"; action: Action }
  | { kind: "edit" | "hide"; action: Action; note: Annotation };

const TITLES = { add: "Add note", edit: "Edit note", hide: "Hide note" };

/** The dimension filters the page has, as the values a note may be limited to. */
function narrowOptions(
  writer: NoteWriter,
  filters: PageFilters,
  parameter: Parameter,
) {
  return scopedInput(filters.input, parameter).filters.flatMap((filter) =>
    writer.narrowBy.includes(filter.field)
      ? [{ field: filter.field, values: filter.values.map(String) }]
      : [],
  );
}

/** A form to add, edit or hide one note on a trend, run through the action that writes it. */
export function NoteSheet({
  state,
  writer,
  metric,
  label,
  range,
  filters,
  parameter,
  close,
}: {
  state: NoteSheetState;
  writer: NoteWriter;
  metric: MetricRef;
  /** What the trend is called, so the form says which one it writes to. */
  label: string;
  range: { start: string; end: string };
  filters: PageFilters;
  parameter: Parameter;
  close: () => void;
}) {
  const client = useQueryClient();
  const valueName = usePageNameOf();
  const { action } = state;
  const adding = state.kind === "add";
  const [from, setFrom] = useState(range.end);
  const [to, setTo] = useState("");
  const [kept, setKept] = useState<ReadonlySet<string>>(new Set());
  const [confirmed, setConfirmed] = useState(false);
  const options = adding ? narrowOptions(writer, filters, parameter) : [];
  // One value limits a note; with several chosen no one of them speaks for it.
  const single = options.filter((each) => each.values.length === 1);
  const several = options.filter((each) => each.values.length > 1);
  const limited = single.filter((each) => !kept.has(each.field));
  const write = useMutation({
    mutationFn: (data: FormData) => {
      const path = { name: action.name };
      if (state.kind === "hide")
        return read(
          api.POST("/api/v1/actions/{name}", {
            params: { path },
            body: { record_id: state.note.id, hide: true },
          }),
        );
      const fields = fieldValues(action.fields, data);
      if (state.kind === "edit")
        return read(
          api.POST("/api/v1/actions/{name}", {
            params: { path },
            body: { record_id: state.note.id, fields },
          }),
        );
      const narrow = Object.fromEntries(
        limited.flatMap((each) =>
          each.values[0] === undefined ? [] : [[each.field, each.values[0]]],
        ),
      );
      return read(
        api.POST("/api/v1/actions/{name}", {
          params: { path },
          body: {
            attach_metric: metric.metric,
            attach_from: from,
            ...(writer.date === "range" && to !== "" && to > from
              ? { attach_to: to }
              : {}),
            ...(Object.keys(narrow).length > 0 ? { narrow } : {}),
            fields,
          },
        }),
      );
    },
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ["pages", "annotations"] }),
        client.invalidateQueries({ queryKey: ["pages", "custom-data"] }),
      ]);
      close();
    },
  });
  // The hide form already asks; the action asks again only where it says to.
  const sure = action.confirm === true && state.kind !== "hide";
  return (
    <Modal
      title={TITLES[state.kind]}
      submit={
        write.isPending
          ? "Saving"
          : confirmed
            ? `Confirm ${TITLES[state.kind].toLowerCase()}`
            : state.kind === "hide"
              ? "Hide note"
              : "Save"
      }
      destructive={state.kind === "hide"}
      pending={write.isPending}
      error={write.error}
      onClose={close}
      onSubmit={(data) => {
        if (sure && !confirmed) setConfirmed(true);
        else write.mutate(data);
      }}
    >
      <p className="text-meta text-ink-secondary">{label}</p>
      {state.kind === "hide" ? (
        <p>
          Hide this note from the trend? Its history stays available.
          <span className="mt-1 block text-ink-secondary">
            {state.note.text}
          </span>
        </p>
      ) : (
        action.fields.map((field) => (
          <ActionField
            key={field.name}
            field={field}
            current={
              state.kind === "edit" ? state.note.fields[field.name] : undefined
            }
            error={write.error}
            multiline
          />
        ))
      )}
      {adding && (
        <>
          <Labelled label={writer.date === "range" ? "From" : "Day"}>
            <input
              required
              className={INPUT}
              type="date"
              min={range.start}
              max={range.end}
              value={from}
              onChange={(event) => {
                setFrom(event.target.value);
                setConfirmed(false);
              }}
            />
          </Labelled>
          {writer.date === "range" && (
            <Labelled label="To (optional)">
              <input
                className={INPUT}
                type="date"
                min={from}
                max={range.end}
                value={to}
                onChange={(event) => {
                  setTo(event.target.value);
                  setConfirmed(false);
                }}
              />
            </Labelled>
          )}
          {single.map((each) => (
            <label key={each.field} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={!kept.has(each.field)}
                onChange={(event) => {
                  setKept((previous) => {
                    const next = new Set(previous);
                    if (event.target.checked) next.delete(each.field);
                    else next.add(each.field);
                    return next;
                  });
                }}
              />
              <span>
                Only for {each.field.split(".").at(-1) ?? each.field}:{" "}
                {valueName(each.values[0] ?? "", each.field)}
              </span>
            </label>
          ))}
          {several.map((each) => (
            <p key={each.field} className="text-meta text-ink-secondary">
              Not limited to {each.field.split(".").at(-1) ?? each.field}: the
              page shows {String(each.values.length)} values.
            </p>
          ))}
        </>
      )}
    </Modal>
  );
}
