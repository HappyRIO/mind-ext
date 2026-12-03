# Mindrift Annotation Assistant

Chrome extension (**side panel** UI) that drives the annotation site workflow using an **existing chatgpt.com tab**.

## Modes

- **Step** (default): confirm after paste, after answer parse, after image select, and before submit. Retry available.
- **Half-auto**: runs through ChatGPT + selection, then asks before Submit.
- **Auto**: completes remaining tasks without confirmations (still stops on Extra Low wait / errors / HIT end).

## Workflow

1. On **Start**, check page status:
   - If **Task Expired** modal is open → click `#expirationModalOkBtn` (OK) → wait for the new task
   - Sync completed count from page when visible, or from the side panel “Already completed” field
2. Wait for generated images to load (10–30s poll).
3. Read prompt + reference images + Image A/B from the annotation page.
4. Paste into ChatGPT in order: **references → Image A → Image B**, then site prompt text.
5. Send chat, parse:

```text
Winner: Image A
Confidence: Low
```

6. If **Extra Low**: do not select; wait until the task expires / next pair appears (auto-clicks OK).
7. Otherwise select Image A/B on the site and submit (per mode).
8. After **20** completed tasks in the HIT (including manual ones): stop the extension and notify you. Website is not force-closed.

## Setup

1. Open Chrome → `chrome://extensions`
2. Enable **Developer mode**
3. **Load unpacked** → select this `extension` folder
4. Open the annotation task page
5. Open an existing **chatgpt.com** chat tab (composer visible)
6. Click the extension icon → side panel opens → set mode / completed count → **Start**

## Notes

- The official ChatGPT Side Panel extension cannot be automated by another extension; this tool uses a normal **chatgpt.com** tab instead.
- Keep this side panel open during **Step** / **Half-auto** so Confirm / Retry stay available.
- If ChatGPT’s DOM changes, paste/send selectors in `content/chatgpt.js` may need updates.
