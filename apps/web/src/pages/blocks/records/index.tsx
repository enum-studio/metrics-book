import { useState } from "react";
import { usePageViewer, type SignedInPageViewer } from "../../viewer";
import { NothingDrawn } from "../../../shell/states";
import { BlockEmpty } from "../state";
import { RecordList } from "./list";
import type { BlockProps } from "../types";
import { ActionDrawer } from "./action-drawer";
import { type Action, type RecordEntry, usePageDefinition } from "./data";

export default function Records({ inputs, parameter }: BlockProps) {
  const type = typeof inputs.type === "string" ? inputs.type : "";
  const page = usePageDefinition();
  const viewer = usePageViewer(true);
  const [action, setAction] = useState<{
    definition: Action;
    record?: RecordEntry;
    hide?: boolean;
    viewer: SignedInPageViewer;
  } | null>(null);
  const actions =
    page?.actions?.filter(
      (entry) => "records" in entry.target && entry.target.records === type,
    ) ?? [];
  if (viewer == null || viewer === "anonymous") return <NothingDrawn />;
  if (parameter === null || type === "")
    return <BlockEmpty>Choose an entity to read its records.</BlockEmpty>;
  return (
    <div className="space-y-4">
      {actions.map((entry) => (
        <button
          key={entry.name}
          className="mb-button"
          onClick={() => {
            setAction({ definition: entry, viewer });
          }}
        >
          {entry.label}
        </button>
      ))}
      <RecordList
        viewer={viewer}
        type={type}
        entityKey={parameter.value}
        history={inputs.history === true}
        actions={actions}
        change={(definition, record, hide) => {
          setAction({ definition, record, hide, viewer });
        }}
      />
      {action !== null && action.viewer === viewer && (
        <ActionDrawer
          viewer={viewer}
          action={action.definition}
          record={action.record}
          hide={action.hide}
          entityKey={parameter.value}
          close={() => {
            setAction(null);
          }}
        />
      )}
    </div>
  );
}
