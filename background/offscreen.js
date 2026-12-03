/**
 * Keeps a document alive so long-running Auto/Step waits are less likely
 * to be torn down with the service worker. The real orchestration still
 * lives in the service worker; this page just pings it.
 */
async function ping() {
  try {
    await chrome.runtime.sendMessage({ type: "OFFSCREEN_PING" });
  } catch {
    // SW may be waking
  }
}

ping();
setInterval(ping, 20000);
