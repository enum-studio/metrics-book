import { ApiError } from "../../api/client";

/** A preview or profile refused while the warehouse publishes is asked for twice more. */
export function retryModelMaterial(attempt: number, error: Error) {
  return (
    attempt < 2 &&
    error instanceof ApiError &&
    error.kind === "model_material_busy"
  );
}
