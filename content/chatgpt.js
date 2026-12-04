(() => {
  // Always (re)bind: after "Reload extension" the old listener is orphaned even
  // when BUILD is unchanged, so a same-BUILD early return left no listener.
  // The previous handler is removed below before the new one is added.
  const BUILD = "0.2.32";
  window.__mindriftChatgptBuild = BUILD;
  window.__mindriftChatgptInjected = true;

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function findComposerForm() {
    return (
      document.querySelector("form[data-chatgpt-composer]") ||
      document.querySelector('form[data-thread-find-composer="true"]') ||
      document.querySelector("form[data-composer-placement]")
    );
  }

  function findComposer() {
    const form = findComposerForm();
    const scoped = form
      ? form.querySelector(
          '.ProseMirror[data-composer-markdown], [data-composer-input] [contenteditable="true"], [data-composer-markdown]'
        )
      : null;

    return (
      scoped ||
      document.querySelector(".ProseMirror[data-composer-markdown]") ||
      document.querySelector('[data-composer-input] [contenteditable="true"]') ||
      document.querySelector("#prompt-textarea") ||
      document.querySelector('[data-testid="prompt-textarea"]') ||
      document.querySelector('div.ProseMirror[contenteditable="true"][data-composer-markdown]')
    );
  }

  function findImageFileInput() {
    const form = findComposerForm() || document;
    const inputs = [...form.querySelectorAll('input[type="file"]')];
    const preferred =
      inputs.find((el) => /attach photos/i.test(el.getAttribute("aria-label") || "")) ||
      inputs.find((el) => (el.getAttribute("accept") || "").includes("image") && el.multiple) ||
      inputs.find((el) => (el.getAttribute("accept") || "").includes("image")) ||
      inputs.find((el) => /attach files/i.test(el.getAttribute("aria-label") || ""));
    return preferred || null;
  }

  function attachmentCount() {
    const area =
      document.querySelector("[data-composer-attachments]") ||
      findComposerForm()?.querySelector("[data-composer-attachments]");
    if (!area) return 0;
    const visibleParent = area.closest("[data-visible-attachments]") || area;
    const hasVisibleAttr = area.hasAttribute("data-visible-attachments") ||
      visibleParent?.hasAttribute?.("data-visible-attachments");
    // Each tile has an <img> AND a remove button: take the max per kind, never the sum.
    const counts = [
      area.querySelectorAll("img").length,
      area.querySelectorAll("button[aria-label*='remove' i]").length,
      area.querySelectorAll("[data-attachment]").length,
      area.querySelectorAll("[data-testid*='attachment' i]").length,
    ];
    const best = Math.max(...counts);
    if (best) return best;
    return hasVisibleAttr ? Math.max(1, area.children.length) : area.children.length;
  }

  function findSendButton() {
    const form = findComposerForm();
    const scope = form || document;
    const candidates = [...scope.querySelectorAll("button")];

    const match = candidates.find((b) => {
      if (b.disabled || b.getAttribute("aria-disabled") === "true") return false;
      const label = `${b.getAttribute("aria-label") || ""} ${b.textContent || ""}`.trim();
      if (/dictate|microphone|voice|voz|files and more|attach|add photos/i.test(label)) {
        return false;
      }
      return (
        /^(send|enviar)(\s|$)/i.test(label) ||
        /send message/i.test(label) ||
        /enviar mensagem/i.test(label) ||
        b.getAttribute("data-testid") === "send-button" ||
        b.getAttribute("data-testid") === "fruitjuice-send-button"
      );
    });

    if (match) return match;

    return (
      document.querySelector('[data-testid="send-button"]') ||
      document.querySelector('button[aria-label*="Send message" i]') ||
      document.querySelector('button[aria-label*="Enviar" i]')
    );
  }

  function getAssistantMessages() {
    const nodes = [
      ...document.querySelectorAll("[data-chatgpt-assistant-response]"),
      ...document.querySelectorAll('[data-markdown-text-style="assistant-message"]'),
      ...document.querySelectorAll('[data-conversation-role="assistant"]'),
      ...document.querySelectorAll('[data-message-author-role="assistant"]'),
    ];
    const unique = [...new Set(nodes)];
    return unique
      .map((n) => {
        const body =
          n.querySelector("[data-response-body]") ||
          n.closest("[data-chatgpt-assistant-response]") ||
          n;
        return (body.innerText || body.textContent || "").trim();
      })
      .filter((t) => t && !/^ChatGPT\s*(disse|said)?\s*:?\s*$/i.test(t));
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
    if (!el) {
      throw new Error(
        "ChatGPT composer not found — open chatgpt.com chat (form[data-chatgpt-composer])"
      );
    }
    el.scrollIntoView({ block: "center", behavior: "instant" });
    el.focus();
    el.click();
    await sleep(100);
    return el;
  }

  async function attachImageViaFileInput(file) {
    const input = findImageFileInput();
    if (!input) return { ok: false, reason: "no file input" };

    const before = attachmentCount();
    const dt = new DataTransfer();
    // Keep previously staged files if the input still holds them
    try {
      for (const existing of input.files || []) dt.items.add(existing);
    } catch {
      // ignore
    }
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));

    const start = Date.now();
    while (Date.now() - start < 12000) {
      if (attachmentCount() > before) return { ok: true, method: "file-input" };
      await sleep(300);
    }
    // Do NOT claim success without a visible attachment — that caused ChatGPT
    // to "run" later with missing images/prompt from the annotation page.
    return {
      ok: false,
      reason: "file-input did not show a new attachment",
      before,
      after: attachmentCount(),
    };
  }

  async function pasteImageToComposer(file) {
    const composer = await focusComposer();
    const dt = new DataTransfer();
    dt.items.add(file);
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: dt,
      writable: false,
    });
    composer.dispatchEvent(pasteEvent);

    // Also try on the form — some handlers listen higher up
    const form = findComposerForm();
    if (form) {
      const pasteEvent2 = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvent2, "clipboardData", {
        value: dt,
        writable: false,
      });
      form.dispatchEvent(pasteEvent2);
    }
    return { ok: true, method: "paste-event" };
  }

  async function pasteImage(base64, mime, filename) {
    const blob = base64ToBlob(base64, mime || "image/png");
    const file = new File([blob], filename || "image.png", {
      type: mime || "image/png",
    });

    const before = attachmentCount();

    // 1) Preferred: hidden file input inside composer form
    const viaInput = await attachImageViaFileInput(file);
    if (viaInput.ok && attachmentCount() > before) {
      await sleep(400);
      return viaInput;
    }

    // 2) Fallback: synthetic paste onto ProseMirror composer
    await pasteImageToComposer(file);
    const start = Date.now();
    while (Date.now() - start < 8000) {
      if (attachmentCount() > before) {
        await sleep(400);
        return { ok: true, method: "paste-event" };
      }
      await sleep(300);
    }

    // 3) Last resort: navigator.clipboard write + Ctrl+V (may require focus/permissions)
    try {
      await focusComposer();
      await navigator.clipboard.write([
        new ClipboardItem({ [file.type]: blob }),
      ]);
      const composer = findComposer();
      composer.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "v",
          code: "KeyV",
          ctrlKey: true,
          bubbles: true,
        })
      );
      await sleep(800);
      if (attachmentCount() > before) return { ok: true, method: "clipboard-write" };
    } catch {
      // clipboard may be denied
    }

    return {
      ok: false,
      reason: "failed to attach image to ChatGPT composer",
      before,
      after: attachmentCount(),
      viaInput,
    };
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

    // ProseMirror: select all + insertText
    composer.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(composer);
    sel.removeAllRanges();
    sel.addRange(range);

    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, text);
    } catch {
      inserted = false;
    }

    if (!inserted) {
      // InputEvent path
      composer.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: text,
        })
      );
      composer.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertText",
          data: text,
        })
      );
    }

    await sleep(200);
    const current = (composer.innerText || composer.textContent || "").trim();
    return { ok: current.length > 0 || Boolean(text), length: current.length };
  }

  async function clearComposer() {
    const composer = await focusComposer();
    if (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT") {
      composer.value = "";
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      return { ok: true };
    }
    composer.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(composer);
    sel.removeAllRanges();
    sel.addRange(range);
    try {
      document.execCommand("delete", false);
    } catch {
      composer.textContent = "";
      composer.dispatchEvent(new InputEvent("input", { bubbles: true }));
    }
    return { ok: true };
  }

  function composerSnapshot() {
    const composer = findComposer();
    const text = composer
      ? (composer.innerText || composer.textContent || "").trim()
      : "";
    return {
      hasComposer: Boolean(composer),
      text,
      textLength: text.length,
      attachmentCount: attachmentCount(),
      busy: isChatgptBusy(),
    };
  }

  async function waitUntilIdle(timeoutMs = 120000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const activity = isChatgptBusy();
      if (!activity.busy) {
        return { ok: true, waitedMs: Date.now() - start };
      }
      await sleep(700);
    }
    const activity = isChatgptBusy();
    return {
      ok: false,
      reason: `ChatGPT still busy (${activity.reason || "unknown"})`,
      waitedMs: Date.now() - start,
    };
  }

  async function sendMessage() {
    const snap = composerSnapshot();
    if (snap.busy?.busy) {
      return {
        ok: false,
        reason: `refusing send while ChatGPT is ${snap.busy.reason || "busy"}`,
        ...snap,
      };
    }
    if (!snap.textLength && snap.attachmentCount < 1) {
      return {
        ok: false,
        reason: "refusing send — composer has no prompt/images (paste did not land)",
        ...snap,
      };
    }

    await sleep(500);
    let btn = findSendButton();
    const start = Date.now();
    while ((!btn || btn.disabled) && Date.now() - start < 25000) {
      await sleep(400);
      btn = findSendButton();
    }
    if (!btn) {
      return {
        ok: false,
        reason: "send button not found — not sending Enter fallback on empty/partial paste",
        ...composerSnapshot(),
      };
    }
    const before = newestAssistant();
    window.__mindriftReplyBaseline = { node: before.node, text: before.text, at: Date.now() };
    btn.click();
    return { ok: true, method: "button", label: btn.getAttribute("aria-label") || "" };
  }

  function lastAssistantTurn() {
    const nodes = [
      ...document.querySelectorAll("[data-chatgpt-assistant-response]"),
      ...document.querySelectorAll('[data-message-author-role="assistant"]'),
      ...document.querySelectorAll('[data-conversation-role="assistant"]'),
    ];
    if (!nodes.length) return null;
    // Pick the one that appears last in the document
    return nodes.reduce((last, n) =>
      last.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING ? n : last
    );
  }

  /**
   * Busy = ChatGPT is generating right now. Only trust live UI controls, never
   * page text or CSS class names: previous prompts/replies in the same chat
   * often contain "Thinking"/"Reasoning", and finished replies keep
   * reasoning-related classes, which used to make an idle chat look busy forever.
   */
  function isChatgptBusy() {
    const scope = findComposerForm() || document;
    const stopBtn =
      scope.querySelector('[data-testid="stop-button"]') ||
      document.querySelector('[data-testid="stop-button"]') ||
      scope.querySelector(
        'button[aria-label*="Stop generating" i], button[aria-label*="Stop streaming" i]'
      );
    if (stopBtn) return { busy: true, reason: "streaming" };

    // Current builds may drop the testid. A visible "Stop…" control inside the
    // composer form is the generate/think stop button (dictation excluded).
    const form = findComposerForm();
    if (form) {
      const composerStop = [...form.querySelectorAll("button")].find((b) => {
        const label = `${b.getAttribute("aria-label") || ""} ${b.getAttribute("data-testid") || ""}`;
        return (
          /\bstop\b/i.test(label) &&
          !/dictat|record|voice|microphone|share/i.test(label) &&
          b.offsetParent !== null
        );
      });
      if (composerStop) return { busy: true, reason: "streaming" };
    }

    // Live thinking/streaming indicator, scoped to the latest assistant turn only.
    const turn = lastAssistantTurn();
    if (turn) {
      const live =
        turn.matches('[aria-busy="true"]') ||
        turn.querySelector(
          '[aria-busy="true"], .result-streaming, .streaming-animation, button[aria-label^="Thinking" i], [aria-label^="Thinking" i][role="status"]'
        );
      if (live) return { busy: true, reason: "thinking" };
    }

    return { busy: false, reason: null };
  }

  const ASSISTANT_SELECTORS = [
    "[data-chatgpt-assistant-response]",
    '[data-markdown-text-style="assistant-message"]',
    '[data-conversation-role="assistant"]',
    '[data-message-author-role="assistant"]',
  ].join(", ");

  /** Text of the newest assistant reply, by position on the page. */
  function newestAssistant() {
    const nodes = [...document.querySelectorAll(ASSISTANT_SELECTORS)];
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      // querySelectorAll is in document order; walk up to the outermost match
      // so the whole reply (not one nested fragment) is read.
      let turn = n;
      let up = n.parentElement?.closest(ASSISTANT_SELECTORS);
      while (up) {
        turn = up;
        up = up.parentElement?.closest(ASSISTANT_SELECTORS);
      }
      const body = turn.querySelector("[data-response-body]") || turn;
      const text = (body.innerText || body.textContent || "").trim();
      if (text && !/^(O\s+)?ChatGPT\s*(disse|said)?\s*:?\s*$/i.test(text)) {
        return { node: turn, text };
      }
    }
    return { node: null, text: "" };
  }

  function latestAssistantText() {
    const newest = newestAssistant();
    return {
      count: getAssistantMessages().length,
      text: newest.text,
      node: newest.node,
    };
  }

  /**
   * Is the newest reply one that appeared after our Send? The message count is
   * unreliable in long chats (ChatGPT drops old turns from the page; nested
   * matches skew it), so also compare with the newest reply seen before Send.
   */
  function isNewReply(latest, previousCount) {
    if (!latest.text) return false;
    const base = window.__mindriftReplyBaseline;
    if (base && base.at) {
      if (latest.node && base.node && latest.node === base.node) {
        // Same element: only new if it is a fresh turn ChatGPT reused (text changed)
        return latest.text !== base.text && !latest.text.startsWith(base.text);
      }
      if (latest.text !== base.text) return true;
    }
    return latest.count > previousCount;
  }

  // A reply is only "done" once it contains the expected answer. While ChatGPT
  // is thinking, the new assistant bubble already holds thinking/summary text
  // that can sit unchanged for seconds; returning that caused parse failures.
  const DEFAULT_EXPECT = ["Winner\\s*:", "Confidence\\s*:"];
  // Without the expected answer, only give up after this much idle stability.
  const UNEXPECTED_STABLE_MS = 45000;
  // Early answer: hold the same Winner+Confidence this long before accepting,
  // so a token still streaming ("Confidence: Extra" -> "Extra High") settles.
  const EARLY_ANSWER_HOLD_MS = 1200;

  /**
   * The answer block is at the top of the reply, e.g.
   *   Winner: Image B (2nd candidate)
   *   Confidence: High
   * Returns a stable key once both lines are complete, else null.
   * Mirrors shared/parse.js (content scripts cannot import modules).
   */
  function earlyAnswerKey(text) {
    if (!text) return null;
    const winner =
      text.match(/Winner\s*:\s*\**\s*(Tie|Neither)\b/i) ||
      text.match(/Winner\s*:\s*\**\s*Image\s*([AB12])\b/i) ||
      text.match(/Winner\s*:\s*\**\s*([AB])\b/i);
    if (!winner) return null;
    const after = text.slice(winner.index);
    // Require a terminator after the level so a half-streamed word can't match.
    const conf = after.match(
      /Confidence\s*:\s*\**\s*(Extra\s+High|Extra\s+Low|High|Medium|Low)\b(?=\s*(?:\(|\*|\n|$|[.;,—-]))/i
    );
    if (!conf) return null;
    // "Extra" may still be streaming toward "Extra High"/"Extra Low".
    if (/Confidence\s*:\s*\**\s*Extra\s*$/i.test(after)) return null;
    return `${winner[1].toUpperCase()}|${conf[1].replace(/\s+/g, " ").toLowerCase()}`;
  }

  async function waitForNewReply(
    previousCount,
    timeoutMs = 10 * 60 * 1000,
    hardTimeoutMs = 15 * 60 * 1000,
    expect = DEFAULT_EXPECT
  ) {
    const expectRes = (expect || []).map((src) => new RegExp(src, "i"));
    const looksComplete = (t) => expectRes.every((re) => re.test(t));
    const start = Date.now();
    let idleDeadline = start + timeoutMs;
    const hardDeadline = start + hardTimeoutMs;
    let sawStreaming = false;
    let sawThinking = false;
    let lastBusyReason = null;
    let stableText = "";
    let stableSince = 0;
    let earlyKey = null;
    let earlySince = 0;

    while (Date.now() < hardDeadline) {
      const now = Date.now();
      const activity = isChatgptBusy();
      const latestNow = latestAssistantText();
      const { count, text } = latestNow;
      const fresh = isNewReply(latestNow, previousCount);

      // Answer lines are at the top of the reply: take them as soon as they
      // are complete instead of waiting for the rest of the reply to stream.
      if (fresh) {
        const key = earlyAnswerKey(text);
        if (key && key === earlyKey) {
          if (now - earlySince >= EARLY_ANSWER_HOLD_MS) {
            const latest = latestAssistantText();
            if (isNewReply(latest, previousCount) && earlyAnswerKey(latest.text) === key) {
              return {
                ok: true,
                text: latest.text,
                messageCount: latest.count,
                waitedMs: Date.now() - start,
                sawStreaming: sawStreaming || activity.reason === "streaming",
                sawThinking,
                lastBusyReason: activity.reason || lastBusyReason,
                complete: true,
                early: true,
                stillGenerating: Boolean(activity.busy),
              };
            }
          }
        } else {
          earlyKey = key;
          earlySince = key ? now : 0;
        }
      }

      if (activity.busy) {
        lastBusyReason = activity.reason;
        if (activity.reason === "streaming") sawStreaming = true;
        if (activity.reason === "thinking") sawThinking = true;
        idleDeadline = Math.min(hardDeadline, now + timeoutMs);
        stableText = "";
        stableSince = 0;
        await sleep(earlyKey ? 400 : 700);
        continue;
      }

      if (now > idleDeadline) break;

      if (fresh && text.length > 20) {
        if (text === stableText) {
          const needMs = looksComplete(text) ? 2500 : UNEXPECTED_STABLE_MS;
          if (now - stableSince >= needMs) {
            const again = isChatgptBusy();
            if (again.busy) {
              idleDeadline = Math.min(hardDeadline, Date.now() + timeoutMs);
              await sleep(700);
              continue;
            }
            return {
              ok: true,
              text,
              messageCount: count,
              waitedMs: Date.now() - start,
              sawStreaming,
              sawThinking,
              lastBusyReason,
              complete: looksComplete(text),
            };
          }
        } else {
          stableText = text;
          stableSince = now;
        }
      }

      await sleep(500);
    }

    return {
      ok: false,
      reason: "timeout waiting for ChatGPT reply (thinking/streaming)",
      waitedMs: Date.now() - start,
      sawStreaming,
      sawThinking,
      lastBusyReason,
    };
  }

  async function pasteOnly({ prompt, images, pasteGapMs = 1200 }) {
    if (!findComposer()) {
      return {
        ok: false,
        reason:
          "ChatGPT composer not found (expected form[data-chatgpt-composer] .ProseMirror[data-composer-markdown])",
      };
    }

    const busy = isChatgptBusy();
    if (busy.busy) {
      return {
        ok: false,
        reason: `ChatGPT is still ${busy.reason || "busy"} — wait for it to finish before paste`,
        busy,
      };
    }

    await clearComposer();
    const attached = [];
    const expected = (images || []).length;

    for (let i = 0; i < expected; i++) {
      const img = images[i];
      const t0 = Date.now();
      const result = await pasteImage(
        img.base64,
        img.mime || "image/png",
        img.filename || `img-${i + 1}.png`
      );
      attached.push({ index: i, ms: Date.now() - t0, ...result, viaInput: undefined });
      if (!result.ok) {
        return {
          ok: false,
          reason: result.reason || `failed attaching image ${i + 1}`,
          attached,
          attachmentCount: attachmentCount(),
          expected,
        };
      }
      await sleep(pasteGapMs);
    }

    const countAfterImages = attachmentCount();
    if (expected > 0 && countAfterImages < expected) {
      return {
        ok: false,
        reason: `only ${countAfterImages}/${expected} images visible in composer`,
        attached,
        attachmentCount: countAfterImages,
        expected,
      };
    }

    if (prompt) {
      const textResult = await insertText(prompt);
      if (!textResult.ok) {
        return { ok: false, reason: "failed to insert prompt text", attached };
      }
      const snap = composerSnapshot();
      if (snap.textLength < Math.min(20, prompt.trim().length)) {
        return {
          ok: false,
          reason: "prompt text not visible in composer after insert",
          attached,
          attachmentCount: snap.attachmentCount,
          textLength: snap.textLength,
        };
      }
    }

    const finalSnap = composerSnapshot();
    return {
      ok: true,
      messageCount: getAssistantMessages().length,
      attachmentCount: finalSnap.attachmentCount,
      textLength: finalSnap.textLength,
      attached,
      hasComposer: true,
      expected,
    };
  }

  async function prepareAndSend(payload) {
    const pasted = await pasteOnly(payload || {});
    if (!pasted.ok) return pasted;
    const beforeCount = getAssistantMessages().length;
    const sendResult = await sendMessage();
    if (!sendResult.ok) return sendResult;
    const reply = await waitForNewReply(beforeCount);
    return { ...reply, send: sendResult, beforeCount, paste: pasted };
  }

  if (window.__mindriftChatgptOnMessage) {
    try {
      chrome.runtime.onMessage.removeListener(window.__mindriftChatgptOnMessage);
    } catch {
      // ignore
    }
  }

  window.__mindriftChatgptOnMessage = (message, _sender, sendResponse) => {
    const { type, payload } = message || {};
    // Both content scripts can live in the same tab. Never answer another
    // script's messages: the first sendResponse wins, so a reply like
    // "unknown type" here would hide the real handler's answer.
    if (typeof type !== "string" || !type.startsWith("CHATGPT_")) return false;

    const run = async () => {
      switch (type) {
        case "CHATGPT_PING": {
          const busy = isChatgptBusy();
          return {
            ok: true,
            build: BUILD,
            hasComposer: Boolean(findComposer()),
            hasForm: Boolean(findComposerForm()),
            hasFileInput: Boolean(findImageFileInput()),
            attachmentCount: attachmentCount(),
            url: location.href,
            messageCount: getAssistantMessages().length,
            busy: Boolean(busy.busy),
            busyReason: busy.reason,
          };
        }
        case "CHATGPT_WAIT_IDLE":
          return waitUntilIdle(payload?.timeoutMs ?? 120000);
        case "CHATGPT_PASTE_ONLY":
          return pasteOnly(payload || {});
        case "CHATGPT_CLEAR_COMPOSER": {
          if (!findComposer()) {
            return { ok: false, reason: "ChatGPT composer not found" };
          }
          const busy = isChatgptBusy();
          if (busy.busy) {
            return {
              ok: false,
              reason: `ChatGPT is still ${busy.reason || "busy"} — wait before paste`,
              busy,
            };
          }
          await clearComposer();
          return { ok: true, ...composerSnapshot() };
        }
        case "CHATGPT_ATTACH_IMAGE": {
          if (!findComposer()) {
            return { ok: false, reason: "ChatGPT composer not found" };
          }
          const img = payload || {};
          if (!img.base64) return { ok: false, reason: "missing image base64" };
          const t0 = Date.now();
          const result = await pasteImage(
            img.base64,
            img.mime || "image/jpeg",
            img.filename || "image.jpg"
          );
          return {
            ...result,
            ms: Date.now() - t0,
            attachmentCount: attachmentCount(),
            ...composerSnapshot(),
          };
        }
        case "CHATGPT_INSERT_TEXT": {
          if (!findComposer()) {
            return { ok: false, reason: "ChatGPT composer not found" };
          }
          const prompt = payload?.prompt || "";
          if (!prompt) return { ok: false, reason: "missing prompt text" };
          const textResult = await insertText(prompt);
          if (!textResult.ok) {
            return { ok: false, reason: "failed to insert prompt text" };
          }
          const snap = composerSnapshot();
          if (snap.textLength < Math.min(20, prompt.trim().length)) {
            return {
              ok: false,
              reason: "prompt text not visible in composer after insert",
              ...snap,
            };
          }
          return { ok: true, ...snap };
        }
        case "CHATGPT_COMPOSER_SNAPSHOT":
          return { ok: true, ...composerSnapshot(), hasComposer: Boolean(findComposer()) };
        case "CHATGPT_SEND":
          return sendMessage();
        case "CHATGPT_WAIT_REPLY":
          return waitForNewReply(
            payload?.previousCount ?? getAssistantMessages().length,
            payload?.timeoutMs,
            payload?.hardTimeoutMs,
            payload?.expect
          );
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

    run()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, reason: String(err?.message || err) }));
    return true;
  };

  chrome.runtime.onMessage.addListener(window.__mindriftChatgptOnMessage);
})();
