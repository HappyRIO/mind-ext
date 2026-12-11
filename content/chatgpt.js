(() => {
  // Always (re)bind: after "Reload extension" the old listener is orphaned even
  // when BUILD is unchanged, so a same-BUILD early return left no listener.
  // The previous handler is removed below before the new one is added.
  const BUILD = "0.2.86";
  window.__mindriftChatgptBuild = BUILD;
  window.__mindriftChatgptInjected = true;

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function findComposerForm() {
    return (
      document.querySelector("form[data-chatgpt-composer]") ||
      document.querySelector('form[data-thread-find-composer="true"]') ||
      document.querySelector("form[data-composer-placement]") ||
      // Logged-out / alternate shells still expose a conversation form.
      document.querySelector('form[action*="conversation"]') ||
      // Mobile / marketing shell: textarea lives in a plain form.
      document.querySelector("#mobile-composer-prompt")?.closest("form") ||
      document.querySelector("#prompt-textarea")?.closest("form") ||
      document.querySelector('textarea[name="prompt-textarea"]')?.closest("form") ||
      document.querySelector(".ProseMirror[data-composer-markdown]")?.closest("form")
    );
  }

  function composerText(el) {
    if (!el) return "";
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      return String(el.value || "").trim();
    }
    return (el.innerText || el.textContent || "").trim();
  }

  function findComposer() {
    const form = findComposerForm();
    const scoped = form
      ? form.querySelector(
          '.ProseMirror[data-composer-markdown], [data-composer-input] [contenteditable="true"], [data-composer-markdown], [contenteditable="true"][role="textbox"], #prompt-textarea, textarea[name="prompt-textarea"], #mobile-composer-prompt'
        )
      : null;

    return (
      scoped ||
      document.querySelector(".ProseMirror[data-composer-markdown]") ||
      document.querySelector('[data-composer-input] [contenteditable="true"]') ||
      document.querySelector("#prompt-textarea") ||
      document.querySelector('textarea[name="prompt-textarea"]') ||
      document.querySelector("#mobile-composer-prompt") ||
      document.querySelector('[data-testid="prompt-textarea"]') ||
      document.querySelector('div.ProseMirror[contenteditable="true"][data-composer-markdown]') ||
      document.querySelector('div.ProseMirror[contenteditable="true"][role="textbox"]') ||
      document.querySelector('[contenteditable="true"][role="textbox"]') ||
      document.querySelector('div.ProseMirror[contenteditable="true"]')
    );
  }

  function isSendControlDisabled(btn) {
    if (!btn) return true;
    if (btn.disabled) return true;
    if (btn.getAttribute("aria-disabled") === "true") return true;
    if (btn.getAttribute("data-disabled") === "true") return true;
    return false;
  }

  function isSendLabel(label) {
    const t = String(label || "").trim();
    if (!t) return false;
    if (/dictate|microphone|voice|voz|files and more|attach|add photos|stop|dictat/i.test(t)) {
      return false;
    }
    return (
      /^(send|enviar)(\b|$)/i.test(t) ||
      /send (message|prompt|dictated)/i.test(t) ||
      /enviar mensagem/i.test(t) ||
      /^submit$/i.test(t)
    );
  }

  function scoreFileInput(el, { preferGeneral = false } = {}) {
    if (!(el instanceof HTMLInputElement) || el.type !== "file") return -1;
    const id = (el.id || "").toLowerCase();
    const testid = (el.getAttribute("data-testid") || "").toLowerCase();
    const aria = (el.getAttribute("aria-label") || "").toLowerCase();
    const accept = (el.getAttribute("accept") || "").toLowerCase();
    let score = 1;
    if (/upload-files|upload_files/.test(id)) score += 45;
    else if (/upload-photos|upload_photos/.test(id)) score += preferGeneral ? 5 : 40;
    if (/upload|file|photo|attach/.test(testid)) score += 30;
    if (/attach (photos|files)|add photos|upload|add files/.test(aria)) score += 25;
    if (preferGeneral) {
      // ZIP / docs need #upload-files (or open accept), not photos-only.
      if (!accept || accept.includes("*") || /zip|octet-stream|application/.test(accept)) {
        score += 30;
      }
      if (accept.includes("image") && !/zip|\*/.test(accept)) score -= 35;
      if (/photo|camera/.test(`${id} ${testid} ${aria}`)) score -= 20;
    } else if (accept.includes("image")) {
      score += 20;
    }
    if (el.multiple) score += 10;
    // Prefer open-ended file inputs (current ChatGPT #upload-files) over camera-only.
    if (!accept) score += 8;
    // React auto-ids (#_r_329_) are often ephemeral menu pickers — deprioritize.
    if (/^_r_|^r:|^:r/.test(id)) score -= 25;
    if (/camera|avatar|profile|crop/.test(`${id} ${testid} ${aria}`)) score -= 50;
    return score;
  }

  function listFileInputCandidates({ preferGeneral = false } = {}) {
    const form = findComposerForm();
    const seen = new Set();
    const ranked = [];

    const push = (el, inForm) => {
      if (!el || seen.has(el)) return;
      const score = scoreFileInput(el, { preferGeneral });
      if (score <= 0) return;
      seen.add(el);
      ranked.push({ el, score, inForm: Boolean(inForm) });
    };

    // Explicit known ids / testids first (ChatGPT 2026 renames).
    for (const sel of [
      "#upload-files",
      "#upload-photos",
      'input[data-testid="upload-files-input"]',
      'input[data-testid="upload-photos-input"]',
      'input[data-testid*="upload-file" i]',
      'input[data-testid*="upload-photo" i]',
    ]) {
      push(document.querySelector(sel), Boolean(form && form.contains(document.querySelector(sel))));
    }

    if (form) {
      for (const el of form.querySelectorAll('input[type="file"]')) push(el, true);
    }
    for (const el of document.querySelectorAll('input[type="file"]')) push(el, form?.contains(el));

    ranked.sort(
      (a, b) => b.score - a.score || (b.inForm ? 1 : 0) - (a.inForm ? 1 : 0)
    );
    return ranked;
  }

  function findImageFileInput() {
    return listFileInputCandidates()[0]?.el || null;
  }

  function describeFileInput(input) {
    if (!input) return null;
    return {
      id: input.id || null,
      testId: input.getAttribute("data-testid"),
      accept: input.getAttribute("accept"),
      multiple: input.multiple,
      aria: input.getAttribute("aria-label"),
      score: scoreFileInput(input),
    };
  }

  function isLikelyAttachmentImage(img) {
    const alt = `${img.getAttribute("alt") || ""} ${img.getAttribute("aria-label") || ""}`;
    const src = img.currentSrc || img.src || "";
    // Attachment previews are usually blob:/data: or named files, not UI icons.
    return (
      /blob:|data:image/i.test(src) ||
      /\.(png|jpe?g|gif|webp|bmp|zip)(\?|$)/i.test(src) ||
      /\.(png|jpe?g|gif|webp|zip)/i.test(alt)
    );
  }

  function countRemoveButtons(root) {
    return [...root.querySelectorAll("button")].filter((b) =>
      /remove|delete|dismiss/i.test(
        `${b.getAttribute("aria-label") || ""} ${b.textContent || ""}`
      )
    ).length;
  }

  /** Count ZIP / generic file chips (often no <img> preview). */
  function countFileChips(root) {
    if (!root) return 0;
    const nodes = [
      ...root.querySelectorAll(
        "[data-attachment], [data-testid*='attachment' i], [role='group'], [aria-label], [title]"
      ),
    ];
    const seen = new Set();
    let n = 0;
    for (const el of nodes) {
      const label =
        `${el.getAttribute?.("aria-label") || ""} ${el.getAttribute?.("title") || ""} ${el.textContent || ""}`
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
      if (!label) continue;
      // Match task.zip / foo.zip / application/zip chips.
      if (!/\.zip\b/.test(label) && !/application\/zip/.test(label)) {
        continue;
      }
      // Prefer the outermost chip-ish node so children don't double-count.
      let top = el;
      let p = el.parentElement;
      while (p && p !== root && p !== document.body) {
        const pl =
          `${p.getAttribute?.("aria-label") || ""} ${p.getAttribute?.("title") || ""} ${p.textContent || ""}`
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
        if (/\.zip\b/.test(pl) && pl.length <= label.length + 40) top = p;
        p = p.parentElement;
      }
      if (seen.has(top)) continue;
      seen.add(top);
      n += 1;
    }
    return n;
  }

  function attachmentCount() {
    const form = findComposerForm();
    const dedicated =
      document.querySelector("[data-composer-attachments]") ||
      form?.querySelector("[data-composer-attachments]") ||
      form?.querySelector("[data-visible-attachments]") ||
      document.querySelector("[data-visible-attachments]");

    if (dedicated) {
      // Each tile has an <img> AND a remove button: take the max per kind, never the sum.
      const counts = [
        [...dedicated.querySelectorAll("img")].filter(isLikelyAttachmentImage).length,
        dedicated.querySelectorAll("img").length,
        countRemoveButtons(dedicated),
        dedicated.querySelectorAll("[data-attachment]").length,
        dedicated.querySelectorAll("[data-testid*='attachment' i]").length,
        countFileChips(dedicated),
      ];
      const best = Math.max(0, ...counts);
      if (best) return best;
      // An empty attachments tray still carries data-visible-attachments.
      // Do not treat that shell as a leftover file.
      return 0;
    }

    // Fallback when ChatGPT drops data-composer-attachments: count staged media in form.
    if (!form) return 0;
    const stagedImgs = [...form.querySelectorAll("img")].filter(isLikelyAttachmentImage);
    const removeBtns = countRemoveButtons(form);
    const fileChips = countFileChips(form);
    const namedGroups = [...form.querySelectorAll('[role="group"]')].filter((g) => {
      const label = `${g.getAttribute("aria-label") || ""} ${g.textContent || ""}`;
      return (
        /\.(png|jpe?g|gif|webp|zip)\b/i.test(label) ||
        /image|photo|file|attachment|\.zip\b/i.test(label)
      );
    });
    return Math.max(stagedImgs.length, removeBtns, namedGroups.length, fileChips);
  }

  function attachmentMentionsFilename(filename) {
    if (!filename) return false;
    const name = String(filename).toLowerCase();
    const stem = name.replace(/\.[^.]+$/, "");
    const form = findComposerForm() || document.body;
    const hay = `${form.innerText || ""} ${form.getAttribute?.("aria-label") || ""}`.toLowerCase();
    if (hay.includes(name)) return true;
    if (stem.length >= 4 && hay.includes(stem)) return true;
    for (const img of form.querySelectorAll("img")) {
      const alt = `${img.getAttribute("alt") || ""} ${img.getAttribute("aria-label") || ""}`.toLowerCase();
      if (alt.includes(name) || (stem.length >= 4 && alt.includes(stem))) return true;
    }
    for (const el of form.querySelectorAll("[aria-label], [title]")) {
      const t = `${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""}`.toLowerCase();
      if (t.includes(name) || (stem.length >= 4 && t.includes(stem))) return true;
    }
    return false;
  }

  function isUploadInFlight() {
    const scope = findComposerForm() || document;
    // Do NOT match the persistent "upload" attach button testid — that caused
    // uploads to look in-flight forever and timed out even when chips appeared.
    const nodes = [
      ...scope.querySelectorAll(
        '[aria-busy="true"], [data-state="loading"], [data-state="uploading"], [data-state="pending"], [data-testid*="progress" i], [data-testid*="attachment-progress" i]'
      ),
    ];
    if (
      nodes.some((n) => {
        if (!(n instanceof HTMLElement)) return false;
        if (n.offsetParent === null && getComputedStyle(n).display === "none") return false;
        return true;
      })
    ) {
      return true;
    }
    const dedicated =
      scope.querySelector?.("[data-composer-attachments]") ||
      scope.querySelector?.("[data-visible-attachments]");
    const text = ((dedicated || scope).innerText || "").toLowerCase().slice(0, 2000);
    return /\buploading\b|\bprocessing\b/.test(text);
  }

  function reactProps(node) {
    if (!node) return null;
    const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
    return key ? node[key] : null;
  }

  function reactFiber(node) {
    if (!node) return null;
    const key = Object.keys(node).find((k) => k.startsWith("__reactFiber$"));
    return key ? node[key] : null;
  }

  function findReactChangeHandler(input) {
    for (let n = input, hops = 0; n && hops < 8; n = n.parentElement, hops++) {
      const props = reactProps(n);
      if (props && typeof props.onChange === "function") return props.onChange;
      if (props && typeof props.onInput === "function") return props.onInput;
    }
    let fiber = reactFiber(input);
    for (let hops = 0; fiber && hops < 12; fiber = fiber.return, hops++) {
      const props = fiber.memoizedProps || fiber.pendingProps;
      if (props && typeof props.onChange === "function") return props.onChange;
      if (props && typeof props.onInput === "function") return props.onInput;
    }
    return null;
  }

  function hasReactUploadHandler(input) {
    return Boolean(findReactChangeHandler(input));
  }

  async function waitForUploadHandler(input, timeoutMs = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (hasReactUploadHandler(input)) return true;
      await sleep(150);
    }
    return hasReactUploadHandler(input);
  }

  function assignFilesToInput(input, files) {
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(f);

    try {
      input.value = "";
    } catch {
      // ignore
    }

    let assigned = false;
    const proto = Object.getPrototypeOf(input);
    const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, "files") : null;
    if (descriptor?.set) {
      try {
        descriptor.set.call(input, dt.files);
        assigned = true;
      } catch {
        assigned = false;
      }
    }
    if (!assigned) {
      try {
        Object.defineProperty(input, "files", {
          configurable: true,
          get() {
            return dt.files;
          },
        });
        assigned = true;
      } catch {
        assigned = false;
      }
    }
    if (!assigned) {
      try {
        input.files = dt.files;
        assigned = true;
      } catch {
        assigned = false;
      }
    }
    if (!assigned) return { ok: false, reason: "unable to assign FileList to input" };

    // React value trackers sometimes ignore the first change unless cleared.
    try {
      const tracker = input._valueTracker;
      if (tracker && typeof tracker.setValue === "function") tracker.setValue("");
    } catch {
      // ignore
    }

    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));

    const handler = findReactChangeHandler(input);
    if (handler) {
      const fakeEvent = {
        target: input,
        currentTarget: input,
        bubbles: true,
        defaultPrevented: false,
        isTrusted: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
        nativeEvent: { target: input, isTrusted: false },
      };
      try {
        handler(fakeEvent);
      } catch {
        // ignore handler errors
      }
    }
    return { ok: true, fileCount: dt.files.length, hadHandler: Boolean(handler) };
  }

  function findSendButton({ allowDisabled = false } = {}) {
    const form = findComposerForm();
    const scope = form || document;

    const fixedSelectors = [
      '[data-testid="send-button"]',
      '[data-testid="composer-send-button"]',
      '[data-testid="composer-submit-button"]',
      '[data-testid="fruitjuice-send-button"]',
      "#composer-submit-button",
      "button.composer-submit-btn",
      'button[aria-label="Send prompt" i]',
      'button[aria-label="Send message" i]',
      'button[aria-label*="Send prompt" i]',
      'button[aria-label*="Send message" i]',
      'button[aria-label^="Send" i]',
      'button[aria-label*="Enviar" i]',
    ];

    const fixed = [];
    for (const sel of fixedSelectors) {
      try {
        const el = scope.querySelector(sel) || document.querySelector(sel);
        if (el) fixed.push(el);
      } catch {
        // ignore invalid selector variants
      }
    }

    const candidates = [
      ...fixed,
      ...scope.querySelectorAll("button, [role='button']"),
    ];

    // Prefer an enabled/visible send control; optionally return disabled one for wait loops.
    let disabledMatch = null;
    for (const b of candidates) {
      if (!(b instanceof HTMLElement)) continue;
      const testid = (b.getAttribute("data-testid") || "").toLowerCase();
      const label = `${b.getAttribute("aria-label") || ""} ${b.getAttribute("title") || ""} ${b.textContent || ""}`.trim();
      const isFixedSend =
        /send-button|composer-send|composer-submit|fruitjuice-send/.test(testid) ||
        b.id === "composer-submit-button" ||
        b.classList?.contains?.("composer-submit-btn");
      if (!isFixedSend && !isSendLabel(label)) {
        // Structural fallback: primary submit inside composer form (not dismiss/close).
        if (
          !(
            form &&
            form.contains(b) &&
            b.tagName === "BUTTON" &&
            b.type === "submit" &&
            !/dismiss|close|backdrop|cancel|stop/i.test(label)
          )
        ) {
          continue;
        }
      }
      if (/stop|dictat|microphone|voice|attach|files and more/i.test(`${label} ${testid}`)) {
        continue;
      }
      if (!isSendControlDisabled(b)) return b;
      if (allowDisabled && !disabledMatch) disabledMatch = b;
    }
    return allowDisabled ? disabledMatch : null;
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
    try {
      window.focus();
    } catch {
      // ignore
    }
    el.scrollIntoView({ block: "center", behavior: "instant" });
    el.focus();
    el.click();
    await sleep(100);
    return el;
  }

  async function waitForNewAttachment(before, filename, timeoutMs = 45000) {
    const start = Date.now();
    let namedSince = null;
    while (Date.now() - start < timeoutMs) {
      const after = attachmentCount();
      const named = attachmentMentionsFilename(filename);
      const uploading = isUploadInFlight();
      if ((after > before || named) && !uploading) {
        if (named || after > before) {
          if (namedSince == null) namedSince = Date.now();
          // Require a short stable window so we don't race a half-uploaded chip.
          if (Date.now() - namedSince >= 400) {
            return { ok: true, before, after: attachmentCount(), named };
          }
        }
      } else {
        namedSince = null;
      }
      await sleep(300);
    }
    return {
      ok: false,
      before,
      after: attachmentCount(),
      named: attachmentMentionsFilename(filename),
      uploading: isUploadInFlight(),
    };
  }

  async function attachImageViaFileInput(file) {
    const preferGeneral =
      /\.zip$/i.test(file?.name || "") ||
      /zip|octet-stream/i.test(file?.type || "");
    let candidates = listFileInputCandidates({ preferGeneral });
    if (!candidates.length) {
      // Last resort: open attach menu only when NO file input exists yet.
      const form = findComposerForm() || document;
      const openBtn = [...form.querySelectorAll("button")].find((b) =>
        /add files and more|attach files|upload files|add photos/i.test(
          `${b.getAttribute("aria-label") || ""} ${b.textContent || ""}`
        )
      );
      if (openBtn) {
        try {
          openBtn.click();
          await sleep(500);
        } catch {
          // ignore
        }
        candidates = listFileInputCandidates({ preferGeneral });
      }
    }
    if (!candidates.length) {
      return {
        ok: false,
        reason: "no file input",
        diagnostics: {
          form: Boolean(findComposerForm()),
          fileInputs: document.querySelectorAll('input[type="file"]').length,
        },
      };
    }

    const before = attachmentCount();
    const tried = [];

    // Try strongest inputs first; ephemeral #_r_* pickers are scored lower.
    for (const { el: input, score } of candidates.slice(0, 4)) {
      await waitForUploadHandler(input, 4000);
      const assigned = assignFilesToInput(input, [file]);
      const attempt = {
        ...describeFileInput(input),
        score,
        assigned: assigned.ok,
        hadHandler: assigned.hadHandler,
      };
      if (!assigned.ok) {
        tried.push({ ...attempt, reason: assigned.reason });
        continue;
      }
      // First candidate gets a longer upload window; later ones fail faster.
      const timeoutMs = tried.length === 0 ? 25000 : 10000;
      const waited = await waitForNewAttachment(before, file.name, timeoutMs);
      tried.push({ ...attempt, ...waited });
      if (waited.ok) {
        return { ok: true, method: "file-input", input: describeFileInput(input), ...waited };
      }
    }

    // Do NOT claim success without a visible attachment — that caused ChatGPT
    // to "run" later with missing images/prompt from the annotation page.
    const last = tried[tried.length - 1] || {};
    return {
      ok: false,
      reason: "file-input did not show a new attachment",
      inputId: last.id || null,
      inputTestId: last.testId || null,
      accept: last.accept || null,
      reactReady: Boolean(last.hadHandler),
      before,
      after: attachmentCount(),
      tried,
    };
  }

  function buildClipboardData(file) {
    const dt = new DataTransfer();
    dt.items.add(file);
    return dt;
  }

  async function pasteImageToComposer(file) {
    const composer = await focusComposer();
    const dt = buildClipboardData(file);

    const dispatchPaste = (target) => {
      if (!target) return;
      let evt;
      try {
        evt = new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
      } catch {
        evt = new Event("paste", { bubbles: true, cancelable: true });
        try {
          Object.defineProperty(evt, "clipboardData", { value: dt, writable: false });
        } catch {
          // ignore
        }
      }
      target.dispatchEvent(evt);
    };

    dispatchPaste(composer);
    dispatchPaste(findComposerForm());
    return { ok: true, method: "paste-event" };
  }

  async function dropImageOnComposer(file) {
    const composer = await focusComposer();
    const form = findComposerForm() || composer;
    const dt = buildClipboardData(file);
    const fire = (type, target) => {
      const evt = new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
      });
      target.dispatchEvent(evt);
    };
    fire("dragenter", form);
    fire("dragover", form);
    fire("drop", form);
    fire("drop", composer);
    return { ok: true, method: "drop-event" };
  }

  async function pasteImage(base64, mime, filename) {
    const blob = base64ToBlob(base64, mime || "image/png");
    const file = new File([blob], filename || "image.png", {
      type: mime || "image/png",
      lastModified: Date.now(),
    });

    const before = attachmentCount();
    const attempts = [];

    // 1) Preferred: hidden file input inside composer form
    const viaInput = await attachImageViaFileInput(file);
    attempts.push({ method: "file-input", ...viaInput });
    if (viaInput.ok) {
      await sleep(300);
      return viaInput;
    }

    // 2) Fallback: ClipboardEvent paste onto ProseMirror / form
    await pasteImageToComposer(file);
    {
      const waited = await waitForNewAttachment(before, file.name, 12000);
      attempts.push({ method: "paste-event", ...waited });
      if (waited.ok) {
        await sleep(300);
        return { ok: true, method: "paste-event", ...waited };
      }
    }

    // 3) Drag/drop onto composer (same ingest path as manual drop)
    await dropImageOnComposer(file);
    {
      const waited = await waitForNewAttachment(before, file.name, 12000);
      attempts.push({ method: "drop-event", ...waited });
      if (waited.ok) {
        await sleep(300);
        return { ok: true, method: "drop-event", ...waited };
      }
    }

    // 4) Last resort: navigator.clipboard write + Ctrl+V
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
          metaKey: true,
          bubbles: true,
        })
      );
      const waited = await waitForNewAttachment(before, file.name, 5000);
      attempts.push({ method: "clipboard-write", ...waited });
      if (waited.ok) return { ok: true, method: "clipboard-write", ...waited };
    } catch (err) {
      attempts.push({
        method: "clipboard-write",
        ok: false,
        reason: String(err?.message || err),
      });
    }

    return {
      ok: false,
      reason: "failed to attach image to ChatGPT composer",
      filename: file.name,
      before,
      after: attachmentCount(),
      viaInput,
      attempts,
    };
  }

  function placeCaretAtEnd(composer) {
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(composer);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function normalizeComposerText(value) {
    return String(value || "")
      .replace(/\u00a0/g, " ")
      .replace(/[\u200b\u200c\u200d\ufeff]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function textLanded(composer, text) {
    const current = composerText(composer);
    const trimmed = String(text || "").trim();
    const needle = trimmed.slice(0, 24);
    // Long rubrics must mostly arrive. A 20-char stub used to look like success.
    const needed = Math.min(trimmed.length, Math.max(20, Math.floor(trimmed.length * 0.6)));
    if (current.length >= needed && (!needle || current.includes(needle))) {
      return { length: current.length, ok: true };
    }
    // ChatGPT rewrites newlines and list spacing, so the raw prefix can differ
    // even when the full message is in the composer.
    const have = normalizeComposerText(current);
    const want = normalizeComposerText(trimmed);
    const head = want.slice(0, 32);
    const tail = want.slice(-32);
    const longEnough = have.length >= Math.floor(want.length * 0.6);
    const hasHead = !head || have.includes(head);
    const hasTail = !tail || have.includes(tail);
    const mostlyComplete = have.length >= Math.floor(want.length * 0.85);
    return {
      length: current.length,
      ok: longEnough && hasHead && (hasTail || mostlyComplete),
    };
  }

  function insertTextChunk(composer, chunk) {
    const before = composerText(composer).length;
    placeCaretAtEnd(composer);
    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, chunk);
    } catch {
      inserted = false;
    }
    if (inserted && composerText(composer).length > before) return;
    composer.dispatchEvent(
      new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: chunk,
      })
    );
  }

  function insertTextViaPaste(composer, text) {
    placeCaretAtEnd(composer);
    const data = new DataTransfer();
    data.setData("text/plain", text);
    const event = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
    });
    try {
      Object.defineProperty(event, "clipboardData", { value: data });
    } catch {
      // constructed ClipboardEvent may already expose a null clipboardData
    }
    composer.dispatchEvent(event);
  }

  async function insertText(text) {
    const composer = await focusComposer();
    const needed = Math.min(20, String(text || "").trim().length);

    if (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT") {
      const proto =
        composer.tagName === "TEXTAREA"
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      desc?.set?.call(composer, text);
      composer.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          data: text,
          inputType: "insertText",
        })
      );
      composer.dispatchEvent(new Event("change", { bubbles: true }));
      const current = composerText(composer);
      return { ok: current.length >= needed, length: current.length };
    }

    // One execCommand("insertText") drops long prompts (the Visual Excellence
    // rubric). Replace the composer text, then insert in small chunks.
    composer.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(composer);
    sel.removeAllRanges();
    sel.addRange(range);
    try {
      document.execCommand("delete", false);
    } catch {
      // ignore
    }

    const chunkSize = 700;
    for (let i = 0; i < text.length; i += chunkSize) {
      insertTextChunk(composer, text.slice(i, i + chunkSize));
    }

    await sleep(180);
    let landed = textLanded(composer, text);
    if (!landed.ok) {
      const alreadyMostlyThere =
        normalizeComposerText(composerText(composer)).length >=
        Math.floor(normalizeComposerText(text).length * 0.85);
      if (!alreadyMostlyThere) insertTextViaPaste(composer, text);
      await sleep(220);
      landed = textLanded(composer, text);
    }
    return { ok: landed.ok, length: landed.length };
  }

  function isVisibleControl(el) {
    if (!(el instanceof HTMLElement)) return false;
    if (el.offsetParent !== null) return true;
    const style = getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden";
  }

  function findAttachmentRemoveButtons() {
    const form = findComposerForm() || document;
    const dedicated =
      document.querySelector("[data-composer-attachments]") ||
      form.querySelector?.("[data-composer-attachments]") ||
      form.querySelector?.("[data-visible-attachments]") ||
      document.querySelector("[data-visible-attachments]");
    const scope = dedicated || form;
    const seen = new Set();
    const buttons = [];
    const push = (el) => {
      if (!el || seen.has(el) || !isVisibleControl(el)) return;
      const label = `${el.getAttribute("aria-label") || ""} ${el.getAttribute("data-testid") || ""} ${el.textContent || ""}`;
      if (/stop|dictat|microphone|voice|send|share|attach|files and more/i.test(label)) return;
      seen.add(el);
      buttons.push(el);
    };

    for (const b of scope.querySelectorAll("button, [role='button'], [data-testid*='remove' i]")) {
      const label = `${b.getAttribute("aria-label") || ""} ${b.getAttribute("data-testid") || ""} ${b.textContent || ""}`;
      if (/remove|delete|dismiss/i.test(label)) push(b);
    }

    // ZIP tiles often have an unlabeled X inside the chip whose text is "task.zip".
    const chipRoots = [];
    if (dedicated) chipRoots.push(dedicated);
    if (form && form !== document) chipRoots.push(form);
    for (const root of chipRoots) {
      for (const el of root.querySelectorAll("div, li, span")) {
        const text = (el.innerText || "").replace(/\s+/g, " ").trim();
        if (!/\.zip\b/i.test(text) || text.length > 120) continue;
        const controls = [...el.querySelectorAll("button, [role='button']")];
        if (controls.length) push(controls[controls.length - 1]);
      }
    }
    return buttons;
  }

  async function clearAttachments() {
    const start = Date.now();
    let clicks = 0;
    while (attachmentCount() > 0 && Date.now() - start < 12000) {
      const buttons = findAttachmentRemoveButtons();
      if (!buttons.length) break;
      const button = buttons[0];
      try {
        button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
        button.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        button.click();
        clicks += 1;
      } catch {
        break;
      }
      await sleep(280);
    }
    for (const input of document.querySelectorAll('input[type="file"]')) {
      try {
        input.value = "";
      } catch {
        // ignore
      }
    }
    return {
      ok: attachmentCount() === 0,
      remaining: attachmentCount(),
      clicks,
    };
  }

  async function clearComposer() {
    const attachments = await clearAttachments();
    const composer = await focusComposer();
    if (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT") {
      const proto =
        composer.tagName === "TEXTAREA"
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      desc?.set?.call(composer, "");
      composer.dispatchEvent(
        new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" })
      );
      composer.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: attachments.ok, attachments };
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
    // Second pass in case remove buttons re-rendered after text clear.
    const again = await clearAttachments();
    return {
      ok: again.ok,
      attachments: {
        clicks: (attachments.clicks || 0) + (again.clicks || 0),
        remaining: again.remaining,
      },
      ...composerSnapshot(),
    };
  }

  function conversationIdentity() {
    const href = location.href || "";
    const match = href.match(/\/c\/([a-zA-Z0-9-]+)/);
    return {
      href,
      conversationId: match ? match[1] : href,
      project: /\/g\//.test(href),
    };
  }

  function listAttachmentNames() {
    const form = findComposerForm();
    const dedicated =
      document.querySelector("[data-composer-attachments]") ||
      form?.querySelector("[data-composer-attachments]") ||
      form?.querySelector("[data-visible-attachments]") ||
      document.querySelector("[data-visible-attachments]");
    const root = dedicated || form;
    if (!root) return [];
    const tiles = [
      ...root.querySelectorAll("[data-attachment], [data-testid*='attachment' i]"),
    ];
    const nodes = tiles.length ? tiles : [...root.querySelectorAll("img")].filter(isLikelyAttachmentImage);
    return nodes.map((el) => {
      const img = el.matches?.("img") ? el : el.querySelector?.("img");
      return (
        el.getAttribute?.("aria-label") ||
        el.getAttribute?.("title") ||
        img?.getAttribute("alt") ||
        img?.getAttribute("aria-label") ||
        (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80) ||
        ""
      );
    });
  }

  async function waitForUploadsSettled(expectedCount, timeoutMs = 45000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const count = attachmentCount();
      if (!isUploadInFlight() && (expectedCount == null || count >= expectedCount)) {
        await sleep(400);
        if (!isUploadInFlight()) {
          return {
            ok: true,
            attachmentCount: attachmentCount(),
            attachmentNames: listAttachmentNames(),
            uploading: false,
          };
        }
      }
      await sleep(250);
    }
    return {
      ok: false,
      reason: "upload did not finish",
      attachmentCount: attachmentCount(),
      attachmentNames: listAttachmentNames(),
      uploading: isUploadInFlight(),
    };
  }

  function findNewChatControl() {
    const nodes = [...document.querySelectorAll("a, button")];
    return (
      nodes.find((el) => {
        const label = `${el.getAttribute("aria-label") || ""} ${el.getAttribute("data-testid") || ""} ${el.textContent || ""}`;
        return /new chat/i.test(label);
      }) ||
      document.querySelector('[data-testid="create-new-chat-button"]') ||
      document.querySelector('a[href="/"]')
    );
  }

  async function startFreshConversation() {
    const before = conversationIdentity();
    const control = findNewChatControl();
    if (!control) {
      return { ok: true, started: false, reason: "new chat control not found", ...before };
    }
    try {
      control.click();
    } catch (err) {
      return { ok: false, started: false, reason: String(err?.message || err), ...before };
    }
    const start = Date.now();
    while (Date.now() - start < 8000) {
      await sleep(300);
      const now = conversationIdentity();
      const empty = attachmentCount() === 0;
      if (empty && (now.conversationId !== before.conversationId || !/\/c\//.test(now.href))) {
        return { ok: true, started: true, ...now };
      }
    }
    return { ok: true, started: false, reason: "new chat did not settle", ...conversationIdentity() };
  }

  function composerSnapshot(opts = {}) {
    const composer = findComposer();
    const text = composerText(composer);
    const filename = opts?.filename || "";
    const mentionsFilename = filename
      ? attachmentMentionsFilename(filename)
      : attachmentMentionsFilename("task.zip");
    return {
      hasComposer: Boolean(composer),
      text,
      textLength: text.length,
      attachmentCount: attachmentCount(),
      mentionsFilename,
      named: mentionsFilename,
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

  async function sendViaEnter() {
    const composer = findComposer() || (await focusComposer().catch(() => null));
    if (!composer) return { ok: false, reason: "no composer for Enter send" };
    composer.focus();
    const opts = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
    composer.dispatchEvent(new KeyboardEvent("keydown", opts));
    composer.dispatchEvent(new KeyboardEvent("keypress", opts));
    composer.dispatchEvent(new KeyboardEvent("keyup", opts));
    // Some shells listen on the form.
    const form = findComposerForm();
    form?.dispatchEvent(new KeyboardEvent("keydown", opts));
    return { ok: true, method: "enter" };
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

    // Links pastes are long URL blocks; Files mode needs at least one attachment.
    const pasteLooksComplete =
      snap.textLength >= 40 ||
      /https?:\/\//i.test(snap.text || "") ||
      snap.attachmentCount >= 1;

    await sleep(500);
    let btn = findSendButton({ allowDisabled: true });
    const start = Date.now();
    while (Date.now() - start < 25000) {
      btn = findSendButton({ allowDisabled: true });
      if (btn && !isSendControlDisabled(btn)) break;
      await sleep(400);
    }
    btn = findSendButton();
    if (btn && !isSendControlDisabled(btn)) {
      const before = newestAssistant();
      window.__mindriftReplyBaseline = {
        node: before.node,
        text: before.text,
        at: Date.now(),
      };
      btn.click();
      return {
        ok: true,
        method: "button",
        label: btn.getAttribute("aria-label") || btn.getAttribute("data-testid") || "",
      };
    }

    // Enter fallback only when paste clearly landed (avoids sending empty drafts).
    if (pasteLooksComplete) {
      const before = newestAssistant();
      window.__mindriftReplyBaseline = {
        node: before.node,
        text: before.text,
        at: Date.now(),
      };
      const entered = await sendViaEnter();
      if (entered.ok) {
        return {
          ok: true,
          method: "enter",
          note: "send button missing/disabled; used Enter fallback",
          ...composerSnapshot(),
        };
      }
    }

    return {
      ok: false,
      reason: pasteLooksComplete
        ? "send button not found/enabled and Enter fallback failed"
        : "send button not found — not sending Enter fallback on empty/partial paste",
      sendDisabled: btn ? isSendControlDisabled(btn) : null,
      sendLabel: btn?.getAttribute?.("aria-label") || null,
      ...composerSnapshot(),
    };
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

  function isVisibleEl(el) {
    if (!(el instanceof HTMLElement)) return false;
    if (el.offsetParent !== null) return true;
    const style = getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
  }

  /**
   * Busy = ChatGPT is generating right now. Prefer live UI controls over page
   * text: prior turns often contain "Thinking"/"Reasoning" forever.
   */
  function isChatgptBusy() {
    const scope = findComposerForm() || document;
    const stopBtn =
      scope.querySelector('[data-testid="stop-button"]') ||
      document.querySelector('[data-testid="stop-button"]') ||
      document.querySelector(
        'button[aria-label*="Stop generating" i], button[aria-label*="Stop streaming" i], button[aria-label*="Stop response" i]'
      );
    if (stopBtn && isVisibleEl(stopBtn)) return { busy: true, reason: "streaming" };

    // Current builds may drop the testid. A visible "Stop…" control near the
    // composer (dictation excluded) means generate/think is active.
    const form = findComposerForm();
    const stopRoots = [form, document.querySelector("main"), document].filter(Boolean);
    for (const root of stopRoots) {
      const composerStop = [...root.querySelectorAll("button")].find((b) => {
        const label = `${b.getAttribute("aria-label") || ""} ${b.getAttribute("data-testid") || ""} ${b.textContent || ""}`;
        return (
          /\bstop\b/i.test(label) &&
          !/dictat|record|voice|microphone|share|scroll/i.test(label) &&
          isVisibleEl(b)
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
          '[aria-busy="true"], .result-streaming, .streaming-animation, button[aria-label^="Thinking" i], [aria-label^="Thinking" i][role="status"], [data-testid*="thinking" i], [data-testid*="streaming" i]'
        );
      if (live) return { busy: true, reason: "thinking" };

      // Tool / file analysis progress chips often sit inside the newest turn.
      const toolBusy = [...turn.querySelectorAll("[aria-label], [data-testid], [role='status']")].some(
        (el) => {
          if (!isVisibleEl(el)) return false;
          const label = `${el.getAttribute("aria-label") || ""} ${el.getAttribute("data-testid") || ""} ${el.textContent || ""}`;
          return /\b(thinking|reasoning|analy[sz]ing|working|searching|reading|running|using|looking)\b/i.test(
            label
          );
        }
      );
      if (toolBusy) return { busy: true, reason: "thinking" };
    }

    return { busy: false, reason: null };
  }

  /** Normalize curly quotes/apostrophes so "I’ll" matches /I'll/. */
  function normalizeReplyText(text) {
    return String(text || "")
      .replace(/[\u2018\u2019\u2032\u00b4]/g, "'")
      .replace(/[\u201c\u201d\u2033]/g, '"')
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * Status/ack bubbles before the real Winner/Confidence answer (common with
   * ZIP/tool turns). Never treat these as a finished reply.
   */
  function isInterimAck(text) {
    const t = normalizeReplyText(text);
    if (!t) return true;
    if (/Winner\s*:/i.test(t) && /Confidence\s*:/i.test(t)) return false;
    // Platform-feedback echoes are finished junk, not "still thinking".
    if (isFeedbackEcho(t)) return false;

    const withoutLocale = t
      .replace(/^(O\s+)?ChatGPT\s*(disse|said)\s*:?\s*/i, "")
      .trim();
    const body = withoutLocale || t;

    // "I'll check the gallery… then compare…" — planning before the real answer.
    // Do not require zip/file/image; real replies often omit those words.
    if (
      t.length < 500 &&
      (/^(i'll|i will|let me|i am going to|i'm going to|vou|deixa)\b/i.test(body) ||
        /^(ok|okay|sure)[,.]?\s+(i'll|i will|let me)\b/i.test(body)) &&
      /\b(compare|check|analy[sz]e|look|inspect|open|read|extract|review|evaluate|assess)\b/i.test(
        body
      )
    ) {
      return true;
    }
    if (
      t.length < 400 &&
      /\b(i'll|i will|let me)\b.{0,120}\b(compare|check|analy[sz]e|look|inspect|review|evaluate)\b/i.test(
        body
      )
    ) {
      return true;
    }
    // Locale-prefixed short status with no answer lines yet.
    if (/^(O\s+)?ChatGPT\s*(disse|said)\s*:?\s*/i.test(t) && t.length < 280) {
      if (
        !body ||
        /^(i'll|i will|let me|i am going to|i'm going to|vou|deixa|ok[,.]?\s|sure[,.]?\s)/i.test(
          body
        ) ||
        /\b(compare|check|analy[sz]e|look|inspect|open|read|extract).{0,40}\b(zip|file|image|attachment|candidate)/i.test(
          body
        )
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * ChatGPT sometimes restates pasted training-site feedback instead of
   * answering the latest image pair. That is a finished, unusable reply.
   */
  function isFeedbackEcho(text) {
    const t = String(text || "");
    if (/Winner\s*:/i.test(t) && /Confidence\s*:/i.test(t)) return false;
    return (
      /Feedback recorded/i.test(t) ||
      /Platform verdict/i.test(t) ||
      /Platform-confirmed winner/i.test(t) ||
      /\[Training feedback from annotation site\]/i.test(t) ||
      (/Training feedback/i.test(t) && /Incorrect|Correct/i.test(t))
    );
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
  // Incomplete (no Winner/Confidence) must NOT be accepted as success — keep
  // waiting. Only after this long with no busy + no answer do we fail soft.
  const UNEXPECTED_STABLE_MS = 90 * 1000;
  // Training-feedback echoes are finished junk — fail fast so SW can nudge.
  const FEEDBACK_ECHO_STABLE_MS = 12 * 1000;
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
    // Match shared/parse.js: ChatGPT often bolds labels (**Winner:** Image 1).
    const cleaned = String(text)
      .replace(/\*{1,3}/g, "")
      .replace(/_{1,3}/g, " ")
      .replace(/[：﹕]/g, ":")
      .replace(/[\u00a0\u202f\u2007\u2009]/g, " ");
    const winner =
      cleaned.match(/Winner\s*:\s*(Tie|Neither)\b/i) ||
      cleaned.match(/Winner\s*:\s*Image\s*([AB12])\b/i) ||
      cleaned.match(/Winner\s*:\s*([AB])\b/i);
    if (!winner) return null;
    const after = cleaned.slice(winner.index);
    // Require a terminator after the level so a half-streamed word can't match.
    const conf = after.match(
      /Confidence\s*:\s*(Extra\s+High|Extra\s+Low|High|Medium|Low)\b(?=\s*(?:\(|\n|$|[.;,—-]))/i
    );
    if (conf) {
      // "Extra" may still be streaming toward "Extra High"/"Extra Low".
      if (/Confidence\s*:\s*Extra\s*$/i.test(after)) return null;
      return `${winner[1].toUpperCase()}|${conf[1].replace(/\s+/g, " ").toLowerCase()}`;
    }
    // Numeric scores such as "Confidence: 0.93" or "Confidence: 93%".
    if (/Confidence(?:\s*score)?\s*:\s*\d*[.,]?\s*$/i.test(after)) return null;
    const numeric = after.match(
      /Confidence(?:\s*score)?\s*:\s*(\d+[.,]\d+|\.\d+|\d+\s*%|\d{1,3}(?:\s*\/\s*100)?)\b(?=\s*(?:\(|\n|$|[.;,—-]))/i
    );
    if (!numeric) return null;
    return `${winner[1].toUpperCase()}|${numeric[1].replace(/\s+/g, "").toLowerCase()}`;
  }

  async function waitForNewReply(
    previousCount,
    timeoutMs = 10 * 60 * 1000,
    hardTimeoutMs = 15 * 60 * 1000,
    expect = DEFAULT_EXPECT,
    waitForComplete = false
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
      if (fresh && !waitForComplete) {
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

      if (fresh && text.length > 0) {
        // Status bubbles ("I'll compare the ZIP…") are not finished answers.
        if (isInterimAck(text) || !looksComplete(text)) {
          if (isInterimAck(text)) sawThinking = true;
          const echo = isFeedbackEcho(text);
          const stableLimit = echo ? FEEDBACK_ECHO_STABLE_MS : UNEXPECTED_STABLE_MS;
          // Keep waiting for Winner/Confidence; do not accept incomplete text.
          if (text === stableText) {
            if (now - stableSince >= stableLimit) {
              const again = isChatgptBusy();
              if (again.busy || isInterimAck(text)) {
                idleDeadline = Math.min(hardDeadline, Date.now() + timeoutMs);
                stableSince = now; // extend while ack sits during tool use
                await sleep(700);
                continue;
              }
              return {
                ok: false,
                reason: echo
                  ? `ChatGPT echoed training feedback (${text.length} chars, no Winner/Confidence)`
                  : `ChatGPT reply incomplete (${text.length} chars, no Winner/Confidence)`,
                text,
                messageCount: count,
                waitedMs: Date.now() - start,
                sawStreaming,
                sawThinking,
                lastBusyReason,
                complete: false,
                interim: false,
                finishedUnusable: true,
                feedbackEcho: echo,
              };
            }
          } else {
            stableText = text;
            stableSince = now;
            // Growing incomplete text means the model is still working.
            idleDeadline = Math.min(hardDeadline, now + timeoutMs);
          }
          await sleep(500);
          continue;
        }

        // Complete answer present (Winner + Confidence). Settle briefly.
        if (text === stableText) {
          if (now - stableSince >= 2500) {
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
              complete: true,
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
            attachmentNames: listAttachmentNames(),
            conversationId: conversationIdentity().conversationId,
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
          const cleared = await clearComposer();
          const snap = composerSnapshot();
          if ((snap.attachmentCount || 0) > 0) {
            return {
              ok: false,
              reason: `could not clear ${snap.attachmentCount} leftover attachment(s) from ChatGPT composer`,
              ...cleared,
              ...snap,
            };
          }
          return { ok: true, ...cleared, ...snap };
        }
        case "CHATGPT_WAIT_ATTACHMENT": {
          const before = payload?.before ?? attachmentCount();
          const filename = payload?.filename || "";
          const timeoutMs = payload?.timeoutMs ?? 30000;
          const waited = await waitForNewAttachment(before, filename, timeoutMs);
          return {
            ...waited,
            ok: Boolean(waited.ok),
            attachmentCount: attachmentCount(),
            ...composerSnapshot(),
          };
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
            return {
              ok: false,
              reason: `prompt text not visible in composer after insert (${textResult.length || 0}/${prompt.length} chars)`,
              textLength: textResult.length || 0,
            };
          }
          const snap = composerSnapshot();
          if (!textLanded(findComposer(), prompt).ok) {
            return {
              ok: false,
              reason: `prompt text not visible in composer after insert (${snap.textLength}/${prompt.length} chars)`,
              ...snap,
            };
          }
          return { ok: true, ...snap };
        }
        case "CHATGPT_COMPOSER_SNAPSHOT":
          return {
            ok: true,
            ...composerSnapshot({ filename: payload?.filename || "task.zip" }),
            attachmentNames: listAttachmentNames(),
            conversationId: conversationIdentity().conversationId,
            hasComposer: Boolean(findComposer()),
          };
        case "CHATGPT_CONVERSATION":
          return { ok: true, ...conversationIdentity() };
        case "CHATGPT_NEW_CHAT":
          return startFreshConversation();
        case "CHATGPT_WAIT_UPLOADS":
          return waitForUploadsSettled(payload?.expectedCount, payload?.timeoutMs);
        case "CHATGPT_ATTACHMENT_LIST":
          return {
            ok: true,
            attachmentCount: attachmentCount(),
            attachmentNames: listAttachmentNames(),
            uploading: isUploadInFlight(),
          };
        case "CHATGPT_SEND":
          return sendMessage();
        case "CHATGPT_WAIT_REPLY":
          return waitForNewReply(
            payload?.previousCount ?? getAssistantMessages().length,
            payload?.timeoutMs,
            payload?.hardTimeoutMs,
            payload?.expect,
            Boolean(payload?.waitForComplete)
          );
        case "CHATGPT_PREPARE_AND_SEND":
          return prepareAndSend(payload || {});
        case "CHATGPT_GET_LAST_REPLY": {
          const msgs = getAssistantMessages();
          return { ok: true, text: msgs[msgs.length - 1] || "", messageCount: msgs.length };
        }
        case "CHATGPT_PROBE_REPLY": {
          const busy = isChatgptBusy();
          const latest = latestAssistantText();
          const key = earlyAnswerKey(latest.text);
          return {
            ok: true,
            text: latest.text || "",
            messageCount: latest.count,
            busy: Boolean(busy.busy),
            busyReason: busy.reason || null,
            complete: Boolean(key),
            earlyKey: key,
            interim: isInterimAck(latest.text),
            feedbackEcho: isFeedbackEcho(latest.text),
          };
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
