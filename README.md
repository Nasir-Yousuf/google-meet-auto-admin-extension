<div align="center">
  <img src="icons/icon128.png" alt="Meet Auto Admit logo" width="84" height="84" />

  <h1>Meet Auto Admit</h1>
  <p>
    Automatically admit waiting participants into your Google Meet classes —<br />
    privacy-first, zero dependencies, and 100% local in your browser.
  </p>

  <p>
    <img src="https://img.shields.io/badge/Manifest-V3-4F46E5?style=flat-square" alt="Manifest V3" />
    <img src="https://img.shields.io/badge/Version-1.2.1-16A34A?style=flat-square" alt="Version 1.2.1" />
    <img src="https://img.shields.io/badge/Chrome-102%2B-4285F4?style=flat-square" alt="Chrome 102+" />
    <img src="https://img.shields.io/badge/Dependencies-0-64748B?style=flat-square" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/Privacy-Local%20Only-15803D?style=flat-square" alt="Local Only" />
  </p>
</div>

---

## Overview

When teaching online classes on Google Meet, late-arriving students often have to wait while the host manually clicks **Admit** or **Admit all**. **Meet Auto Admit** is a lightweight Manifest V3 Chrome extension that watches your active Google Meet host tab and handles admission prompts automatically so you can stay focused on teaching.

- Accepts everyone who requests to join — no allowlists or manual filtering.
- Prefers **Admit all** when multiple participants are waiting, opens collapsed **View all** prompts when enabled, and falls back to admitting participants one at a time.
- Stores **zero participant names**, uses **no external APIs or analytics**, and keeps every setting and count locally on your machine.

---

## Screenshots

> Preview screenshots rendered from `popup.html` using sample data in headless Chrome.

<table>
  <tr>
    <th align="center">Overview (Light)</th>
    <th align="center">Overview (Dark)</th>
    <th align="center">Settings (Dark)</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/popup-light.png" alt="Meet Auto Admit popup light mode" width="260" /></td>
    <td align="center"><img src="docs/popup-dark.png" alt="Meet Auto Admit popup dark mode" width="260" /></td>
    <td align="center"><img src="docs/popup-settings.png" alt="Meet Auto Admit settings view" width="260" /></td>
  </tr>
</table>

---

## Features

- **Automatic admission** — detects and clicks **Admit all**, individual **Admit**, and contextual **View all** / **Show all** prompts.
- **Background & screen-sharing support** — bypasses Chrome background-tab timer throttling via `queueMicrotask` + immediate clicks when `document.hidden` is true, relaxes frozen `opacity: 0` fade-in checks in hidden tabs, observes `aria-label`/`data-badge` changes on the **People** button, and auto-opens the collapsed **People** panel when someone knocks.
- **Keep People panel open** — optional toggle that keeps Google Meet's **People** drawer open so waiting students are always rendered immediately even when you are working in another window or presenting.
- **Conservative matching engine** — verifies buttons belong to the participant admission interface, supports `aria-label`, `aria-labelledby`, `title`, `data-tooltip`, Material Icons / `google-symbols` ligature stripping, and rejects disabled, hidden, chat, or unrelated buttons.
- **Serialized action runner** — processes one admission action at a time with configurable delays, cooldowns, and immediate timer cancellation when paused.
- **Honest status tracking** — tracks **Actions performed** (clicks executed) separately from **Confirmed** (join prompt cleared from the DOM after clicking).
- **Race-free multi-tab architecture** — the Manifest V3 service worker serializes all writes to `chrome.storage.local` and `chrome.storage.session` so multiple Meet tabs never lose counts or double-count.
- **Light, Dark, and System themes** — modern minimalist popup, sleek Shadow DOM toast notifications, and a local `help.html` guide.
- **Custom language labels** — add comma-separated button text for non-English Google Meet interfaces (e.g., Bangla, Hindi, Spanish, French, Portuguese) directly in Settings with validation feedback.
- **UI-change warnings & friendly errors** — detects visible join prompts without a recognized button and surfaces calm status notices instead of failing silently.
- **Privacy by design** — participant names are never extracted, logged, or shown in notifications. Legacy v1.0.0 data is migrated cleanly on upgrade.

