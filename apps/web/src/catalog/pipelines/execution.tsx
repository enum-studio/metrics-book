import { readable } from "../../shell/text";
import { utcDateTime } from "../../shell/dates";

export function executionStatus(status: string) {
  return status === "passed" ? "Succeeded" : readable(status);
}

export function ExecutionTime({ value }: { value: string }) {
  return <time dateTime={value}>{utcDateTime(value)}</time>;
}
