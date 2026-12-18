import { readable } from "../../shell/text";
import { utcDateTime } from "../../shell/dates";
import { momentWords, readerZone } from "./period";

export function executionStatus(status: string) {
  return status === "passed" ? "Succeeded" : readable(status);
}

/** A moment in the reader's zone, with UTC on hover. */
export function ExecutionTime({ value }: { value: string }) {
  return (
    <time dateTime={value} title={utcDateTime(value)}>
      {momentWords(value, readerZone())}
    </time>
  );
}
