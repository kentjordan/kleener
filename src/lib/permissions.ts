// Wording for privacy permissions, which depends on how Kleener is running.

import type { SystemInfo } from "./types";

/** What to tell the user when Full Disk Access still isn't granted. */
export function notGrantedHint(system: SystemInfo | null): string {
  if (system && !system.appBundle) {
    return system.permissionApp
      ? `This development build uses the permissions of “${system.permissionApp}”.`
      : "This development build uses the permissions of the app that started it.";
  }
  return "After turning it on, macOS may ask you to reopen Kleener.";
}
