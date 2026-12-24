import { useState } from "react";
import { usePageViewer, type SignedInPageViewer } from "../../viewer";
import { NothingDrawn } from "../../../shell/states";
import { BlockEmpty } from "../state";
import { RecordList } from "./list";
import type { BlockProps } from "../types";
import { ActionDrawer } from "./action-drawer";
import { type Action, type RecordEntry, usePageDefinition } from "./data";
import { PhoneActions } from "../block-menu";
import { useLayoutWidth } from "../../layout/width";
import { Plus } from "lucide-react";
import {
  ACTION_WORDS,
  type BlockAction,
  StartButton,
  useStartActions,
} from "./start-actions";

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
  const starts = useStartActions({
    names: inputs.actions,
    actions: page?.actions,
    scope: JSON.stringify([page?.path, parameter?.value]),
  });
  const phone = useLayoutWidth() === "phone";
  const startButtons = starts.starts.map((each) => (
    <StartButton key={each.name} action={each} />
  ));
  if (viewer == null || viewer === "anonymous") return <NothingDrawn />;
  if (parameter === null || type === "")
    return (
      <div className="space-y-4">
        {startButtons.length > 0 && (
          <div
            className={`flex min-w-0 justify-end gap-2 ${phone ? "" : "flex-wrap"}`}
          >
            {phone ? <PhoneActions actions={starts.starts} /> : startButtons}
          </div>
        )}
        <BlockEmpty>Choose an entity to read its records.</BlockEmpty>
        {starts.panel}
      </div>
    );
  const write = (definition: Action) => {
    setAction({ definition, viewer });
  };
  const over: BlockAction[] = [
    ...actions.map((entry) => ({
      name: entry.name,
      label: entry.label,
      icon: Plus,
      primary: false,
      start: () => {
        write(entry);
      },
    })),
    ...starts.starts,
  ];
  return (
    <div className="space-y-4">
      {phone && over.length > 0 && (
        <div className="flex min-w-0 justify-end gap-2">
          <PhoneActions actions={over} />
        </div>
      )}
      {!phone && over.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {actions.map((entry) => (
            <button
              key={entry.name}
              className="mb-button"
              onClick={() => {
                write(entry);
              }}
            >
              <span className={ACTION_WORDS} title={entry.label}>
                {entry.label}
              </span>
            </button>
          ))}
          {startButtons.length > 0 && (
            <div className="ml-auto flex min-w-0 flex-wrap justify-end gap-2">
              {startButtons}
            </div>
          )}
        </div>
      )}
      {starts.panel}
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