---

## Architecture

```mermaid
flowchart LR
    Popup["popup.html / popup.js\n(Overview & Settings UI)"] -->|Validated runtime messages| SW["background.js\n(MV3 Service Worker Coordinator)"]
    Content["content.js + matcher.js\n(DOM Observer & Serialized Runner)"] -->|Action, confirmation & tab state| SW
    SW -->|Serialized atomic writes| Local[("chrome.storage.local\nSettings, totals & activity")]
    SW -->|Trusted-context session state| Session[("chrome.storage.session\nPer-tab & session counts")]
    Local -->|onChanged sync| Popup
    Local -->|onChanged sync| Content
    Session -->|onChanged sync| Popup
    Shared["shared.js\n(Defaults, schemas & validators)"] -.-> SW
    Shared -.-> Content
    Shared -.-> Popup
```

---

## Installation (Chrome / Edge / Brave)

1. Clone or download this repository:
   ```bash
   git clone https://github.com/Nasir-Yousuf/google-meet-auto-admin-extension.git
   ```
2. Open `chrome://extensions` in Chrome (or `edge://extensions` / `brave://extensions`).
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked**.
5. Select the repository folder (`google-meet-auto-admin-extension` / `D:\google-meet-auto-accept`).
6. Pin **Meet Auto Admit** from the extensions puzzle icon in your toolbar.

### Updating / Reloading after changes

1. Open `chrome://extensions`.
2. Click the **Reload** icon on the **Meet Auto Admit** card.
3. Refresh any already-open Google Meet tabs so the updated content script attaches cleanly.

---

## Usage

1. Start or join your Google Meet class as the **host** (or co-host).
2. Check that the toolbar badge shows green **`ON`** and the popup reads **`In Google Meet`**.
3. Share your Meet link with students — as they click to join, Meet Auto Admit accepts them automatically.
4. Keep the host Meet tab open during class (it can run in the background, though Chrome may sleep discarded tabs).
5. Pause anytime by toggling the main switch **`OFF`** (badge turns gray **`OFF`**) for private meetings.

> **Built-in Google Meet tip:** If your Google account displays **Host controls (lock/shield icon) → Meeting access → Open**, setting it to **Open** lets anyone with the link enter directly without knocking at all. Meet Auto Admit is especially useful on accounts or instant meetings where **Open** access isn't available or enabled.

---

## Settings Reference

| Setting | Default | Description |
|---|---|---|
| **Auto-Admit** | `ON` | Enables or immediately pauses all scanning and cancels queued clicks. |
| **Admission delay** | `Fast (0.4 s)` | Wait time before clicking (`0 ms`, `0.4 s`, `1 s`, `2 s`). |
| **Auto-open waiting list** | `ON` | Opens collapsed **View all** / **Show all** prompts and clicks the collapsed **People** button when a waiting badge or live join announcement appears. |
| **Keep People panel open** | `OFF` | Keeps Google Meet's **People** drawer open while hosting (recommended when presenting or working in another window). |
| **Toast notifications** | `ON` | Displays a subtle, privacy-safe corner toast inside Meet on admission actions. |
| **Appearance** | `Auto` | Follows OS preference (`Auto`), or pins `Light` / `Dark` theme. |
| **Custom language labels** | Default (English) | Extra comma-separated labels for **Admit**, **Admit all**, and **View all**. |
| **Reset counters / Clear log** | — | Two-step inline confirmation for resetting session count, total count, or activity log. |

---

## Permissions & Privacy

Meet Auto Admit requests only the minimum permissions required:

| Permission / Scope | Why it is needed |
|---|---|
| `storage` | Persists settings, totals, and privacy-safe activity logs locally (`chrome.storage.local`) and tracks current-session state (`chrome.storage.session`). |
| `activeTab` | Displays whether the tab you opened the popup on is a Google Meet room. |
| `alarms` | Sends a lightweight periodic wake-up ping (`SCAN_NOW`) to active Meet tabs if Chrome throttles background timers. |
| `https://meet.google.com/*` | Content script host match so automation only runs on Google Meet. |

