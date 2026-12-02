import { QuestionsChip } from "../questions/questions-chip";
import { SaveButton } from "../saved/save-button";
import { UsageChip } from "../usage/usage-chip";
import { QUESTION_KINDS, USAGE_KINDS, type ResourceRef } from "./resource-kind";
import { usePerson } from "./use-person";

/** The usage and questions chips: facts about a resource, for the line under its name. */
export function ResourceChips(props: ResourceRef) {
  const person = usePerson();
  if (!person) return null;
  return (
    <>
      {USAGE_KINDS.has(props.kind) && <UsageChip {...props} />}
      {QUESTION_KINDS.has(props.kind) && <QuestionsChip {...props} />}
    </>
  );
}

/**
 * What every resource header carries beside its name: Save, the usage chip
 * and, where questions apply, the questions chip. One mount point, so each
 * feature changes its own component and never the six headers. A header that
 * keeps its facts on a line of their own passes `chips={false}` and mounts
 * `ResourceChips` there, so the action row stays short on a phone.
 */
export function ResourceMeta({
  chips = true,
  ...props
}: ResourceRef & { chips?: boolean }) {
  const person = usePerson();
  if (!person) return null;
  return (
    <div className="resource-meta" data-resource-meta={props.kind}>
      <SaveButton {...props} />
      {chips && <ResourceChips {...props} />}
    </div>
  );
}
