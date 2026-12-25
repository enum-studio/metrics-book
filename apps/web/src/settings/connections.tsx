import {
  useMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { LogOut } from "lucide-react";
import { api, read } from "../api/client";
import { forgetKept } from "../api/kept-answers";
import { tellSigningOut } from "../apps/signing-out";
import { clearShared } from "../pages/shared-filters";
import { ErrorState } from "../shell/states";
import { ConfirmButton, Page } from "../admin/ui";
import { ConnectApp } from "./connect-guide";
import { OwnAssistants } from "./assistants";

export function finishSignOut(client: QueryClient, navigate: () => void) {
  client.clear();
  clearShared();
  forgetKept();
  navigate();
}

/** The apps that are open hear of it first, so what they keep of the person goes too. */
export function signOutEverywhere() {
  tellSigningOut();
  return read(api.POST("/api/v1/me/sign-out-everywhere"));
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
    mutationFn: signOutEverywhere,
    onSuccess: () => {
      finishSignOut(client, () => {
        window.location.assign("/sign-in");
      });
    },
  });
  return (
    <Page
      title="My connected apps"
      note={
        <>
          <b className="font-medium text-ink">Look</b> lets an assistant read
          what you can see in an app.{" "}
          <b className="font-medium text-ink">Look and ask</b> also lets it
          prepare changes. Nothing changes until you approve. All times are UTC.
        </>
      }
    >
      <OwnAssistants />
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
