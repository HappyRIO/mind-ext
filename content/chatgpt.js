(() => {
  if (window.__mindriftChatgptInjected) return;
  window.__mindriftChatgptInjected = true;

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function findComposer() {
    return (
      document.querySelector("#prompt-textarea") ||
      document.querySelector('[data-testid="prompt-textarea"]') ||
      document.querySelector('div[contenteditable="true"]#prompt-textarea') ||
      document.querySelector('div.ProseMirror[contenteditable="true"]') ||
      document.querySelector('form textarea') ||
      document.querySelector('textarea[placeholder*="Message"]') ||
      document.querySelector('div[contenteditable="true"][data-placeholder]') ||
      document.querySelector('div[contenteditable="true"]')
    );
  }

  function findSendButton() {
    return (
      document.querySelector('[data-testid="send-button"]') ||
      document.querySelector('button[aria-label*="Send" i]') ||
      document.querySelector('button[data-testid="fruitjuice-send-button"]') ||
      [...document.querySelectorAll("form button")].find((b) => {
        const label = `${b.getAttribute("aria-label") || ""} ${b.textContent || ""}`;
        return /send/i.test(label) && !b.disabled;
      })
    );
  }

  function getAssistantMessages() {
    const nodes = [
      ...document.querySelectorAll('[data-message-author-role="assistant"]'),
      ...document.querySelectorAll('div[data-message-author-role="assistant"]'),
    ];
    // Prefer unique
    const unique = [...new Set(nodes)];
    return unique.map((n) => (n.innerText || n.textContent || "").trim()).filter(Boolean);
  }

  function base64ToBlob(base64, mime) {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime || "image/png" });
  }

  async function focusComposer() {
    const el = findComposer();
    if (!el) throw new Error("ChatGPT composer not found — open a chat tab");
    el.focus();
    el.click();
    return el;
  }

  async function pasteImage(base64, mime, filename) {
    const composer = await focusComposer();
    const blob = base64ToBlob(base64, mime || "image/png");
    const file = new File([blob], filename || "image.png", {
      type: mime || "image/png",
    });

    const dt = new DataTransfer();
    dt.items.add(file);

    // Chromium often ignores clipboardData passed to the ClipboardEvent constructor.
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: dt,
      writable: false,
    });
    const pasted = composer.dispatchEvent(pasteEvent);

    // Fallback: drop-like attach if paste ignored
    if (!pasted) {
      const input =
        document.querySelector('input[type="file"][accept*="image"]') ||
        document.querySelector('input[type="file"]');
      if (input) {
        const dt2 = new DataTransfer();
        dt2.items.add(file);
        input.files = dt2.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }

    await sleep(700);
    return { ok: true };
  }

  async function insertText(text) {
    const composer = await focusComposer();

    if (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT") {
      const proto = window.HTMLTextAreaElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      desc?.set?.call(composer, text);
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      return { ok: true };
    }

    // contenteditable / ProseMirror
    composer.focus();
    try {
      document.execCommand("selectAll", false);
      document.execCommand("insertText", false, text);
    } catch {
      composer.textContent = text;
      composer.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
    }
    await sleep(200);
    return { ok: true };
  }

  async function clearComposer() {
    const composer = await focusComposer();
    if (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT") {
      composer.value = "";
      composer.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      composer.focus();
      document.execCommand("selectAll", false);
      document.execCommand("delete", false);
    }
    return { ok: true };
  }

  async function sendMessage() {
    await sleep(400);
    let btn = findSendButton();
    const start = Date.now();
    while ((!btn || btn.disabled) && Date.now() - start < 20000) {
      await sleep(300);
      btn = findSendButton();
    }
    if (!btn) {
      // Enter key fallback
      const composer = await focusComposer();
      composer.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
        })
      );
      return { ok: true, method: "enter" };
    }
    btn.click();
    return { ok: true, method: "button" };
  }

  async function waitForNewReply(previousCount, timeoutMs = 180000) {
    const start = Date.now();
    let sawStreaming = false;

    while (Date.now() - start < timeoutMs) {
      const msgs = getAssistantMessages();
      const busy =
        document.querySelector('button[aria-label*="Stop" i]') ||
        document.querySelector('[data-testid="stop-button"]') ||
        document.querySelector('button[aria-label*="Stop generating" i]');

      if (busy) sawStreaming = true;

      if (msgs.length > previousCount && !busy) {
        // Settle so final text is complete
        await sleep(800);
        const settled = getAssistantMessages();
        const text = settled[settled.length - 1] || "";
        if (text.length > 20) {
          return {
            ok: true,
            text,
            messageCount: settled.length,
            waitedMs: Date.now() - start,
            sawStreaming,
          };
        }
      }
      await sleep(500);
    }
    return { ok: false, reason: "timeout waiting for ChatGPT reply" };
  }

  async function prepareAndSend({ prompt, images, pasteGapMs = 900 }) {
    if (!findComposer()) {
      return { ok: false, reason: "ChatGPT composer not found" };
    }

    const beforeCount = getAssistantMessages().length;
    await clearComposer();

    // Images first (refs → A → B), then prompt text
    for (let i = 0; i < (images || []).length; i++) {
      const img = images[i];
      await pasteImage(img.base64, img.mime || "image/png", img.filename || `img-${i + 1}.png`);
      await sleep(pasteGapMs);
    }

    if (prompt) {
      await insertText(prompt);
      await sleep(400);
    }

    const sendResult = await sendMessage();
    if (!sendResult.ok) return sendResult;

    const reply = await waitForNewReply(beforeCount);
    return { ...reply, send: sendResult, beforeCount };
  }

  async function pasteOnly({ prompt, images, pasteGapMs = 900 }) {
    if (!findComposer()) {
      return { ok: false, reason: "ChatGPT composer not found" };
    }
    await clearComposer();
    for (let i = 0; i < (images || []).length; i++) {
      const img = images[i];
      await pasteImage(img.base64, img.mime || "image/png", img.filename || `img-${i + 1}.png`);
      await sleep(pasteGapMs);
    }
    if (prompt) await insertText(prompt);
    return { ok: true, messageCount: getAssistantMessages().length };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    const { type, payload } = message || {};

    const run = async () => {
      switch (type) {
        case "CHATGPT_PING":
          return {
            ok: true,
            hasComposer: Boolean(findComposer()),
            url: location.href,
            messageCount: getAssistantMessages().length,
          };
        case "CHATGPT_PASTE_ONLY":
          return pasteOnly(payload || {});
        case "CHATGPT_SEND":
          return sendMessage();
        case "CHATGPT_WAIT_REPLY":
          return waitForNewReply(payload?.previousCount ?? getAssistantMessages().length, payload?.timeoutMs);
        case "CHATGPT_PREPARE_AND_SEND":
          return prepareAndSend(payload || {});
        case "CHATGPT_GET_LAST_REPLY": {
          const msgs = getAssistantMessages();
          return { ok: true, text: msgs[msgs.length - 1] || "", messageCount: msgs.length };
        }
        case "CHATGPT_MESSAGE_COUNT":
          return { ok: true, messageCount: getAssistantMessages().length };
        default:
          return { ok: false, reason: `unknown type ${type}` };
      }
    };

    run().then(sendResponse).catch((err) =>
      sendResponse({ ok: false, reason: String(err?.message || err) })
    );
    return true;
  });
})();
