# Mindrift Annotation Assistant

Chrome extension (**side panel** UI) that drives the annotation site workflow using an **existing chatgpt.com tab**.

## Modes

- **Step** (default): confirm after paste, after answer parse, after image select, and before submit. Retry available.
- **Half-auto**: runs through ChatGPT + selection, then asks before Submit.
- **Auto**: completes remaining tasks without confirmations (still stops on Extra Low wait / errors / HIT end).

## Task types

Switch in the side panel (also auto-detected from the open annotation page):

- **Prompt A/B** (`sr_metareranker…`): classic panels `#img-1` / `#img-2` + `selected_image` radios.
- **SBS response** (`sbs_editing_v3`): workbench with reference thumbs + **Image 1 is better** / **Image 2 is better** (`#pick0` / `#pick1`).
- **Visual Excellence** (`sbs_general_pr_metareranker…`): `.task-root` with `#prompt-display` (TRANSLATION + ORIGINAL) and radios `selected_image=image_1|image_2` on Generated image 1 and 2. Beauty and defects are decided before the prompt; the prompt can only confirm or overturn that winner. No tie. ChatGPT receives that rubric with each task. An instructions gate (“I have read the instructions…”) is accepted automatically.

## Image input

Side-panel switch (persisted):

- **Files** (default): capture/attach image bytes to ChatGPT (original quality; subject to ChatGPT upload limits).
- **Links**: capture images → rehost via **GitHub Raw** (`raw.githubusercontent.com` / `rio-15/mindrift-images`) → paste `Reference N` / `Image 1` / `Image 2` URLs + prompt into ChatGPT (built-in PAT).

## Workflow

1. On **Start**, check page status:
   - If **Task Expired** modal is open → click `#expirationModalOkBtn` (OK) → wait for the new task
   - Sync completed count from page when visible, or from the side panel “Already completed” field
2. Wait for generated images to load (10–30s poll).
3. Read prompt + reference images + Image A/B (or 1/2) from the annotation page.
4. Paste into ChatGPT in order: **references → Image A → Image B**, then site prompt text (**Files** = attachments, **Links** = URL lines). In **SBS response** mode, the paste ends with the evaluation-only instruction (do not generate/edit images).
5. Send chat, parse:

```text
Winner: Image A
Confidence: Low
```

(SBS pages also accept `Winner: Image 1` / `Image 2`.)

6. If **Extra Low** or **Tie**: do not select; wait until the task expires / next pair appears (auto-clicks OK).
7. Otherwise select the winning image on the site and submit (per mode).
8. **SBS training feedback**
   - Correct (`You are right!…`): paste feedback into ChatGPT, then click **To the next task!**
   - Wrong: paste feedback into ChatGPT, select the other image, resubmit (up to 3 retries)
9. Stop when the website’s reported batch is done (**20** HIT / **40** training / **30** exam — whatever the page header shows). Website is not force-closed.

## Setup

1. Open Chrome → `chrome://extensions`
2. Enable **Developer mode**
3. **Load unpacked** → select this `extension` folder
4. Open the annotation task page
5. Open an existing **chatgpt.com** chat tab (composer visible)
6. Click the extension icon → side panel opens → set **task type**, **Files/Links**, and mode → **Start**

## Notes

- The official ChatGPT Side Panel extension cannot be automated by another extension; this tool uses a normal **chatgpt.com** tab instead.
- Keep this side panel open during **Step** / **Half-auto** so Confirm / Retry stay available.
- If ChatGPT’s DOM changes, paste/send selectors in `content/chatgpt.js` may need updates.
