(() => {
  // Re-bind on each extension build so executeScript after "Reload extension"
  // replaces the old message handler (previously a boolean guard left stale logic).
  const BUILD = "0.2.18";
  if (window.__mindriftAnnotationBuild === BUILD) return;
  window.__mindriftAnnotationBuild = BUILD;
  window.__mindriftAnnotationInjected = true;

  const SELECTORS = {
    prompt: "#prompt-display",
    hintsList: "#hints-list",
    img1: "#img-1",
    img2: "#img-2",
    panel1: "#panel-1",
    panel2: "#panel-2",
    submit: "#submitBtn",
    form: "#labelForm",
    timer: "#expirationTimer",
    cooldown: "#submitCooldownShield",
    expirationModal: "#expirationModal",
    expirationOk: "#expirationModalOkBtn",
  };

  function isAnnotationPage() {
    // Full task UI
    if (
      document.querySelector(SELECTORS.prompt) &&
      document.querySelector(SELECTORS.img1) &&
      document.querySelector(SELECTORS.img2) &&
      document.querySelector(SELECTORS.submit)
    ) {
      return true;
    }
    // Expired / partial UI still counts — form + submit or HIT counter
    if (document.querySelector(SELECTORS.form) && document.querySelector(SELECTORS.submit)) {
      return true;
    }
    if (document.querySelector(SELECTORS.expirationOk) && document.querySelector(SELECTORS.expirationModal)) {
      return true;
    }
    const bodyText = document.body?.innerText || "";
    if (/Tasks Completed in this HIT/i.test(bodyText)) return true;
    if (/Generated image 1/i.test(bodyText) && /Generated image 2/i.test(bodyText)) return true;
    return false;
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function textOf(el) {
    return (el?.innerText || el?.textContent || "").trim();
  }

  function collectReferenceImages() {
    const root = document.querySelector(SELECTORS.hintsList);
    if (!root) return [];
    return [...root.querySelectorAll("img")].filter((img) => {
      const src = img.currentSrc || img.src || "";
      return src && !src.startsWith("data:image/svg");
    });
  }

  function collectReferenceImageUrls() {
    return collectReferenceImages().map((img) => img.currentSrc || img.src);
  }

  function dataUrlToParts(dataUrl) {
    const m = /^data:([^;,]+)?(;base64)?,(.*)$/i.exec(dataUrl);
    if (!m) return null;
    return {
      mime: m[1] || "image/png",
      base64: m[2] ? m[3] : btoa(unescape(encodeURIComponent(m[3]))),
    };
  }

  async function blobToParts(blob) {
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return {
      base64: btoa(binary),
      mime: (blob.type || "image/png").split(";")[0] || "image/png",
    };
  }

  async function fetchSrcAsParts(src) {
    // Relies on extension DNR unlocking CORS for the image proxy.
    // cache:'no-store' forces a real network response (same signed URL, no query mutation).
    const res = await fetch(src, {
      method: "GET",
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`page fetch HTTP ${res.status}`);
    const blob = await res.blob();
    if (!blob.size) throw new Error("page fetch empty body");
    return blobToParts(blob);
  }

  async function crossOriginCanvasParts(src) {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.src = src;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext("2d").drawImage(img, 0, 0);
    const dataUrl = canvas.toDataURL("image/png");
    const parts = dataUrlToParts(dataUrl);
    if (!parts) throw new Error("cross-origin canvas encode failed");
    return parts;
  }

  async function captureImgElement(img) {
    const src = img?.currentSrc || img?.src || "";
    if (!src) return { ok: false, reason: "empty src" };

    if (src.startsWith("data:")) {
      const parts = dataUrlToParts(src);
      if (!parts) return { ok: false, reason: "bad data url" };
      return { ok: true, ...parts, src: src.slice(0, 64), method: "data-url" };
    }

    // 1) Page fetch after CORS unlock (best for pulsar proxy)
    if (/^https?:/i.test(src)) {
      try {
        const parts = await fetchSrcAsParts(src);
        return { ok: true, ...parts, src, method: "page-fetch" };
      } catch (err) {
        // continue
        var pageFetchErr = String(err?.message || err);
      }

      try {
        const parts = await crossOriginCanvasParts(src);
        return { ok: true, ...parts, src, method: "cors-image" };
      } catch (err) {
        var corsErr = String(err?.message || err);
      }
    }

    // 2) Same-document bitmap/canvas (works for blob: / same-origin)
    try {
      const bitmap = await createImageBitmap(img);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      bitmap.close?.();
      const parts = dataUrlToParts(canvas.toDataURL("image/png"));
      if (!parts) throw new Error("bitmap encode failed");
      return { ok: true, ...parts, src, method: "bitmap" };
    } catch (err) {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;
        if (canvas.width < 2 || canvas.height < 2) {
          throw new Error("image has no dimensions");
        }
        canvas.getContext("2d").drawImage(img, 0, 0);
        const parts = dataUrlToParts(canvas.toDataURL("image/png"));
        if (!parts) throw new Error("canvas encode failed");
        return { ok: true, ...parts, src, method: "canvas" };
      } catch (err2) {
        return {
          ok: false,
          reason: [
            pageFetchErr && `page-fetch: ${pageFetchErr}`,
            corsErr && `cors-image: ${corsErr}`,
            `canvas: ${err2?.message || err?.message || err2}`,
          ]
            .filter(Boolean)
            .join(" | "),
          src,
          needsRemoteFetch: /^https?:/i.test(src),
        };
      }
    }
  }

  async function exportTaskImages() {
    const refs = collectReferenceImages();
    const imgA = document.querySelector(SELECTORS.img1);
    const imgB = document.querySelector(SELECTORS.img2);
    const list = [
      ...refs.map((img, i) => ({ img, filename: `reference-${i + 1}.png` })),
      { img: imgA, filename: "image-A.png" },
      { img: imgB, filename: "image-B.png" },
    ];

    const images = [];
    const pendingRemote = [];
    for (let i = 0; i < list.length; i++) {
      const { img, filename } = list[i];
      if (!img) {
        return { ok: false, reason: `missing image element for ${filename}` };
      }
      const captured = await captureImgElement(img);
      if (captured.ok) {
        images.push({
          base64: captured.base64,
          mime: captured.mime || "image/png",
          filename,
          method: captured.method,
          src: captured.src,
        });
      } else if (captured.needsRemoteFetch) {
        pendingRemote.push({
          index: images.length,
          filename,
          src: captured.src,
          reason: captured.reason,
        });
        images.push(null); // placeholder
      } else {
        return {
          ok: false,
          reason: `capture failed for ${filename}: ${captured.reason}`,
          src: captured.src,
        };
      }
    }

    return {
      ok: true,
      images,
      pendingRemote,
      pageUrl: location.href,
    };
  }

  function taskFingerprint() {
    const p = textOf(document.querySelector(SELECTORS.prompt)).slice(0, 200);
    const a = document.querySelector(SELECTORS.img1)?.src || "";
    const b = document.querySelector(SELECTORS.img2)?.src || "";
    return `${p}||${a.slice(-80)}||${b.slice(-80)}`;
  }

  function imgReady(img) {
    if (!img) return false;
    if (!img.complete) return false;
    if (img.naturalWidth < 2 || img.naturalHeight < 2) return false;
    // Heuristic: tiny placeholder / broken
    return true;
  }

  function contentReady() {
    const prompt = textOf(document.querySelector(SELECTORS.prompt));
    const a = document.querySelector(SELECTORS.img1);
    const b = document.querySelector(SELECTORS.img2);
    const refs = [
      ...(document.querySelector(SELECTORS.hintsList)?.querySelectorAll("img") || []),
    ];
    const refOk = refs.every((img) => imgReady(img));
    const imagesOk = imgReady(a) && imgReady(b) && refOk;
    return {
      ready: Boolean(prompt) && imagesOk,
      promptReady: Boolean(prompt),
      imagesOk,
      img1: imgReady(a),
      img2: imgReady(b),
      refCount: refs.length,
      refsOk: refOk,
      timerText: textOf(document.querySelector(SELECTORS.timer)),
    };
  }

  /**
   * Poll every pollMs (default 10s) until prompt + all images are fully loaded.
   * No fixed warmup delay.
   */
  async function waitForImagesLoaded({
    minMs = 0,
    maxMs = 10 * 60 * 1000,
    pollMs = 10000,
  } = {}) {
    const start = Date.now();
    const interval = Math.max(1000, Number(pollMs) || 10000);

    if (minMs > 0) {
      while (Date.now() - start < minMs) {
        await sleep(500);
      }
    }

    // Check immediately, then every pollMs
    while (Date.now() - start < maxMs) {
      const status = contentReady();
      if (status.ready) {
        return {
          ok: true,
          waitedMs: Date.now() - start,
          refCount: status.refCount,
          ...status,
        };
      }
      await sleep(interval);
    }

    const finalStatus = contentReady();
    return {
      ok: false,
      waitedMs: Date.now() - start,
      reason: "image/prompt load timeout",
      ...finalStatus,
    };
  }

  function extractTask() {
    if (!isAnnotationPage()) {
      return { ok: false, reason: "not an annotation page" };
    }

    const prompt = textOf(document.querySelector(SELECTORS.prompt));
    if (!prompt) return { ok: false, reason: "prompt empty" };

    const imageA = document.querySelector(SELECTORS.img1)?.src;
    const imageB = document.querySelector(SELECTORS.img2)?.src;
    if (!imageA || !imageB) return { ok: false, reason: "missing generated images" };

    const references = collectReferenceImageUrls();
    return {
      ok: true,
      prompt,
      references,
      imageA,
      imageB,
      fingerprint: taskFingerprint(),
      timerText: textOf(document.querySelector(SELECTORS.timer)),
      url: location.href,
    };
  }

  function clickPanel(which) {
    const panel = document.querySelector(
      which === "A" ? SELECTORS.panel1 : SELECTORS.panel2
    );
    if (!panel) return { ok: false, reason: `panel ${which} not found` };

    const radio = panel.querySelector('input[type="radio"][name="selected_image"]');
    panel.click();
    if (radio) {
      radio.checked = true;
      radio.dispatchEvent(new Event("input", { bubbles: true }));
      radio.dispatchEvent(new Event("change", { bubbles: true }));
    }
    panel.classList.add("selected");
    const other = document.querySelector(
      which === "A" ? SELECTORS.panel2 : SELECTORS.panel1
    );
    other?.classList.remove("selected");

    return {
      ok: true,
      choice: which,
      radioValue: radio?.value || null,
      selected: Boolean(radio?.checked || panel.classList.contains("selected")),
    };
  }

  function isSubmitBlocked() {
    const shield = document.querySelector(SELECTORS.cooldown);
    if (!shield) return false;
    const style = getComputedStyle(shield);
    return style.display !== "none" && style.visibility !== "hidden";
  }

  async function submitSelection() {
    const btn = document.querySelector(SELECTORS.submit);
    if (!btn) return { ok: false, reason: "submit button missing" };

    const waitStart = Date.now();
    while (isSubmitBlocked() && Date.now() - waitStart < 35000) {
      await sleep(400);
    }

    btn.click();
    return { ok: true };
  }

  function isExpirationModalVisible() {
    const modal = document.querySelector(SELECTORS.expirationModal);
    if (!modal) return false;

    // Strict: Bootstrap `.show` + actually visible dialog. Markup stays in the DOM
    // when hidden; sticky `.show` without a real dialog must NOT count as expired.
    if (!modal.classList.contains("show")) return false;
    if (modal.getAttribute("aria-hidden") === "true") return false;

    const style = getComputedStyle(modal);
    if (style.display === "none" || style.visibility === "hidden") return false;
    if (Number(style.opacity || "1") < 0.5) return false;

    const dialog = modal.querySelector(".modal-dialog") || modal;
    const rect = dialog.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return false;
    if (rect.bottom < 0 || rect.top > window.innerHeight) return false;
    return true;
  }

  function readTimerText() {
    const el = document.querySelector(SELECTORS.timer);
    const primary = textOf(el);
    if (/expires in/i.test(primary)) return primary;

    // Prefer any visible live countdown on the page (header can update while
    // #expirationTimer briefly still says "Time is up!").
    try {
      const bodyText = document.body?.innerText || "";
      const match = bodyText.match(/The task expires in [^\n]+/i);
      if (match) return match[0].trim();
    } catch {
      // ignore
    }
    return primary;
  }

  function dismissExpirationModal() {
    const okBtn =
      document.querySelector(SELECTORS.expirationOk) ||
      document.querySelector("#expirationModalOkBtn");
    if (!okBtn) return { ok: false, reason: "expiration OK button missing" };

    try {
      okBtn.focus();
      okBtn.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, view: window })
      );
      okBtn.click();
    } catch {
      okBtn.click();
    }
    // Never force-reload — only click; the website handles navigation itself.
    return { ok: true, clicked: true };
  }

  function getTimerInfo() {
    const text = readTimerText();
    // "The task expires in 6 minutes and 43 seconds." OR "Time is up!"
    const min = text.match(/(\d+)\s*minute/i);
    const sec = text.match(/(\d+)\s*second/i);
    const minutes = min ? Number(min[1]) : 0;
    const seconds = sec ? Number(sec[1]) : 0;
    const modalVisible = isExpirationModalVisible();
    const liveCountdown = /expires in/i.test(text);
    const timeIsUp = /time is up/i.test(text) && !liveCountdown;
    // Live countdown always wins. "Time is up!" without a visible modal is stale.
    const expired = liveCountdown
      ? false
      : modalVisible ||
        (timeIsUp && modalVisible) ||
        (/task expired/i.test(text) && modalVisible) ||
        (remainingIsZero(minutes, seconds, text) && modalVisible);
    return {
      text,
      remainingMs: timeIsUp ? 0 : (minutes * 60 + seconds) * 1000,
      expired,
      modalVisible: liveCountdown ? false : modalVisible,
      timeIsUp: liveCountdown ? false : timeIsUp && modalVisible,
      liveCountdown,
    };
  }

  function remainingIsZero(minutes, seconds, text) {
    if (!text) return false;
    return minutes === 0 && seconds === 0 && /expire/i.test(text);
  }

  async function waitUntilTaskChanges(previousFingerprint, timeoutMs = 16 * 60 * 1000) {
    const start = Date.now();
    let dismissedExpire = false;
    while (Date.now() - start < timeoutMs) {
      // After OK, page often reloads — treat navigation / new fingerprint as success
      if (!isAnnotationPage()) {
        // Brief grace: reload may be in progress after OK click
        if (dismissedExpire) {
          await sleep(1500);
          if (isAnnotationPage()) {
            const fp = taskFingerprint();
            if (fp && fp !== previousFingerprint) {
              return { ok: true, fingerprint: fp, waitedMs: Date.now() - start, via: "reload" };
            }
          }
        }
        return { ok: false, reason: "left annotation page", url: location.href };
      }
      const fp = taskFingerprint();
      if (fp && fp !== previousFingerprint) {
        return { ok: true, fingerprint: fp, waitedMs: Date.now() - start };
      }
      if (isExpirationModalVisible()) {
        const dismissed = dismissExpirationModal();
        if (dismissed.ok) dismissedExpire = true;
      }
      await sleep(2000);
    }
    return { ok: false, reason: "timeout waiting for next task" };
  }

  function detectHitComplete() {
    // After 20 tasks sites often redirect to MTurk / thank-you / external submit
    const still = isAnnotationPage();
    if (!still) {
      return {
        ok: true,
        hitLikelyComplete: true,
        url: location.href,
        title: document.title,
      };
    }
    return { ok: true, hitLikelyComplete: false, url: location.href };
  }

  function detectTaskProgress() {
    const headerStrong = textOf(
      document.querySelector(".card-body > .d-flex strong, .card-body strong")
    );
    const bodyHead = textOf(document.body).slice(0, 4000);
    const snippets = [headerStrong, bodyHead].filter(Boolean);

    // Preferred live label: "Tasks Completed in this HIT: 1/20"
    for (const t of snippets) {
      const m = t.match(/Tasks\s+Completed\s+in\s+this\s+HIT:\s*(\d+)\s*\/\s*(\d+)/i);
      if (m) {
        const completed = Number(m[1]);
        const total = Number(m[2]);
        return {
          current: Math.min(total, completed + 1),
          total,
          completed,
          source: "hit-completed",
          headerText: headerStrong || m[0],
        };
      }
    }

    for (const t of snippets) {
      const m = t.match(/Task\s*#?\s*(\d+)\s*(?:of|\/)\s*(\d+)/i);
      if (m) {
        const current = Number(m[1]);
        const total = Number(m[2]);
        return {
          current,
          total,
          completed: Math.max(0, current - 1),
          source: "task-of",
          headerText: headerStrong || m[0],
        };
      }
    }

    return {
      current: null,
      total: 20,
      completed: null,
      source: "unknown",
      headerText: headerStrong || "",
    };
  }

  function getPageStatus() {
    const annotation = isAnnotationPage();
    const timer = getTimerInfo();
    const progress = detectTaskProgress();
    const img1 = document.querySelector(SELECTORS.img1);
    const img2 = document.querySelector(SELECTORS.img2);
    return {
      ok: true,
      isAnnotationPage: annotation,
      url: location.href,
      title: document.title,
      expired: Boolean(timer.expired),
      modalVisible: Boolean(timer.modalVisible),
      timerText: timer.text || "",
      remainingMs: timer.remainingMs || 0,
      progress,
      fingerprint: annotation ? taskFingerprint() : null,
      imagesPresent: Boolean(img1 && img2),
      imagesLoaded: Boolean(imgReady(img1) && imgReady(img2)),
      referenceCount: collectReferenceImageUrls().length,
      promptPreview: annotation
        ? textOf(document.querySelector(SELECTORS.prompt)).slice(0, 160)
        : "",
    };
  }

  if (window.__mindriftAnnotationOnMessage) {
    try {
      chrome.runtime.onMessage.removeListener(window.__mindriftAnnotationOnMessage);
    } catch {
      // ignore
    }
  }

  window.__mindriftAnnotationOnMessage = (message, _sender, sendResponse) => {
    const { type, payload } = message || {};
    // Both content scripts can live in the same tab. Never answer another
    // script's messages: the first sendResponse wins, so a reply like
    // "unknown type" here would hide the real handler's answer.
    if (typeof type !== "string" || !type.startsWith("ANNOTATION_")) return false;

    const run = async () => {
      switch (type) {
        case "ANNOTATION_PING":
          return {
            ok: true,
            isAnnotationPage: isAnnotationPage(),
            url: location.href,
            build: BUILD,
          };
        case "ANNOTATION_PAGE_STATUS":
          return { ...getPageStatus(), build: BUILD };
        case "ANNOTATION_EXTRACT":
          return extractTask();
        case "ANNOTATION_WAIT_IMAGES":
          return waitForImagesLoaded(payload || {});
        case "ANNOTATION_SELECT":
          return clickPanel(payload?.choice === "B" ? "B" : "A");
        case "ANNOTATION_SUBMIT":
          return submitSelection();
        case "ANNOTATION_TIMER":
          return { ok: true, build: BUILD, ...getTimerInfo() };
        case "ANNOTATION_DISMISS_EXPIRE": {
          const timer = getTimerInfo();
          // Never dismiss while the site still shows a live countdown
          if (timer.liveCountdown || /expires in/i.test(timer.text || "")) {
            return {
              ok: true,
              dismissed: false,
              reason: "task is live",
              timerText: timer.text,
            };
          }
          const visible = isExpirationModalVisible();
          // Only click OK when the modal is actually visible
          if (!visible) {
            return { ok: true, dismissed: false, reason: "not expired" };
          }
          return {
            ...dismissExpirationModal(),
            dismissed: true,
            modalVisible: visible,
            timerText: timer.text,
          };
        }
        case "ANNOTATION_WAIT_NEXT":
          return waitUntilTaskChanges(payload?.fingerprint, payload?.timeoutMs);
        case "ANNOTATION_HIT_STATUS":
          return detectHitComplete();
        case "ANNOTATION_FINGERPRINT":
          return { ok: true, fingerprint: taskFingerprint(), isAnnotationPage: isAnnotationPage() };
        case "ANNOTATION_EXPORT_IMAGES":
          return exportTaskImages();
        default:
          return { ok: false, reason: `unknown type ${type}` };
      }
    };

    run().then(sendResponse).catch((err) =>
      sendResponse({ ok: false, reason: String(err?.message || err) })
    );
    return true;
  };

  chrome.runtime.onMessage.addListener(window.__mindriftAnnotationOnMessage);
})();
