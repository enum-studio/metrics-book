export type GuardedFetchFailure =
  | "scheme"
  | "host"
  | "address"
  | "redirect"
  | "timeout"
  | "too_large"
  | "network"
  | "invalid";

export class GuardedFetchError extends Error {
  readonly reason: GuardedFetchFailure;
  readonly status: number | undefined;
  /** The refused address, for logs only: messages never carry it. */
  readonly address: string | undefined;

  constructor(
    reason: GuardedFetchFailure,
    message: string,
    cause?: unknown,
    address?: string,
    status?: number,
  ) {
    super(message, { cause });
    this.name = "GuardedFetchError";
    this.reason = reason;
    this.address = address;
    this.status = status;
  }
}
