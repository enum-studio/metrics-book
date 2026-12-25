/*
 * An app may keep the person signed in at its own server for as long as its page
 * trades new tokens (D3 of the apps spec). Before the person's session here ends,
 * the apps' pages in every tab are told, so theirs ends first and not up to two
 * minutes later.
 */

const CHANNEL = "mb.signing-out";

/** Tells the apps' pages of every tab, this one's too. Call it before the session ends. */
export function tellSigningOut() {
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage(null);
  channel.close();
}

/** Calls back when a tab signs out. Returns the function that stops it. */
export function onSigningOut(listener: () => void) {
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = listener;
  return () => {
    channel.close();
  };
}
