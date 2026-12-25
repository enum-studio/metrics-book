import { QuestionsSection } from "../../questions/questions-section";
import { movable } from "./typing";

/** The layout's questions part, under the sections; a guide's keeps its column. */
export function QuestionsPart({
  guide,
  path,
  label,
  className,
}: {
  guide: boolean;
  path: string;
  label: string;
  /** The questions part's own class in the layout. */
  className?: string | undefined;
}) {
  return (
    <div
      {...movable}
      data-mb-part="questions"
      className={[guide ? "guide-reading mt-12" : "mt-8", className]
        .filter(Boolean)
        .join(" ")}
    >
      <div className={guide ? "guide-main" : "contents"}>
        <QuestionsSection kind="page" target={path} label={label} />
      </div>
    </div>
  );
}
