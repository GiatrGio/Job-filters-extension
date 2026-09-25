// False once the extension has been reloaded or updated under an open tab.
//
// The content script that was running keeps running — its timers and DOM
// observers survive — but every chrome.* call now throws or goes nowhere, and
// its storage listener never fires again. Left alone it keeps acting on stale
// state: folding cards by settings it can no longer hear change, fighting the
// fresh copy the background injects. Each loop checks this and stops itself.
export function extensionAlive(): boolean {
  try {
    return Boolean(chrome.runtime?.id);
  } catch {
    return false;
  }
}
