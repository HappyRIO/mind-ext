/**
 * Keeps a document alive and regularly asks the service worker to refresh
 * annotation expire timer / page status.
 */
async function ping() {
  try {
    await chrome.runtime.sendMessage({ type: "OFFSCREEN_PING" });
  } catch {
    // SW may be waking
  }
}

ping();
setInterval(ping, 5000);
