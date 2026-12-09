import {
  useMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { Laptop, Link2, LogOut } from "lucide-react";
import { api, read } from "../api/client";
import { forgetKept } from "../api/kept-answers";
import { clearShared } from "../pages/shared-filters";
import { CopyValue } from "../shell/page";
import { ErrorState } from "../shell/states";
import { ConfirmButton, Page } from "../admin/ui";
import { Grants } from "./grants";

export function finishSignOut(client: QueryClient, navigate: () => void) {
  client.clear();
  clearShared();
  forgetKept();
  navigate();
}

export function ConnectApp({ readOnly = false }: { readOnly?: boolean }) {
  return (
    <section className="panel grid gap-4" aria-labelledby="connect-another">
      <h2 id="connect-another" className="section-title">
        Connect an app
      </h2>
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <div className="grid min-w-0 content-start gap-2">
          <h3 className="flex items-center gap-2 font-medium">
            <Link2 size={16} aria-hidden="true" /> AI assistants
          </h3>
          <p className="page-note">
            Add the workspace MCP URL in Claude, ChatGPT or Cursor.
          </p>
          {!readOnly && (
            <CopyValue label="MCP URL" value={`${location.origin}/api/mcp`} />
          )}
        </div>
        <div className="grid min-w-0 content-start gap-2">
          <h3 className="flex items-center gap-2 font-medium">
            <Laptop size={16} aria-hidden="true" /> Command line
          </h3>
          <p className="page-note">
            Use the Metrics Book CLI to sign into your workspace.
          </p>
          {!readOnly && (
            <CopyValue
              label="Command line sign-in"
              value={`mb login --url ${location.origin}`}
            />
          )}
        </div>
      </div>
    </section>
  );
}

export function SignOutAll({
  pending = false,
  onConfirm,
}: {
  pending?: boolean;
  onConfirm?: () => void;
}) {
  return (
    <section
      className="panel flex flex-wrap items-center justify-between gap-3"
      aria-labelledby="sign-out-everywhere"
    >
      <div className="min-w-0">
        <h2
          id="sign-out-everywhere"
          className="section-title flex items-center gap-2"
        >
          <LogOut size={16} aria-hidden="true" />
          Sign out everywhere
        </h2>
        <p className="page-note">
          Ends every browser session and disconnects every app.
        </p>
      </div>
      {onConfirm && (
        <ConfirmButton
          label="Sign out everywhere"
          question="This disconnects every app and ends every browser session, including this one. You will need to sign in and connect your apps again."
          confirm="Sign out everywhere"
          disabled={pending}
          onConfirm={onConfirm}
        />
      )}
    </section>
  );
}

export default function Connections() {
  const client = useQueryClient();
  const signOut = useMutation({
    mutationFn: () => read(api.POST("/api/v1/me/sign-out-everywhere")),
    onSuccess: () => {
      finishSignOut(client, () => {
        window.location.assign("/sign-in");
      });
    },
  });
  return (
    <Page
      title="My connected apps"
      note="Review and disconnect AI assistants and command-line apps. All times are UTC."
    >
      <Grants own />
      <ConnectApp />
      <SignOutAll
        pending={signOut.isPending}
        onConfirm={() => {
          signOut.mutate();
        }}
      />
      {signOut.isError && <ErrorState error={signOut.error} />}
    </Page>
  );
}
