import { Component, type ReactNode } from "react";
import { ApiError } from "../../api/client";
import { ErrorState } from "../../shell/states";

export class LineageBoundary extends Component<
  { children: ReactNode; fallbackLink?: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? (
      <>
        <ErrorState
          error={
            new ApiError(
              0,
              "lineage_unavailable",
              "Lineage could not be loaded. Reload the page to try again.",
            )
          }
        />
        {this.props.fallbackLink}
      </>
    ) : (
      this.props.children
    );
  }
}
