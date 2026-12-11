(() => {
  // Re-bind on each extension build so executeScript after "Reload extension"
  // replaces the old message handler (previously a boolean guard left stale logic).
  const BUILD = "0.2.86";
  if (window.__mindriftAnnotationBuild === BUILD) return;
  window.__mindriftAnnotationBuild = BUILD;
  window.__mindriftAnnotationInjected = true;

  const TASK_KINDS = {
    METARERANKER: "metareranker",
    SBS: "sbs_editing",
    VISUAL: "visual_excellence",
  };

  const SELECTORS = {
    // Shared host chrome
    submit: "#submitBtn",
    form: "#labelForm",
    timer: "#expirationTimer",
    cooldown: "#submitCooldownShield",
    expirationModal: "#expirationModal",
    expirationOk: "#expirationModalOkBtn",
    // metareranker (Prompt A/B)
    prompt: "#prompt-display",
    hintsList: "#hints-list",
    img1: "#img-1",
    img2: "#img-2",
    panel1: "#panel-1",
    panel2: "#panel-2",
    // sbs_editing (better response)
    sbsRoot: "#sbsRoot",
    promptText: "#promptText",
    refThumbs: "#refThumbs",
    refImg: "#refImg",
    genView: "#genView",
    pick0: "#pick0",
    pick1: "#pick1",
    status: "#status",
    nextTask: "#nextTaskBtn",
  };

  function projectTaskKind() {
    const url = location.href || "";
    const title = `${document.title || ""} ${textOf(document.querySelector(".navbar-brand"))}`;
    if (
      /projectId=sbs_general_pr_metareranker/i.test(url) ||
      /visual excellence/i.test(title)
    ) {
      return TASK_KINDS.VISUAL;
    }
    if (/projectId=sbs_editing/i.test(url)) return TASK_KINDS.SBS;
    if (/projectId=sr_metareranker/i.test(url)) return TASK_KINDS.METARERANKER;
    return null;
  }

  function isInstructionGate() {
    const form = document.querySelector('form[action*="accept_instruction"]');
    if (!form) return false;
    return Boolean(form.querySelector('button[type="submit"], input[type="submit"]'));
  }

  function isVisualTaskDom() {
    // task-1-style: .task-root holds the prompt and the two generated panels.
    const root = document.querySelector(".task-root");
    if (!root) return false;
    return Boolean(
      root.querySelector("#prompt-display") &&
        root.querySelector("#img-1") &&
        root.querySelector("#img-2") &&
        root.querySelector('input[name="selected_image"][value="image_1"]') &&
        root.querySelector('input[name="selected_image"][value="image_2"]')
    );
  }

  function detectTaskKind() {
    const project = projectTaskKind();
    // Visual Excellence uses .task-root (prompt-text + image_1/image_2 radios).
    // Do not treat that DOM as Prompt A/B.
    if (project === TASK_KINDS.VISUAL || isVisualTaskDom()) return TASK_KINDS.VISUAL;
    // Prefer the more specific SBS workbench when present.
    if (
      document.querySelector(SELECTORS.sbsRoot) &&
      (document.querySelector(SELECTORS.promptText) || document.querySelector(SELECTORS.pick0))
    ) {
      return TASK_KINDS.SBS;
    }
    if (
      document.querySelector(SELECTORS.prompt) &&
      document.querySelector(SELECTORS.img1) &&
      document.querySelector(SELECTORS.img2)
    ) {
      return TASK_KINDS.METARERANKER;
    }
    if (document.querySelector(SELECTORS.pick0) || document.querySelector(SELECTORS.sbsRoot)) {
      return TASK_KINDS.SBS;
    }
    if (document.querySelector(SELECTORS.form) && document.querySelector(SELECTORS.img1)) {
      return TASK_KINDS.METARERANKER;
    }
    return project;
  }

  function isAnnotationPage() {
    if (isInstructionGate()) return true;
    const kind = detectTaskKind();
    if (kind === TASK_KINDS.SBS) {
      if (
        document.querySelector(SELECTORS.sbsRoot) &&
        document.querySelector(SELECTORS.submit)
      ) {
        return true;
      }
    }
    if (kind === TASK_KINDS.METARERANKER || kind === TASK_KINDS.VISUAL) {
      const promptReady = Boolean(textOf(getPromptElement()));
      const { imgA, imgB } = getGeneratedImageElements();
      if (promptReady && imgA && imgB && document.querySelector(SELECTORS.submit)) {
        return true;
      }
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
    if (/Image 1 is better/i.test(bodyText) && /Image 2 is better/i.test(bodyText)) return true;
    if (/Training stage\s+\d+/i.test(bodyText)) return true;
    return false;
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function textOf(el) {
    return (el?.innerText || el?.textContent || "").trim();
  }

  function collectReferenceImages() {
    const kind = detectTaskKind();
    let root = null;
    if (kind === TASK_KINDS.SBS) {
      root = document.querySelector(SELECTORS.refThumbs);
    } else {
      root = document.querySelector(SELECTORS.hintsList);
    }
    if (!root) return [];
    return [...root.querySelectorAll("img")].filter((img) => {
      const src = img.currentSrc || img.src || "";
      return src && !src.startsWith("data:image/svg");
    });
  }

  function visualChoiceValue(which) {
    return which === "B" ? "image_2" : "image_1";
  }

  function inputValue(el) {
    return String(el?.value || el?.getAttribute?.("value") || "").trim();
  }

  function listVisualChoiceInputs() {
    const seen = new Set();
    const out = [];
    const selectors = [
      'input[name="selected_image"]',
      '.task-root input[type="radio"]',
      '#labelForm input[type="radio"]',
      '.image-panel input[type="radio"]',
      '#panel-1 input[type="radio"]',
      '#panel-2 input[type="radio"]',
    ];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (seen.has(el)) continue;
        seen.add(el);
        out.push(el);
      }
    }
    return out;
  }

  function visualValueAliases(which) {
    return which === "B"
      ? ["image_2", "image2", "image-2", "img_2", "img-2", "image_b", "b", "2"]
      : ["image_1", "image1", "image-1", "img_1", "img-1", "image_a", "a", "1"];
  }

  function radioMatchesChoice(el, which) {
    if (!el) return false;
    const aliases = visualValueAliases(which);
    const value = inputValue(el).toLowerCase().replace(/\s+/g, "_");
    if (aliases.includes(value)) return true;
    const id = String(el.id || "").toLowerCase();
    if (aliases.some((a) => id === a || id.endsWith(`-${a}`) || id.endsWith(`_${a}`))) {
      return true;
    }
    const panel = el.closest(".image-panel, #panel-1, #panel-2, [id^='panel-']");
    if (panel) {
      const has1 = Boolean(panel.querySelector("#img-1"));
      const has2 = Boolean(panel.querySelector("#img-2"));
      // A wrapper that holds both generated images is not a choice panel.
      if (!(has1 && has2)) {
        if (which === "B" && (panel.id === "panel-2" || has2)) return true;
        if (which === "A" && (panel.id === "panel-1" || has1)) return true;
        const header = textOf(panel.querySelector(".panel-header") || panel);
        if (which === "B" && /generated image 2/i.test(header)) return true;
        if (which === "A" && /generated image 1/i.test(header)) return true;
      }
    }
    const labelText = textOf(el.closest("label") || el.parentElement);
    if (which === "B" && /generated image 2|image 2/i.test(labelText)) return true;
    if (which === "A" && /generated image 1|image 1/i.test(labelText)) return true;
    return false;
  }

  function visualRadio(which) {
    const value = visualChoiceValue(which);
    const exact =
      document.querySelector(`.task-root input[name="selected_image"][value="${value}"]`) ||
      document.querySelector(`#labelForm input[name="selected_image"][value="${value}"]`) ||
      document.querySelector(`input[name="selected_image"][value="${value}"]`);
    if (exact) return exact;

    const inputs = listVisualChoiceInputs();
    const byValue = inputs.find(
      (el) => inputValue(el).toLowerCase() === value || radioMatchesChoice(el, which)
    );
    if (byValue) return byValue;

    const panel =
      document.querySelector(which === "B" ? "#panel-2" : "#panel-1") ||
      panelFor(which);
    const inPanel =
      panel?.querySelector('input[name="selected_image"]') ||
      panel?.querySelector('input[type="radio"]') ||
      panel?.querySelector('input[type="checkbox"]');
    if (inPanel) return inPanel;

    const named = inputs.filter((el) => el.name === "selected_image" || el.type === "radio");
    if (named.length === 2) return which === "B" ? named[1] : named[0];
    return null;
  }

  function visualPanel(which) {
    const radio = visualRadio(which);
    return (
      radio?.closest(".image-panel") ||
      document.querySelector(which === "B" ? "#panel-2" : "#panel-1") ||
      panelFor(which)
    );
  }

  function visualImage(which) {
    const byId = document.querySelector(
      which === "B" ? ".task-root #img-2, #img-2" : ".task-root #img-1, #img-1"
    );
    if (byId) return byId;
    const panel = visualPanel(which);
    const img = panel?.querySelector(`#img-${which === "B" ? "2" : "1"}`) ||
      panel?.querySelector("img:not(#lb-img)");
    if (img) return img;
    return null;
  }

  function generatedImageByLabel(n) {
    const id = n === 1 ? SELECTORS.img1 : SELECTORS.img2;
    const byId = document.querySelector(id);
    if (byId) return byId;
    const alt = document.querySelector(`img[alt="Generated image ${n}"]`);
    if (alt) return alt;
    const panel = panelFor(n === 1 ? "A" : "B");
    return panel?.querySelector("img") || null;
  }

  function getGeneratedImageElements() {
    const kind = detectTaskKind();
    if (kind === TASK_KINDS.VISUAL) {
      return { imgA: visualImage("A"), imgB: visualImage("B") };
    }
    if (kind === TASK_KINDS.SBS) {
      const gen0 = document.querySelector(`${SELECTORS.genView} [data-view="gen0"] img.gimg`);
      const gen1 = document.querySelector(`${SELECTORS.genView} [data-view="gen1"] img.gimg`);
      // Fallback if data-view markup differs
      if (!gen0 || !gen1) {
        const imgs = [...(document.querySelector(SELECTORS.genView)?.querySelectorAll("img.gimg") || [])];
        return { imgA: imgs[0] || null, imgB: imgs[1] || null };
      }
      return { imgA: gen0, imgB: gen1 };
    }
    return {
      imgA: generatedImageByLabel(1),
      imgB: generatedImageByLabel(2),
    };
  }

  function findVisualPromptElement() {
    let best = null;
    let bestLen = Infinity;
    for (const el of document.querySelectorAll("div, p, section, pre")) {
      const t = textOf(el);
      if (!/TRANSLATION\s*:/i.test(t) || !/ORIGINAL\s*:/i.test(t)) continue;
      if (t.length < 20 || t.length > 8000) continue;
      if (el.querySelector("#img-1, #img-2, img")) continue;
      if (t.length < bestLen) {
        best = el;
        bestLen = t.length;
      }
    }
    return best;
  }

  function getPromptElement() {
    const kind = detectTaskKind();
    if (kind === TASK_KINDS.SBS) return document.querySelector(SELECTORS.promptText);
    if (kind === TASK_KINDS.VISUAL) {
      return (
        document.querySelector(".task-root .prompt-text") ||
        document.querySelector(".task-root #prompt-display") ||
        document.querySelector("#prompt-display") ||
        findVisualPromptElement()
      );
    }
    const primary = document.querySelector(SELECTORS.prompt);
    if (textOf(primary)) return primary;
    return primary;
  }

  function collectHintNotes() {
    const root = document.querySelector(SELECTORS.hintsList);
    if (!root) return [];
    return [...root.querySelectorAll(".hint-card")]
      .map((card) => {
        const query = textOf(card.querySelector(".hint-query"));
        const clone = card.cloneNode(true);
        clone.querySelectorAll("img, button").forEach((el) => el.remove());
        const rest = textOf(clone).replace(query, "").replace(/\s+/g, " ").trim();
        return [query, rest].filter(Boolean).join(" — ");
      })
      .filter(Boolean);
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

  function listTaskImageElements() {
    const refs = collectReferenceImages();
    const { imgA, imgB } = getGeneratedImageElements();
    return [
      ...refs.map((img, i) => ({ img, filename: `reference-${i + 1}.png` })),
      { img: imgA, filename: "image-A.png" },
      { img: imgB, filename: "image-B.png" },
    ];
  }

  function listTaskImagesMeta() {
    const list = listTaskImageElements();
    return {
      ok: true,
      pageUrl: location.href,
      items: list.map(({ img, filename }, index) => ({
        index,
        filename,
        present: Boolean(img),
        src: (img?.currentSrc || img?.src || "").slice(0, 180),
      })),
    };
  }

  async function exportTaskImageAt(index) {
    const list = listTaskImageElements();
    const item = list[index];
    if (!item) return { ok: false, reason: `image index ${index} out of range` };
    if (!item.img) return { ok: false, reason: `missing image element for ${item.filename}` };
    const captured = await captureImgElement(item.img);
    if (captured.ok) {
      return {
        ok: true,
        index,
        filename: item.filename,
        base64: captured.base64,
        mime: captured.mime || "image/png",
        method: captured.method,
        src: captured.src,
      };
    }
    if (captured.needsRemoteFetch) {
      return {
        ok: false,
        needsRemoteFetch: true,
        index,
        filename: item.filename,
        src: captured.src,
        reason: captured.reason,
      };
    }
    return {
      ok: false,
      reason: `capture failed for ${item.filename}: ${captured.reason}`,
      src: captured.src,
    };
  }

  async function exportTaskImages() {
    const list = listTaskImageElements();

    const images = [];
    const pendingRemote = [];
    for (let i = 0; i < list.length; i++) {
      const { img, filename } = list[i];
      if (!img) {
        return { ok: false, reason: `missing image element for ${filename}` };
      }
      // Original quality — caller pastes one-by-one / compresses only if over budget.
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
    const p = textOf(getPromptElement()).slice(0, 200);
    const { imgA, imgB } = getGeneratedImageElements();
    const a = imgA?.currentSrc || imgA?.src || "";
    const b = imgB?.currentSrc || imgB?.src || "";
    return `${p}||${a.slice(-80)}||${b.slice(-80)}`;
  }

  /**
   * Ensure the page still shows the same task we evaluated (prompt + images).
   * Used before select/submit so a ChatGPT answer cannot land on a newer pair.
   */
  function matchExpectedTask(expectedFingerprint) {
    const expected = String(expectedFingerprint || "").trim();
    if (!expected) return { ok: true, skipped: true, fingerprint: taskFingerprint() };
    const timer = getTimerInfo();
    if (timer.expired || isExpirationModalVisible()) {
      return {
        ok: false,
        reason: "task expired — answer no longer matches a live pair",
        fingerprint: taskFingerprint(),
        expired: true,
      };
    }
    const current = taskFingerprint();
    if (current !== expected) {
      return {
        ok: false,
        reason: "page task changed — answer belongs to a previous pair",
        fingerprint: current,
        expectedFingerprint: expected,
        changed: true,
      };
    }
    return { ok: true, fingerprint: current };
  }

  function imgReady(img) {
    if (!img) return false;
    if (!img.complete) return false;
    if (img.naturalWidth < 2 || img.naturalHeight < 2) return false;
    // Heuristic: tiny placeholder / broken
    return true;
  }

  function contentReady() {
    const kind = detectTaskKind();
    const prompt = textOf(getPromptElement());
    const { imgA: a, imgB: b } = getGeneratedImageElements();
    const refs = collectReferenceImages();
    const refOk = refs.length === 0 ? true : refs.every((img) => imgReady(img));
    const imagesOk = imgReady(a) && imgReady(b) && refOk;
    const stageModal = findStageUpdateModal();
    // Next sample often loads under a Stage Update modal — not ready until OK.
    const blockedByStageModal = Boolean(stageModal);
    return {
      ready: Boolean(prompt) && imagesOk && !blockedByStageModal,
      promptReady: Boolean(prompt),
      imagesOk,
      img1: imgReady(a),
      img2: imgReady(b),
      refCount: refs.length,
      refsOk: refOk,
      taskKind: kind,
      timerText: textOf(document.querySelector(SELECTORS.timer)),
      stageModal: blockedByStageModal,
      stageModalId: stageModal?.id || null,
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

  function readTaskNumber() {
    const progress = detectTaskProgress();
    // "You have completed 1/53 training tasks" means the current task is 2/53.
    if (progress?.completed != null && progress?.total != null) {
      const current = Math.min(Number(progress.total), Number(progress.completed) + 1);
      return `${current}/${progress.total}`;
    }
    const bodyText = document.body?.innerText || "";
    const header = bodyText.match(
      /(?:You have completed|Tasks Completed in this HIT:)\s*(\d+)\s*\/\s*(\d+)/i
    );
    if (header) {
      const completed = Number(header[1]);
      const total = Number(header[2]);
      return `${Math.min(total, completed + 1)}/${total}`;
    }
    return "";
  }

  function readTaskIdentifier() {
    const attrs = ["data-task-id", "data-sample-id", "data-item-id", "data-task"];
    for (const attr of attrs) {
      const el = document.querySelector(`[${attr}]`);
      const value = el?.getAttribute(attr);
      if (value) return String(value).trim();
    }
    const named = document.querySelector(
      'input[name="task_id"], input[name="sample_id"], input[name="item_id"], input[name="taskId"]'
    );
    if (named?.value) return String(named.value).trim();
    try {
      const params = new URLSearchParams(location.search);
      for (const key of ["taskId", "task_id", "sampleId", "sample_id", "itemId", "item_id"]) {
        const value = params.get(key);
        if (value) return value;
      }
    } catch {
      // ignore
    }
    return "";
  }

  function splitVisiblePrompt(raw) {
    const text = String(raw ?? "");
    const transMatch = text.match(/TRANSLATION\s*:\s*/i);
    const origMatch = text.match(/ORIGINAL\s*:\s*/i);
    if (!transMatch && !origMatch) {
      return { originalPrompt: text, translation: "", raw: text };
    }
    const sliceAfter = (match, otherMatch) => {
      const start = match.index + match[0].length;
      let end = text.length;
      if (otherMatch && otherMatch.index > match.index) end = otherMatch.index;
      let section = text.slice(start, end);
      if (section.startsWith("\r\n")) section = section.slice(2);
      else if (section.startsWith("\n")) section = section.slice(1);
      if (otherMatch && otherMatch.index > match.index) section = section.replace(/\r?\n$/, "");
      return section;
    };
    return {
      originalPrompt: origMatch ? sliceAfter(origMatch, transMatch) : text,
      translation: transMatch ? sliceAfter(transMatch, origMatch) : "",
      raw: text,
    };
  }

  function candidateMeta(img, role) {
    return {
      role,
      alt: img?.getAttribute?.("alt") || "",
      elementId: img?.id || "",
      naturalWidth: img?.naturalWidth || null,
      naturalHeight: img?.naturalHeight || null,
      src: img?.currentSrc || img?.src || "",
    };
  }

  async function captureOriginalBytes(img) {
    const src = img?.currentSrc || img?.src || "";
    if (!src) return { ok: false, reason: "empty src" };
    const width = img.naturalWidth || null;
    const height = img.naturalHeight || null;

    if (src.startsWith("data:")) {
      const parts = dataUrlToParts(src);
      if (!parts) return { ok: false, reason: "bad data url" };
      return {
        ok: true,
        ...parts,
        width,
        height,
        method: "data-url",
        converted: false,
        src: src.slice(0, 64),
      };
    }

    if (/^(https?:|blob:)/i.test(src)) {
      try {
        const parts = await fetchSrcAsParts(src);
        return {
          ok: true,
          ...parts,
          width,
          height,
          method: "page-fetch",
          converted: false,
          src,
        };
      } catch (err) {
        if (/^https?:/i.test(src)) {
          return {
            ok: false,
            needsRemoteFetch: true,
            src,
            width,
            height,
            reason: String(err?.message || err),
          };
        }
        return { ok: false, reason: String(err?.message || err), src };
      }
    }

    return { ok: false, reason: "original bytes unavailable", src };
  }

  function stageLabelNow() {
    if (isTrainingPage()) return "Training";
    if (isExamPage()) return "Exam";
    const progress = detectTaskProgress();
    if (progress?.phase === "hit") return "Live";
    return null;
  }

  async function captureVisualTask() {
    if (!isAnnotationPage()) return { ok: false, reason: "not an annotation page" };
    const kind = detectTaskKind();
    const rawPrompt = textOf(getPromptElement());
    if (!rawPrompt) return { ok: false, reason: "prompt empty" };
    const sections = splitVisiblePrompt(rawPrompt);
    const hints = collectHintNotes();
    const { imgA, imgB } = getGeneratedImageElements();
    if (!imgA || !imgB) return { ok: false, reason: "missing generated images" };
    if (imgA === imgB) return { ok: false, reason: "ambiguous candidate mapping: both labels point at one image" };

    const metaA = candidateMeta(imgA, "image-A");
    const metaB = candidateMeta(imgB, "image-B");
    if (/generated image 2/i.test(metaA.alt) || metaA.elementId === "img-2") {
      return { ok: false, reason: "swapped labels: image-A is not Image 1" };
    }
    if (/generated image 1/i.test(metaB.alt) || metaB.elementId === "img-1") {
      return { ok: false, reason: "swapped labels: image-B is not Image 2" };
    }

    const refs = collectReferenceImages();
    const imageA = await captureOriginalBytes(imgA);
    const imageB = await captureOriginalBytes(imgB);
    const references = [];
    for (let i = 0; i < refs.length; i++) {
      references.push(await captureOriginalBytes(refs[i]));
    }

    return {
      ok: true,
      taskKind: kind,
      originalPrompt: sections.originalPrompt,
      translation: sections.translation,
      rawPrompt: sections.raw,
      hints,
      references,
      imageA: { ...metaA, ...imageA },
      imageB: { ...metaB, ...imageB },
      stage: stageLabelNow(),
      taskId: readTaskIdentifier(),
      taskNumber: readTaskNumber(),
      pageFingerprint: taskFingerprint(),
      progress: detectTaskProgress(),
      url: location.href,
    };
  }

  function extractTask() {
    if (!isAnnotationPage()) {
      return { ok: false, reason: "not an annotation page" };
    }

    const stageModal = findStageUpdateModal();
    if (stageModal) {
      return {
        ok: false,
        reason: "stage update modal is open — dismiss before extract",
        stageModal: true,
        stageModalId: stageModal.id || null,
        stageModalText: stageModal.fullText || stageModal.text || null,
      };
    }

    const kind = detectTaskKind();
    let prompt = textOf(getPromptElement());
    if (kind === TASK_KINDS.VISUAL) {
      const notes = collectHintNotes();
      if (notes.length) {
        prompt +=
          "\n\nContextual hints (guides only, not absolute truth):\n" +
          notes.map((note) => `- ${note}`).join("\n");
      }
    }
    if (!prompt) return { ok: false, reason: "prompt empty" };

    const { imgA, imgB } = getGeneratedImageElements();
    const imageA = imgA?.currentSrc || imgA?.src;
    const imageB = imgB?.currentSrc || imgB?.src;
    if (!imageA || !imageB) return { ok: false, reason: "missing generated images" };

    const references = collectReferenceImageUrls();
    const progress = detectTaskProgress();
    return {
      ok: true,
      taskKind: kind,
      prompt,
      references,
      imageA,
      imageB,
      fingerprint: taskFingerprint(),
      taskNumber: readTaskNumber(),
      progress,
      progressCompleted: progress?.completed ?? null,
      progressCurrent: progress?.current ?? null,
      timerText: textOf(document.querySelector(SELECTORS.timer)),
      url: location.href,
    };
  }

  function panelFor(which) {
    const panel = document.querySelector(which === "A" ? SELECTORS.panel1 : SELECTORS.panel2);
    if (panel) return panel;
    const label = which === "A" ? /Generated image 1/i : /Generated image 2/i;
    for (const el of document.querySelectorAll(".image-panel")) {
      const header = el.querySelector(".panel-header") || el;
      if (label.test(textOf(header))) return el;
    }
    return null;
  }

  function clickMetaPanel(which) {
    const panel = panelFor(which);
    if (!panel) return { ok: false, reason: `panel ${which} not found` };

    const radio =
      panel.querySelector('input[type="radio"][name="selected_image"]') ||
      panel.querySelector('input[type="radio"]');
    panel.click();
    if (radio) {
      radio.checked = true;
      radio.dispatchEvent(new Event("input", { bubbles: true }));
      radio.dispatchEvent(new Event("change", { bubbles: true }));
    }
    panel.classList.add("selected");
    const other = panelFor(which === "A" ? "B" : "A");
    other?.classList.remove("selected");

    return {
      ok: true,
      choice: which,
      taskKind: detectTaskKind() || TASK_KINDS.METARERANKER,
      radioValue: radio?.value || null,
      selected: Boolean(radio?.checked || panel.classList.contains("selected")),
    };
  }

  function sbsChoiceName(which) {
    return which === "B" ? "image_2" : "image_1";
  }

  function sbsChoiceLabel(which) {
    return which === "B" ? "Image 2" : "Image 1";
  }

  function readSbsCategory() {
    const input =
      document.querySelector('#category-container input[name="category"]') ||
      document.querySelector('input[name="category"]');
    if (!input) return null;
    try {
      const parsed = JSON.parse(input.value || "[]");
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function ensureSbsCategory(which) {
    const name = sbsChoiceName(which);
    let container = document.querySelector("#category-container");
    if (!container) {
      container = document.createElement("div");
      container.id = "category-container";
      document.querySelector(SELECTORS.sbsRoot)?.appendChild(container) ||
        document.querySelector(SELECTORS.form)?.appendChild(container);
    }
    let input = container.querySelector('input[name="category"]');
    if (!input) {
      input = document.createElement("input");
      input.type = "hidden";
      input.name = "category";
      container.appendChild(input);
    }
    input.value = JSON.stringify([name]);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return input.value;
  }

  function isSbsChoiceSelected(which) {
    const btn = document.querySelector(which === "A" ? SELECTORS.pick0 : SELECTORS.pick1);
    const other = document.querySelector(which === "A" ? SELECTORS.pick1 : SELECTORS.pick0);
    const pressed = btn?.getAttribute("aria-pressed") === "true";
    const otherPressed = other?.getAttribute("aria-pressed") === "true";
    const status = textOf(document.querySelector(SELECTORS.status));
    const label = sbsChoiceLabel(which);
    const statusOk =
      new RegExp(`${label}|Image\\s*${which === "A" ? "1" : "2"}\\s+is\\s+better`, "i").test(
        status
      ) && !/not chosen/i.test(status);
    const cat = readSbsCategory();
    const catOk = Array.isArray(cat) && cat.length === 1 && cat[0] === sbsChoiceName(which);
    const cellChosen = Boolean(
      document.querySelector(
        which === "A"
          ? `${SELECTORS.genView} [data-view="gen0"].chosen, ${SELECTORS.genView} .cell.one.chosen`
          : `${SELECTORS.genView} [data-view="gen1"].chosen, ${SELECTORS.genView} .cell.two.chosen`
      )
    );
    return {
      selected: (pressed && !otherPressed) || statusOk || catOk || cellChosen,
      pressed,
      otherPressed,
      status,
      category: cat,
      categoryValue: catOk ? JSON.stringify(cat) : null,
    };
  }

  function pointerClick(el) {
    if (!el) return;
    const opts = { bubbles: true, cancelable: true, view: window, buttons: 1 };
    try {
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
    } catch {
      // ignore
    }
    el.focus?.();
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      try {
        if (type.startsWith("pointer")) {
          el.dispatchEvent(new PointerEvent(type, { ...opts, pointerId: 1, pointerType: "mouse" }));
        } else {
          el.dispatchEvent(new MouseEvent(type, opts));
        }
      } catch {
        el.dispatchEvent(new MouseEvent(type === "click" ? "click" : "mousedown", opts));
      }
    }
    try {
      el.click();
    } catch {
      // ignore
    }
  }

  function pressSbsHotkey(which) {
    const key = which === "B" ? "2" : "1";
    const target = document.querySelector(SELECTORS.sbsRoot) || document.body;
    const opts = {
      key,
      code: `Digit${key}`,
      keyCode: key.charCodeAt(0),
      which: key.charCodeAt(0),
      bubbles: true,
      cancelable: true,
    };
    target.dispatchEvent(new KeyboardEvent("keydown", opts));
    target.dispatchEvent(new KeyboardEvent("keyup", opts));
    window.dispatchEvent(new KeyboardEvent("keydown", opts));
    window.dispatchEvent(new KeyboardEvent("keyup", opts));
  }

  async function clickSbsPick(which) {
    // Must select exactly one of: #pick0 "Image 1 is better" / #pick1 "Image 2 is better"
    const btn = document.querySelector(which === "A" ? SELECTORS.pick0 : SELECTORS.pick1);
    const other = document.querySelector(which === "A" ? SELECTORS.pick1 : SELECTORS.pick0);
    if (!btn) {
      return {
        ok: false,
        reason: `pick button for ${sbsChoiceLabel(which)} not found`,
      };
    }

    // Already on the right choice — do not click again (toggle would clear it).
    let state = isSbsChoiceSelected(which);
    if (state.selected) {
      const categoryValue = ensureSbsCategory(which);
      return {
        ok: true,
        choice: which,
        taskKind: TASK_KINDS.SBS,
        label: sbsChoiceLabel(which),
        selected: true,
        status: state.status,
        category: categoryValue,
        method: "already-selected",
      };
    }

    // If the other button is pressed, click our target once to switch.
    // If neither is pressed, click our target once to select.
    pointerClick(btn);
    await sleep(80);
    state = isSbsChoiceSelected(which);

    if (!state.selected) {
      pressSbsHotkey(which);
      await sleep(80);
      state = isSbsChoiceSelected(which);
    }

    // Always write the hidden category the form POSTs (page JS may be slow / missed).
    const categoryValue = ensureSbsCategory(which);
    state = isSbsChoiceSelected(which);

    // If UI still not pressed, force aria state for visual feedback (category is source of truth).
    if (btn.getAttribute("aria-pressed") !== "true") {
      btn.setAttribute("aria-pressed", "true");
      btn.classList.add("chosen");
    }
    if (other?.getAttribute("aria-pressed") === "true") {
      other.setAttribute("aria-pressed", "false");
      other.classList.remove("chosen");
    }
    const statusEl = document.querySelector(SELECTORS.status);
    if (statusEl && /not chosen/i.test(textOf(statusEl))) {
      statusEl.textContent = `${sbsChoiceLabel(which)} is better`;
    }

    const finalState = isSbsChoiceSelected(which);
    const selected = finalState.selected || Boolean(readSbsCategory()?.includes(sbsChoiceName(which)));
    return {
      ok: selected,
      choice: which,
      taskKind: TASK_KINDS.SBS,
      label: sbsChoiceLabel(which),
      selected,
      status: finalState.status || textOf(statusEl),
      category: categoryValue,
      method: "pick-button",
      reason: selected ? undefined : "failed to select Image 1/2 pick button",
    };
  }

  function choiceInputsFor(which) {
    const value = visualChoiceValue(which);
    const aliases = new Set(visualValueAliases(which));
    const found = [];
    const seen = new Set();
    const add = (el) => {
      if (!el || seen.has(el)) return;
      seen.add(el);
      found.push(el);
    };
    for (const el of document.querySelectorAll('input[name="selected_image"], input[type="radio"]')) {
      const v = inputValue(el).toLowerCase();
      if (v === value || aliases.has(v) || radioMatchesChoice(el, which)) add(el);
    }
    add(visualRadio(which));
    return found;
  }

  function visualChoiceIsChecked(which) {
    return choiceInputsFor(which).some((el) => el.checked);
  }

  function forceVisualChoiceChecked(which) {
    const targets = choiceInputsFor(which);
    const primary = targets[0] || visualRadio(which);
    if (!primary) return null;
    const group = primary.name || "selected_image";
    for (const el of document.querySelectorAll(`input[name="${group}"]`)) {
      if (targets.includes(el) || el === primary) continue;
      el.checked = false;
      el.removeAttribute("checked");
    }
    for (const el of targets.length ? targets : [primary]) {
      el.disabled = false;
      el.checked = true;
      el.setAttribute("checked", "checked");
    }
    primary.disabled = false;
    primary.checked = true;
    primary.dispatchEvent(new Event("input", { bubbles: true }));
    primary.dispatchEvent(new Event("change", { bubbles: true }));
    // Page change handlers can reset the control; set it again without another reset.
    for (const el of choiceInputsFor(which)) {
      el.disabled = false;
      el.checked = true;
      el.setAttribute("checked", "checked");
    }
    const live = visualRadio(which) || primary;
    live.disabled = false;
    live.checked = true;
    return live;
  }

  async function clickVisualPanel(which) {
    // Form posts selected_image=image_1|image_2. image_1 is Generated image 1.
    let radio = visualRadio(which);
    let panel = visualPanel(which);
    if (!radio) {
      const header = panel?.querySelector(".panel-header");
      pointerClick(header || panel);
      pointerClick(visualImage(which));
      const want = which === "B" ? /generated image 2/i : /generated image 1/i;
      for (const el of document.querySelectorAll("label, .panel-header, .image-panel")) {
        if (want.test(textOf(el))) {
          pointerClick(el);
          break;
        }
      }
      await sleep(80);
      radio = visualRadio(which);
      panel = visualPanel(which) || panel;
    }
    if (!radio) {
      const seen = listVisualChoiceInputs()
        .map((el) => `${el.name || el.type || "input"}=${inputValue(el) || el.id || "?"}`)
        .join(", ");
      return {
        ok: false,
        selected: false,
        choice: which,
        taskKind: TASK_KINDS.VISUAL,
        reason: `radio ${visualChoiceValue(which)} not found${seen ? ` (saw ${seen})` : ""}`,
      };
    }

    const otherWhich = which === "A" ? "B" : "A";
    const otherPanel = visualPanel(otherWhich);
    const labelEl =
      (radio.id && document.querySelector(`label[for="${CSS.escape(radio.id)}"]`)) ||
      radio.closest("label");
    const header = panel?.querySelector(".panel-header") || radio;

    pointerClick(labelEl || radio);
    pointerClick(header);
    pointerClick(panel);
    pointerClick(visualImage(which));
    await sleep(60);

    try {
      const key = which === "B" ? "2" : "1";
      const opts = {
        key,
        code: `Digit${key}`,
        keyCode: key.charCodeAt(0),
        which: key.charCodeAt(0),
        bubbles: true,
        cancelable: true,
      };
      (document.querySelector(".task-root") || document.body).dispatchEvent(
        new KeyboardEvent("keydown", opts)
      );
      window.dispatchEvent(new KeyboardEvent("keydown", opts));
    } catch {
      // ignore
    }

    await sleep(60);
    radio = forceVisualChoiceChecked(which) || radio;
    panel = visualPanel(which) || panel;
    panel?.classList.add("selected");
    if (otherPanel && otherPanel !== panel) otherPanel.classList.remove("selected");
    await sleep(40);
    if (!visualChoiceIsChecked(which)) {
      radio = forceVisualChoiceChecked(which) || radio;
    }

    const label =
      textOf(panel?.querySelector("#panel-label-1, #panel-label-2, .panel-header")) ||
      (which === "B" ? "Generated image 2" : "Generated image 1");
    const checkedNow = visualRadio(which) || radio;
    const selected = visualChoiceIsChecked(which) || Boolean(checkedNow?.checked);
    const snapshot = choiceInputsFor(which)
      .map(
        (el) =>
          `${el.tagName.toLowerCase()}[type=${el.type || ""} name=${el.name || ""} value=${inputValue(el)} checked=${Boolean(el.checked)}]`
      )
      .join(", ");
    return {
      ok: selected,
      selected,
      choice: which,
      taskKind: TASK_KINDS.VISUAL,
      label,
      radioValue: checkedNow?.value || radio.value || null,
      method: "selected-image-radio",
      reason: selected
        ? undefined
        : `failed to check selected_image radio (${visualChoiceValue(which)}; ${snapshot || "no matching inputs"})`,
    };
  }

  function pressSubmitEnter() {
    const form = document.querySelector(SELECTORS.form) || document.querySelector(".task-root");
    const target = form || document.body;
    const opts = {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
    };
    target.dispatchEvent(new KeyboardEvent("keydown", opts));
    target.dispatchEvent(new KeyboardEvent("keypress", opts));
    target.dispatchEvent(new KeyboardEvent("keyup", opts));
    window.dispatchEvent(new KeyboardEvent("keydown", opts));
  }

  async function clickPanel(which, expectedFingerprint) {
    const match = matchExpectedTask(expectedFingerprint);
    if (!match.ok) {
      return {
        ok: false,
        selected: false,
        reason: match.reason,
        fingerprint: match.fingerprint,
        changed: Boolean(match.changed),
        expired: Boolean(match.expired),
      };
    }
    const choice = which === "B" ? "B" : "A";
    const kind = detectTaskKind();
    if (kind === TASK_KINDS.VISUAL) {
      return { ...(await clickVisualPanel(choice)), fingerprint: match.fingerprint };
    }
    if (kind === TASK_KINDS.SBS) {
      // Must await — spreading the Promise dropped ok/selected and always failed select.
      const picked = await clickSbsPick(choice);
      return { ...picked, fingerprint: match.fingerprint };
    }
    return { ...clickMetaPanel(choice), fingerprint: match.fingerprint };
  }

  function isSubmitBlocked() {
    const shield = document.querySelector(SELECTORS.cooldown);
    if (!shield) return false;
    const style = getComputedStyle(shield);
    return style.display !== "none" && style.visibility !== "hidden";
  }

  async function submitSelection(expectedFingerprint) {
    const match = matchExpectedTask(expectedFingerprint);
    if (!match.ok) {
      return {
        ok: false,
        reason: match.reason,
        fingerprint: match.fingerprint,
        changed: Boolean(match.changed),
        expired: Boolean(match.expired),
      };
    }

    const form =
      document.querySelector(SELECTORS.form) ||
      document.querySelector(".task-root")?.closest("form");
    const btn =
      document.querySelector(SELECTORS.submit) ||
      form?.querySelector('button[type="submit"], input[type="submit"]');
    if (!btn && !form) return { ok: false, reason: "submit button missing" };

    // Visual Excellence will not submit until selected_image is set.
    if (detectTaskKind() === TASK_KINDS.VISUAL) {
      let chosen =
        document.querySelector(
          '#labelForm input[name="selected_image"]:checked, .task-root input[name="selected_image"]:checked, input[name="selected_image"]:checked'
        ) || listVisualChoiceInputs().find((el) => el.checked);
      if (!chosen) {
        const checkedA = visualChoiceIsChecked("A");
        const checkedB = visualChoiceIsChecked("B");
        if (!checkedA && !checkedB) {
          // Last resort: if a panel is marked selected, force that radio on.
          if (visualPanel("B")?.classList.contains("selected")) forceVisualChoiceChecked("B");
          else if (visualPanel("A")?.classList.contains("selected")) forceVisualChoiceChecked("A");
        }
        chosen =
          document.querySelector('input[name="selected_image"]:checked') ||
          listVisualChoiceInputs().find((el) => el.checked);
      }
      if (!chosen) {
        return {
          ok: false,
          reason: "cannot submit — no selected_image radio is checked",
          fingerprint: match.fingerprint,
        };
      }
    }

    const waitStart = Date.now();
    while (isSubmitBlocked() && Date.now() - waitStart < 35000) {
      await sleep(400);
    }

    // Re-check after cooldown — task can flip while the shield is up.
    const again = matchExpectedTask(expectedFingerprint);
    if (!again.ok) {
      return {
        ok: false,
        reason: again.reason,
        fingerprint: again.fingerprint,
        changed: Boolean(again.changed),
        expired: Boolean(again.expired),
      };
    }

    // Prefer a real click on #submitBtn (Visual Excellence / Prompt A/B).
    if (btn) {
      pointerClick(btn);
      await sleep(80);
      try {
        btn.click();
      } catch {
        // ignore
      }
    } else if (form?.requestSubmit) {
      form.requestSubmit();
    } else {
      pressSubmitEnter();
    }

    // Page docs also use Enter after choosing 1/2 — fallback if the click was ignored.
    if (detectTaskKind() === TASK_KINDS.VISUAL) {
      await sleep(120);
      if (matchExpectedTask(expectedFingerprint).ok) {
        pressSubmitEnter();
      }
    }

    return {
      ok: true,
      fingerprint: again.fingerprint,
      method: btn ? "submit-button" : "enter",
    };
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

  function isModalVisiblyOpen(modal) {
    if (!(modal instanceof HTMLElement)) return false;
    if (!modal.classList.contains("show") && modal.getAttribute("aria-hidden") === "true") {
      return false;
    }
    if (modal.getAttribute("aria-hidden") === "true" && !modal.classList.contains("show")) {
      return false;
    }
    const style = getComputedStyle(modal);
    if (style.display === "none" || style.visibility === "hidden") return false;
    if (Number(style.opacity || "1") < 0.5) return false;
    const dialog = modal.querySelector(".modal-dialog") || modal;
    const rect = dialog.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return false;
    if (rect.bottom < 0 || rect.top > window.innerHeight) return false;
    return modal.classList.contains("show") || style.display === "block";
  }

  function modalText(modal) {
    if (!modal) return "";
    const clone = modal.cloneNode(true);
    clone.querySelectorAll("script, style").forEach((n) => n.remove());
    return textOf(clone).replace(/\s+/g, " ").trim();
  }

  /**
   * Full pasteable copy from a stage/info modal (title + body, not truncated).
   */
  function stageModalContent(modal) {
    if (!modal) return { title: "", body: "", text: "", preview: "" };
    const title = textOf(modal.querySelector(".modal-title")).replace(/\s+/g, " ").trim();
    const bodyEl = modal.querySelector(".modal-body");
    const body = (bodyEl ? textOf(bodyEl) : modalText(modal))
      .replace(/\s+/g, " ")
      .trim();
    const text = [title, body].filter(Boolean).join("\n\n").slice(0, 4000);
    return {
      title,
      body,
      text,
      preview: text.slice(0, 240),
    };
  }

  function looksLikeStageUpdateText(t) {
    const s = String(t || "");
    return (
      /stage\s+update/i.test(s) ||
      /stage\s+\d+/i.test(s) ||
      /training\s+stage/i.test(s) ||
      /exam\s+stage/i.test(s) ||
      /next\s+stage/i.test(s) ||
      /stage\s+(complete|completed|finished|cleared)/i.test(s) ||
      /completed\s+stage/i.test(s) ||
      /moving\s+on/i.test(s) ||
      /new\s+stage/i.test(s) ||
      /important\s+stage/i.test(s) ||
      /you\s+have\s+completed\s+this\s+stage/i.test(s)
    );
  }

  /**
   * Training/exam often shows a "stage update" Bootstrap modal between stages
   * (#engineMsgModal). The next sample is often already loaded underneath, so
   * the run must detect this even when the fingerprint already advanced.
   */
  function findStageUpdateModal() {
    // Site-specific engine message modal (see docs/stage-update-*.mhtml).
    const engine = document.querySelector("#engineMsgModal");
    if (engine && isModalVisiblyOpen(engine)) {
      const content = stageModalContent(engine);
      return {
        modal: engine,
        kind: "stage",
        id: "engineMsgModal",
        text: content.preview,
        fullText: content.text,
        title: content.title,
      };
    }

    const modals = [...document.querySelectorAll(".modal")].filter((m) => {
      if (m.id === "expirationModal" || m.matches?.(SELECTORS.expirationModal)) return false;
      return isModalVisiblyOpen(m);
    });
    for (const modal of modals) {
      const content = stageModalContent(modal);
      const t = content.text || modalText(modal);
      if (!t) continue;
      if (looksLikeStageUpdateText(t) || looksLikeStageUpdateText(content.title)) {
        return {
          modal,
          kind: "stage",
          id: modal.id || null,
          text: content.preview,
          fullText: content.text,
          title: content.title,
        };
      }
    }
    // Any other blocking non-expire modal with a primary action (info/update).
    for (const modal of modals) {
      const content = stageModalContent(modal);
      const t = content.text || modalText(modal);
      const hasAction = [...modal.querySelectorAll("button, a.btn")].some((b) =>
        /^(ok|okay|continue|next|got it|close|dismiss|proceed)$/i.test(
          textOf(b).replace(/[!.]+$/g, "").trim()
        ) ||
        /ok|continue|next|got it|proceed/i.test(textOf(b))
      );
      // Stage-update bodies can be long; allow up to 4k.
      if (hasAction && t.length > 8 && t.length < 4000) {
        return {
          modal,
          kind: "info",
          id: modal.id || null,
          text: content.preview,
          fullText: content.text,
          title: content.title,
        };
      }
    }
    return null;
  }

  function dismissStageUpdateModal() {
    const found = findStageUpdateModal();
    if (!found?.modal) {
      return { ok: false, dismissed: false, reason: "no stage/info modal" };
    }
    const { modal, text, fullText, kind, id, title } = found;
    const buttons = [...modal.querySelectorAll("button, a.btn")].filter((el) => {
      // Prefer footer OK over header btn-close.
      return !el.classList.contains("btn-close");
    });
    const rank = (el) => {
      const label = textOf(el).replace(/\s+/g, " ").trim();
      const bid = (el.id || "").toLowerCase();
      const cls = String(el.className || "").toLowerCase();
      let score = 0;
      if (/^(ok|okay)$/i.test(label)) score += 100;
      if (/continue|proceed|got it|next stage|next/i.test(label)) score += 90;
      if (/primary|success/i.test(cls)) score += 40;
      if (/ok|continue|next/i.test(bid)) score += 30;
      if (/close|dismiss|cancel/i.test(`${label} ${cls} ${bid}`)) score += 10;
      if (el.disabled) score -= 100;
      return score;
    };
    buttons.sort((a, b) => rank(b) - rank(a));
    const btn = buttons.find((b) => rank(b) > 0);
    if (!btn) {
      return {
        ok: false,
        dismissed: false,
        reason: "stage modal has no dismiss button",
        text,
        fullText,
        kind,
        id,
        title,
      };
    }
    try {
      btn.focus?.();
      btn.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, view: window })
      );
      btn.click();
    } catch {
      try {
        btn.click();
      } catch (err) {
        return {
          ok: false,
          dismissed: false,
          reason: String(err?.message || err),
          text,
          fullText,
          kind,
          id,
          title,
        };
      }
    }
    return {
      ok: true,
      dismissed: true,
      kind,
      id,
      title,
      text,
      fullText,
      button: textOf(btn).slice(0, 40),
    };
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
    const parsedCountdown = Boolean(min || sec) && /expires in/i.test(text || "");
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
    // null = timer text not parseable (do NOT treat as 0 / short-skip forever).
    let remainingMs = null;
    if (timeIsUp || expired) remainingMs = 0;
    else if (parsedCountdown) remainingMs = (minutes * 60 + seconds) * 1000;
    return {
      text,
      remainingMs,
      remainingKnown: remainingMs != null,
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
    const headerRow = textOf(
      document.querySelector(".card-body > .d-flex, .navbar + .container-fluid .d-flex")
    );
    const bodyHead = textOf(document.body).slice(0, 4000);
    const snippets = [headerStrong, headerRow, bodyHead].filter(Boolean);

    const stageInfo = (t) => {
      const trainStage = t.match(/Training\s+stage\s+(\d+)\s*\/\s*(\d+)/i);
      const examStage = t.match(/Exam\s+stage\s+(\d+)\s*\/\s*(\d+)/i);
      const stage = trainStage || examStage;
      const taskOf = t.match(/[—\-–]\s*task\s+(\d+)\s+of\s+(\d+)/i);
      return {
        trainingStage: trainStage ? Number(trainStage[1]) : null,
        trainingStages: trainStage ? Number(trainStage[2]) : null,
        examStage: examStage ? Number(examStage[1]) : null,
        examStages: examStage ? Number(examStage[2]) : null,
        stageTask: taskOf ? Number(taskOf[1]) : null,
        stageTotal: taskOf ? Number(taskOf[2]) : null,
        stageKind: trainStage ? "training" : examStage ? "exam" : null,
      };
    };

    // Completed count and "Training stage 1/12 — task 1 of 1" sit in sibling header nodes.
    const stageFromSnippets = (list, primary) => {
      const primaryInfo = stageInfo(primary);
      if (primaryInfo.stageKind) return primaryInfo;
      for (const snippet of list) {
        const info = stageInfo(snippet);
        if (info.stageKind) return info;
      }
      return primaryInfo;
    };

    // Paid HIT: "Tasks Completed in this HIT: 1/20"
    for (const t of snippets) {
      const m = t.match(/Tasks\s+Completed\s+in\s+this\s+HIT:\s*(\d+)\s*\/\s*(\d+)/i);
      if (m) {
        const completed = Number(m[1]);
        const total = Number(m[2]);
        return {
          current: Math.min(total, completed + 1),
          total,
          completed,
          phase: "hit",
          useAsMaxTasks: true,
          source: "hit-completed",
          headerText: headerStrong || m[0],
        };
      }
    }

    // Overall batch from site header, e.g.:
    // "You have completed 16/40 training tasks"
    // "You have completed 5/30 exam tasks"
    for (const t of snippets) {
      const m = t.match(
        /You have completed\s+(\d+)\s*\/\s*(\d+)\s+(training|exam)\s+tasks/i
      );
      if (m) {
        const completed = Number(m[1]);
        const total = Number(m[2]);
        const phase = m[3].toLowerCase() === "exam" ? "exam" : "training";
        const extra = stageFromSnippets(snippets, t);
        return {
          current: Math.min(total, completed + 1),
          total,
          completed,
          phase,
          training: phase === "training",
          exam: phase === "exam",
          useAsMaxTasks: true,
          source: phase === "exam" ? "sbs-exam-completed" : "sbs-training-completed",
          ...extra,
          headerText: headerStrong || m[0],
        };
      }
    }

    // Fallback overall: "You have completed 3/30 tasks" (no training/exam word)
    for (const t of snippets) {
      const m = t.match(/You have completed\s+(\d+)\s*\/\s*(\d+)\s+tasks\b/i);
      if (m) {
        const completed = Number(m[1]);
        const total = Number(m[2]);
        const extra = stageFromSnippets(snippets, t);
        const phase =
          extra.stageKind ||
          (/exam/i.test(t) ? "exam" : /train/i.test(t) ? "training" : "batch");
        return {
          current: Math.min(total, completed + 1),
          total,
          completed,
          phase,
          training: phase === "training",
          exam: phase === "exam",
          useAsMaxTasks: true,
          source: "sbs-completed",
          ...extra,
          headerText: headerStrong || m[0],
        };
      }
    }

    // Stage-local only: "Training/Exam stage … — task 2 of 5."
    // Do NOT treat stage total (5) as the run length (that is 40/30/20 from overall).
    for (const t of snippets) {
      const extra = stageInfo(t);
      if (extra.stageKind && extra.stageTask != null && extra.stageTotal != null) {
        return {
          current: extra.stageTask,
          // Keep null overall total so syncMaxTasks does not adopt stage size.
          total: null,
          completed: Math.max(0, extra.stageTask - 1),
          phase: extra.stageKind,
          training: extra.stageKind === "training",
          exam: extra.stageKind === "exam",
          useAsMaxTasks: false,
          source: extra.stageKind === "exam" ? "sbs-exam-stage" : "sbs-training-stage",
          ...extra,
          headerText: (headerStrong || headerRow || "").slice(0, 120),
        };
      }
    }

    for (const t of snippets) {
      const m = t.match(/Task\s*#?\s*(\d+)\s*(?:of|\/)\s*(\d+)/i);
      if (m) {
        const current = Number(m[1]);
        const total = Number(m[2]);
        // Ambiguous local counter — only use as max when it looks like a full HIT (≥10).
        const useAsMaxTasks = total >= 10;
        return {
          current,
          total: useAsMaxTasks ? total : null,
          completed: Math.max(0, current - 1),
          phase: "unknown",
          useAsMaxTasks,
          source: "task-of",
          headerText: headerStrong || m[0],
        };
      }
    }

    return {
      current: null,
      total: null,
      completed: null,
      phase: "unknown",
      useAsMaxTasks: false,
      source: "unknown",
      headerText: headerStrong || "",
    };
  }

  function isTrainingPage() {
    const progress = detectTaskProgress();
    if (progress?.phase === "training" || progress?.training) return true;
    const head = textOf(document.body).slice(0, 4000);
    return (
      /You have completed\s+\d+\s*\/\s*\d+\s+training tasks/i.test(head) ||
      /Training stage\s+\d+\s*\/\s*\d+/i.test(head)
    );
  }

  function isExamPage() {
    const progress = detectTaskProgress();
    if (progress?.phase === "exam" || progress?.exam) return true;
    const head = textOf(document.body).slice(0, 4000);
    return (
      /You have completed\s+\d+\s*\/\s*\d+\s+exam tasks/i.test(head) ||
      /Exam stage\s+\d+\s*\/\s*\d+/i.test(head)
    );
  }

  function cleanAlertText(el) {
    if (!el) return "";
    const clone = el.cloneNode(true);
    clone.querySelectorAll("button.btn-close, .btn-close").forEach((b) => b.remove());
    return textOf(clone).replace(/\s+/g, " ").trim();
  }

  /**
   * Training / ground-truth feedback after submit.
   * Correct: alert-success "You are right!…" + #nextTaskBtn
   * Wrong: alert-danger "Please take another look:…" — same sample must be retried
   */
  function parseSuggestedChoiceFromFeedback(blob) {
    if (!blob) return null;
    // "Image 2 is the correct winner because…"
    const winner =
      blob.match(/\bimage\s*([12])\s+is\s+the\s+correct\s+winner\b/i) ||
      blob.match(/\bcorrect\s+winner\b[^\n.]{0,60}\bimage\s*([12])\b/i) ||
      blob.match(/\bimage\s*([12])\s+is\s+(?:the\s+)?(?:correct|better|right)\b/i) ||
      blob.match(/\b(?:choose|select|pick)\s+image\s*([12])\b/i) ||
      blob.match(/\bcorrect(?:\s+answer)?(?:\s+is)?\s*image\s*([12])\b/i) ||
      blob.match(/\bimage\s*([12])\s+wins\b/i);
    if (!winner) return null;
    return winner[1] === "2" ? "B" : "A";
  }

  function readTrainingFeedback() {
    const nextBtn = document.querySelector(SELECTORS.nextTask);
    const nextVisible = Boolean(
      nextBtn &&
        getComputedStyle(nextBtn).display !== "none" &&
        getComputedStyle(nextBtn).visibility !== "hidden"
    );

    const candidates = [
      ...document.querySelectorAll(
        '.alert[data-wiki-hints-panel], .alert[role="alert"], .alert-success, .alert-danger, .alert-warning, .alert-info'
      ),
    ].filter((el) => !el.closest(".modal"));

    let kind = "none";
    let text = "";
    let alertClass = "";

    for (const el of candidates) {
      const t = cleanAlertText(el);
      if (!t || t.length < 10) continue;
      // Ignore giant instruction copy accidentally classed as alert
      if (t.length > 4000) continue;

      const cls = el.className || "";
      if (/you are right/i.test(t) || (/^right[!]/i.test(t) && /alert-success/i.test(cls))) {
        kind = "correct";
        text = t;
        alertClass = cls;
        break;
      }
      if (
        /alert-danger|alert-warning/i.test(cls) ||
        /please take another look/i.test(t) ||
        /\bcorrect\s+winner\b/i.test(t) ||
        /\b(incorrect|not right|wrong answer|try again|unfortunately|should have chosen|please (?:re-?try|choose)|hint:)/i.test(
          t
        )
      ) {
        kind = "wrong";
        text = t;
        alertClass = cls;
        break;
      }
      if (/alert-success/i.test(cls) && /\b(right|correct|good job|well done)\b/i.test(t)) {
        kind = "correct";
        text = t;
        alertClass = cls;
        break;
      }
      // Generic visible post-submit hint panel
      if (!text && /alert-/i.test(cls)) {
        text = t;
        alertClass = cls;
        if (/alert-success/i.test(cls)) kind = "correct";
        else if (/alert-danger|alert-warning/i.test(cls)) kind = "wrong";
        else kind = "info";
      }
    }

    if (kind === "none" && nextVisible) {
      kind = "correct";
    }

    const suggestedChoice = parseSuggestedChoiceFromFeedback(text);

    return {
      ok: true,
      kind,
      text,
      alertClass,
      hasNextTask: nextVisible,
      nextHref: nextBtn?.getAttribute("href") || null,
      training: isTrainingPage(),
      suggestedChoice,
      fingerprint: taskFingerprint(),
    };
  }

  async function waitForTrainingFeedback({
    previousFingerprint = null,
    previousFeedbackText = null,
    timeoutMs = 60000,
    pollMs = 500,
  } = {}) {
    const start = Date.now();
    const prevText = (previousFeedbackText || "").trim();
    while (Date.now() - start < timeoutMs) {
      const fb = readTrainingFeedback();
      if (fb.kind === "correct" || fb.kind === "wrong" || fb.hasNextTask) {
        // After a retry submit, ignore the stale wrong banner until it changes.
        if (
          prevText &&
          fb.text &&
          fb.text.trim() === prevText &&
          fb.kind === "wrong"
        ) {
          await sleep(pollMs);
          continue;
        }
        return { ...fb, waitedMs: Date.now() - start };
      }
      const fp = taskFingerprint();
      // Production path: task already advanced with no training alert.
      // Never treat fingerprint change alone as "done" while training/exam UI is
      // present — the site often preloads the next sample under the banner,
      // which used to make the extension paste that task into ChatGPT early
      // and mis-file history under Live.
      const stillTrainExam = isTrainingPage() || isExamPage();
      if (
        previousFingerprint &&
        fp &&
        fp !== previousFingerprint &&
        !fb.training &&
        !stillTrainExam &&
        fb.kind === "none" &&
        !fb.hasNextTask &&
        !document.querySelector(SELECTORS.nextTask)
      ) {
        return {
          ok: true,
          kind: "advanced",
          text: "",
          training: false,
          hasNextTask: false,
          fingerprint: fp,
          waitedMs: Date.now() - start,
        };
      }
      if (isExpirationModalVisible()) {
        return {
          ok: true,
          kind: "expired",
          text: "",
          training: isTrainingPage(),
          hasNextTask: false,
          waitedMs: Date.now() - start,
        };
      }
      // Stage-update modal: content script cannot paste to ChatGPT; report via
      // PAGE_STATUS and let the service worker paste + dismiss.
      // Keep waiting so the SW poll can handle it.
      // Still on training UI with no alert yet — keep waiting (do not advance).
      // Fingerprint may already show the next sample under the banner; ignore that.
      await sleep(pollMs);
    }
    return {
      ok: false,
      kind: "none",
      reason: "timeout waiting for training feedback",
      training: isTrainingPage(),
      hasNextTask: Boolean(document.querySelector(SELECTORS.nextTask)),
      text: readTrainingFeedback().text || "",
      waitedMs: Date.now() - start,
    };
  }

  function clickNextTask() {
    const btn =
      document.querySelector(SELECTORS.nextTask) ||
      [...document.querySelectorAll("a.btn, button.btn")].find((el) =>
        /to the next task/i.test(textOf(el))
      );
    if (!btn) return { ok: false, reason: "To the next task button not found" };

    const href = btn.getAttribute?.("href") || btn.href || null;
    try {
      btn.focus?.();
      btn.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, view: window })
      );
      btn.click();
    } catch {
      try {
        btn.click();
      } catch (err) {
        if (href) {
          location.href = href;
          return { ok: true, via: "location", href };
        }
        return { ok: false, reason: String(err?.message || err) };
      }
    }
    return { ok: true, clicked: true, href };
  }

  function getPageStatus() {
    const annotation = isAnnotationPage();
    const kind = detectTaskKind();
    const timer = getTimerInfo();
    const progress = detectTaskProgress();
    const { imgA, imgB } = getGeneratedImageElements();
    const feedback = readTrainingFeedback();
    const training = isTrainingPage();
    const exam = isExamPage();
    const stageModal = findStageUpdateModal();
    return {
      ok: true,
      isAnnotationPage: annotation,
      taskKind: kind,
      url: location.href,
      title: document.title,
      expired: Boolean(timer.expired),
      modalVisible: Boolean(timer.modalVisible),
      timerText: timer.text || "",
      remainingMs: timer.remainingMs || 0,
      remainingKnown: timer.remainingKnown !== false,
      progress,
      training,
      exam,
      phase: progress?.phase || (training ? "training" : exam ? "exam" : "unknown"),
      feedback,
      fingerprint: annotation ? taskFingerprint() : null,
      taskNumber: annotation ? readTaskNumber() : "",
      imagesPresent: Boolean(imgA && imgB),
      imagesLoaded: Boolean(imgReady(imgA) && imgReady(imgB)),
      referenceCount: collectReferenceImageUrls().length,
      prompt: annotation ? textOf(getPromptElement()) : "",
      promptPreview: annotation ? textOf(getPromptElement()).slice(0, 160) : "",
      stageModal: Boolean(stageModal),
      stageModalKind: stageModal?.kind || null,
      stageModalId: stageModal?.id || null,
      stageModalTitle: stageModal?.title || null,
      // Full body for ChatGPT paste (preview alone was truncating stage guidance).
      stageModalText: stageModal?.fullText || stageModal?.text || null,
      instructionGate: isInstructionGate(),
    };
  }

  function acceptInstructions() {
    const form = document.querySelector('form[action*="accept_instruction"]');
    if (!form) return { ok: false, reason: "instruction form not found" };
    const btn = form.querySelector('button[type="submit"], input[type="submit"]');
    if (!btn) return { ok: false, reason: "accept button not found" };
    try {
      const scroller = document.scrollingElement || document.documentElement;
      scroller.scrollTop = scroller.scrollHeight;
    } catch {
      // ignore
    }
    btn.click();
    return { ok: true, clicked: true };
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
            taskKind: detectTaskKind(),
            url: location.href,
            build: BUILD,
          };
        case "ANNOTATION_PAGE_STATUS":
          return { ...getPageStatus(), build: BUILD };
        case "ANNOTATION_ACCEPT_INSTRUCTIONS":
          return acceptInstructions();
        case "ANNOTATION_EXTRACT":
          return extractTask();
        case "ANNOTATION_CAPTURE_VISUAL":
          return captureVisualTask();
        case "ANNOTATION_WAIT_IMAGES":
          return waitForImagesLoaded(payload || {});
        case "ANNOTATION_SELECT":
          return clickPanel(
            payload?.choice === "B" ? "B" : "A",
            payload?.expectedFingerprint
          );
        case "ANNOTATION_SUBMIT":
          return submitSelection(payload?.expectedFingerprint);
        case "ANNOTATION_FEEDBACK":
          return readTrainingFeedback();
        case "ANNOTATION_WAIT_FEEDBACK":
          return waitForTrainingFeedback(payload || {});
        case "ANNOTATION_NEXT_TASK":
          return clickNextTask();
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
        case "ANNOTATION_DISMISS_STAGE_MODAL":
          return dismissStageUpdateModal();
        case "ANNOTATION_WAIT_NEXT":
          return waitUntilTaskChanges(payload?.fingerprint, payload?.timeoutMs);
        case "ANNOTATION_HIT_STATUS":
          return detectHitComplete();
        case "ANNOTATION_FINGERPRINT":
          return { ok: true, fingerprint: taskFingerprint(), isAnnotationPage: isAnnotationPage() };
        case "ANNOTATION_EXPORT_IMAGES":
          return exportTaskImages();
        case "ANNOTATION_LIST_IMAGES":
          return listTaskImagesMeta();
        case "ANNOTATION_EXPORT_IMAGE":
          return exportTaskImageAt(Number(payload?.index));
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
