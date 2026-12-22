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
type Inner = Props & { renderer: boolean };
/** The error is held in an object, since code may throw anything, also undefined. */
type State = { failed: { error: unknown } | null };

class Boundary extends Component<Inner, State> {
  override state: State = { failed: null };
  static getDerivedStateFromError(error: unknown): State {
    return { failed: { error } };
  }
  override componentDidUpdate(before: Inner, was: State) {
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
  override componentDidCatch(error: unknown) {
    // As an error nothing caught, which the renderer stops at.
    if (this.props.renderer) reportError(error);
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
 * In the export renderer it also reports the error to the window. No one can
 * press a button in a file, so the export fails at once with
 * `preview_script_failed`, rather than hand out a file with a part missing.
 */
export function BlockBoundary(props: Props) {
  const renderer = useContext(PreviewIdentity) !== undefined;
  return <Boundary {...props} renderer={renderer} />;
}