**Privacy guarantees:**
- No participant names, email addresses, or meeting URLs are stored in logs.
- No remote JavaScript, external network calls, analytics, or tracking.
- All incoming runtime messages validate `sender.id` and payload schemas strictly.

---

## Testing

The project includes a zero-dependency automated test suite built with Node's native `node:test` runner (requires Node.js 18+; verified on Node `v24.21.0`).

```bash
node --test tests/*.test.js
```

What the **28 automated tests** cover:
- **`tests/shared.test.js`** — defaults, settings/label sanitization, validation warnings, v1.0.0 migration, name stripping, message validation, `isMeetingPath`, and friendly error mapping.
- **`tests/matcher.test.js`** — single **Admit**, **Admit all** priority & batch counting, Material Icons / `google-symbols` ligature stripping, `title` / `data-tooltip` / `aria-labelledby`, contextual **View all**, large waiting lists, custom non-English labels, false-positive rejection, stray button rejection, and unrecognized join-prompt detection.
- **`tests/content.test.js`** — serialized single-action execution, prompt-cleared confirmation vs. `ACTION_STILL_VISIBLE`, immediate cancellation on pause, `MutationObserver` dynamic DOM insertion, UI-change warnings, and graceful shutdown on extension reload (`Extension context invalidated`).
- **`tests/integration.test.js`** — v1.0.0 storage migration, multi-tab concurrent writes with zero lost updates, duplicate `actionId` / confirmation prevention, service worker restart persistence, unauthorized sender rejection, storage error propagation, counter resets, activity clearing, and closed-tab cleanup.

> **Live Google Meet note:** Automated tests verify logic, message routing, DOM mocking, and headless Chrome popup rendering. Live end-to-end testing in a signed-in Google Meet call with a second participant account should be performed manually after loading unpacked.

---

## Troubleshooting

- **Not triggering when Chrome is minimized / out of Chrome / screen sharing:**
  1. Turn on **Keep People panel open** in Quick Settings.
  2. Avoid minimizing the Chrome window hosting Meet (keep it open behind another window), because Chrome's **Native Window Occlusion** pauses rendering in minimized windows.
  3. If you must minimize Chrome, close Chrome and append `--disable-backgrounding-occluded-windows` to the end of your Chrome shortcut's **Target** field (Windows: Right-click Chrome shortcut → Properties → Target).
  4. Pin the Meet tab and add `meet.google.com` to **Always keep these sites active** under `chrome://settings/performance`. Note that extensions run per Chrome profile — install it in the profile hosting the Meet call.
- **Extension does not click Admit:** Confirm you are the meeting host/co-host, the badge is green **`ON`**, and the popup says **`In Google Meet`**. Refresh the Meet tab after reloading the extension.
- **“Check UI” status warning:** A join prompt appeared without a recognized button. If Meet is set to a non-English language, add matching button text under **Settings → Custom language labels**.
- **“Extension was updated” message:** Reload the open Google Meet tab so the fresh content script connects to the service worker.
- **Popup shows storage error:** Check Chrome disk/storage availability or clear activity history in **Settings**.

---

## Project Structure

```text
├── manifest.json          # Manifest V3 configuration (v1.1.0)
├── shared.js              # Defaults, schemas, validation, and shared helpers
├── matcher.js             # Conservative Google Meet admission button matcher
├── background.js          # MV3 service worker (atomic storage coordinator & badge sync)
├── content.js             # DOM observer, serialized runner, confirmation & themed toast
├── popup.html / .css / .js # Redesigned Overview & Settings popup (Light/Dark/Auto)
├── help.html / .css       # Local documentation & troubleshooting page
├── icons/                 # Brand icons (16, 48, 128 px)
├── docs/                  # Popup screenshots for documentation
└── tests/                 # Zero-dependency Node unit & integration tests
```

---

## Known Limitations

- **Google Meet UI changes:** Google Meet updates its DOM and labels periodically; future changes may require updating matching patterns or custom labels.
- **Client-side confirmation only:** Google Meet does not expose server-side join receipts to extensions. **Confirmed** indicates that the join button/prompt disappeared from the page after clicking.
- **Host browser must remain open:** Automation runs locally inside the host's open Chrome tab and does not bypass Google Meet account permissions or host controls.
