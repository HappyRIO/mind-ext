(() => {
  if (window.__mindriftAnnotationInjected) return;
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
  };

  function isAnnotationPage() {
    return Boolean(
      document.querySelector(SELECTORS.prompt) &&
        document.querySelector(SELECTORS.img1) &&
        document.querySelector(SELECTORS.img2) &&
        document.querySelector(SELECTORS.submit)
    );
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function textOf(el) {
    return (el?.innerText || el?.textContent || "").trim();
  }

  function collectReferenceImageUrls() {
    const root = document.querySelector(SELECTORS.hintsList);
    if (!root) return [];
    const imgs = [...root.querySelectorAll("img")];
    return imgs
      .map((img) => img.currentSrc || img.src)
      .filter((src) => src && !src.startsWith("data:image/svg"));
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

  async function waitForImagesLoaded({ minMs = 10000, maxMs = 30000 } = {}) {
    const start = Date.now();
    const img1 = () => document.querySelector(SELECTORS.img1);
    const img2 = () => document.querySelector(SELECTORS.img2);
    const refs = () =>
      [...(document.querySelector(SELECTORS.hintsList)?.querySelectorAll("img") || [])];

    // Always wait at least minMs for slow "generated" images
    while (Date.now() - start < minMs) {
      await sleep(400);
    }

    while (Date.now() - start < maxMs) {
      const a = img1();
      const b = img2();
      const refOk = refs().every((img) => imgReady(img));
      if (imgReady(a) && imgReady(b) && refOk) {
        return {
          ok: true,
          waitedMs: Date.now() - start,
          refCount: refs().length,
        };
      }
      await sleep(500);
    }

    return {
      ok: false,
      waitedMs: Date.now() - start,
      reason: "image load timeout",
      img1: imgReady(img1()),
      img2: imgReady(img2()),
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

  function getTimerInfo() {
    const text = textOf(document.querySelector(SELECTORS.timer));
    // "The task expires in 6 minutes and 43 seconds."
    const min = text.match(/(\d+)\s*minute/i);
    const sec = text.match(/(\d+)\s*second/i);
    const minutes = min ? Number(min[1]) : 0;
    const seconds = sec ? Number(sec[1]) : 0;
    return {
      text,
      remainingMs: (minutes * 60 + seconds) * 1000,
      expired:
        /expired/i.test(text) ||
        Boolean(document.querySelector(".modal-title")?.textContent?.match(/Task Expired/i)),
    };
  }

  async function waitUntilTaskChanges(previousFingerprint, timeoutMs = 16 * 60 * 1000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (!isAnnotationPage()) {
        return { ok: false, reason: "left annotation page", url: location.href };
      }
      const fp = taskFingerprint();
      if (fp && fp !== previousFingerprint) {
        return { ok: true, fingerprint: fp, waitedMs: Date.now() - start };
      }
      const timer = getTimerInfo();
      if (timer.expired) {
        // Click OK on expired modal if present
        const okBtn = [...document.querySelectorAll("button")].find((b) =>
          /^ok$/i.test(b.textContent.trim())
        );
        okBtn?.click();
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

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    const { type, payload } = message || {};

    const run = async () => {
      switch (type) {
        case "ANNOTATION_PING":
          return { ok: true, isAnnotationPage: isAnnotationPage(), url: location.href };
        case "ANNOTATION_EXTRACT":
          return extractTask();
        case "ANNOTATION_WAIT_IMAGES":
          return waitForImagesLoaded(payload || {});
        case "ANNOTATION_SELECT":
          return clickPanel(payload?.choice === "B" ? "B" : "A");
        case "ANNOTATION_SUBMIT":
          return submitSelection();
        case "ANNOTATION_TIMER":
          return { ok: true, ...getTimerInfo() };
        case "ANNOTATION_WAIT_NEXT":
          return waitUntilTaskChanges(payload?.fingerprint, payload?.timeoutMs);
        case "ANNOTATION_HIT_STATUS":
          return detectHitComplete();
        case "ANNOTATION_FINGERPRINT":
          return { ok: true, fingerprint: taskFingerprint(), isAnnotationPage: isAnnotationPage() };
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
