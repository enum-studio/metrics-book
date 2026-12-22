import { Component, useContext, type ReactNode } from "react";
import { PreviewIdentity } from "../preview-context";
import { BlockFailure } from "./state";

/**
 * How browsers and Vite say that a file of the app's own code did not load,
 * as after a deploy, when an open tab asks for a file that is gone. React
 * keeps that answer for good, so only a reload gets past it; a route's own
 * code reloads by itself once (the router's lazyRouteComponent).
 */
const CODE_GONE =
  /^(?:Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS)/iu;

export const codeGone = (error: unknown) =>
  error instanceof Error && CODE_GONE.test(error.message);

type Props = {
  /** What the block is asked for, such as the page's filters: once it changes, the block draws again. */
  asked: unknown;
  children: ReactNode;
};
/** The error is held in an object, since code may throw anything, also undefined. */
type State = { failed: { error: unknown } | null };

class Boundary extends Component<Props, State> {
  override state: State = { failed: null };
  static getDerivedStateFromError(error: unknown): State {
    return { failed: { error } };
  }
  override componentDidUpdate(before: Props, was: State) {
    // Only a failure that already stood: a block that fails on the very
    // change that asked anew would draw and fail for ever.
    if (
      this.state.failed !== null &&
      was.failed !== null &&
      before.asked !== this.props.asked &&
      JSON.stringify(before.asked) !== JSON.stringify(this.props.asked)
    )
      this.again();
  }
  again = () => {
    this.setState({ failed: null });
  };
  override render() {
    const { failed } = this.state;
    if (failed === null) return this.props.children;
    return (
      // Not a page that has drawn (pages/settled.ts).
      <div data-custom-settled="failed" className="min-w-0">
        <BlockFailure
          error={failed.error}
          retry={codeGone(failed.error) ? "reload" : this.again}
        />
      </div>
    );
  }
}

/**
 * Keeps a fault in one block's own code to that block: the rest of the page
 * stays, and the block says so with a way to draw it again. Without it the
 * error reaches the router, which replaces the whole page.
 *
 * The export renderer draws without it. No one can press a button in a file,
 * so there the error stops the page and the export fails with
 * `preview_script_failed`, rather than hand out a file with a part missing.
 */
export function BlockBoundary({ asked, children }: Props) {
  const renderer = useContext(PreviewIdentity) !== undefined;
  return renderer ? children : <Boundary asked={asked}>{children}</Boundary>;
}
