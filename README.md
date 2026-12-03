# Mindrift Annotation Assistant

Chrome extension (popup UI) that drives the annotation site workflow using an **existing chatgpt.com tab**.

## Modes

- **Step** (default): confirm after paste, after answer parse, after image select, and before submit. Retry available.
- **Half-auto**: runs through ChatGPT + selection, then asks before Submit.
- **Auto**: completes up to 20 tasks without confirmations (still stops on Extra Low wait / errors / HIT end).

## Workflow

1. Wait for generated images to load (10–30s poll).
2. Read prompt + reference images + Image A/B from the annotation page.
3. Paste into ChatGPT in order: **references → Image A → Image B**, then site prompt text.
4. Send chat, parse:

```text
Winner: Image A
Confidence: Low
```

5. If **Extra Low**: do not select; wait until the task expires / next pair appears.
6. Otherwise select Image A/B on the site and submit (per mode).
7. After **20** submitted tasks (or site leaves the task page): stop the extension and notify you. Website is not force-closed.

## Setup

1. Open Chrome → `chrome://extensions`
2. Enable **Developer mode**
3. **Load unpacked** → select this `extension` folder
4. Open the annotation task page
5. Open an existing **chatgpt.com** chat tab (composer visible)
6. Click the extension icon → choose mode → **Start**

## Notes

- The official ChatGPT **Side Panel** extension cannot be automated by another extension; this tool uses a normal **chatgpt.com** tab instead.
- If ChatGPT’s DOM changes, paste/send selectors in `content/chatgpt.js` may need updates.
- Keep the popup open during **Step** / **Half-auto** so Confirm / Retry stay available.
