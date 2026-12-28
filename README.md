<div align="center">
  <img src="icons/icon128.png" alt="Meet Auto Admit logo" width="84" height="84" />

  <h1>Meet Auto Admit</h1>
  <p>
    Automatically admit waiting participants into your Google Meet classes —<br />
    background-resilient, multi-tab aware, privacy-first, and 100% local in your browser.
  </p>

  <p>
    <img src="https://img.shields.io/badge/Manifest-V3-4F46E5?style=flat-square" alt="Manifest V3" />
    <img src="https://img.shields.io/badge/Version-1.3.0-16A34A?style=flat-square" alt="Version 1.3.0" />
    <img src="https://img.shields.io/badge/Chrome-102%2B-4285F4?style=flat-square" alt="Chrome 102+" />
    <img src="https://img.shields.io/badge/Dependencies-0-64748B?style=flat-square" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/Privacy-Local%20Only-15803D?style=flat-square" alt="Local Only" />
  </p>
</div>

---

## Overview

**Meet Auto Admit** is a lightweight Manifest V3 Chrome extension that monitors open Google Meet host tabs independently — even when you switch tabs, work in VS Code or another desktop app, or run multiple Meet sessions at once.

- **Independent per-tab control**: Tab A = ON, Tab B = ON, Tab C = OFF.
- **Event-driven MV3 architecture**: no service worker keep-alive hacks, no aggressive polling, and full recovery across service worker restarts.
- **Background-resilient DOM monitoring**: observes `childList`, `characterData`, and visibility/state attributes (`hidden`, `aria-hidden`, `disabled`, `class`, `style`, `aria-label`, `aria-expanded`, `data-badge`, `data-tooltip`, etc.), recovers detached observers, prevents duplicate observers/clicks, and avoids queued-action deadlocks on foreground-to-background transitions.
- **Live diagnostics & timestamped log**: inspect connection status, observer status, last DOM observation, last admission action, background tab state, and last error — strictly without logging participant names, emails, or meeting URLs.

---

## Architecture

```mermaid
flowchart LR
    Popup["popup.html / popup.js\n(Per-tab controls & Diagnostics)"] -->|Validated messages| SW["background.js\n(Event-driven MV3 Coordinator)"]
    Content["content.js + matcher.js\n(Idempotent per-tab observer)"] -->|REGISTER_TAB / actions / diag| SW
    SW -->|SYNC_TAB_STATE / PING_CONTENT| Content
    SW -.->|Recovery only if missing| Script["chrome.scripting.executeScript\n(meet.google.com only)"]
    SW -->|Serialized atomic writes| Local[("chrome.storage.local\nDefaults, totals & activity")]
    SW -->|Session & per-tab state| Session[("chrome.storage.session\nPer-tab overrides & diagLog")]
    Shared["shared.js\n(Schemas & validators)"] -.-> SW
    Shared -.-> Content
    Shared -.-> Popup
```

- **No keep-alive hacks**: `chrome.alarms` runs at `periodInMinutes: 1` (Chrome 102+ compatible) strictly to prune stale tabs and check disconnected Meet tabs.
- **Self-sufficient content script**: DOM observation, click execution, confirmation checking, and `freeze`/`resume`/`pageshow` recovery run directly inside each Meet tab without requiring the service worker or popup to stay active.

---

## Installation (Chrome / Edge / Brave)

1. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked** and select `D:\google-meet-auto-accept`.
4. Pin **Meet Auto Admit** from the extensions menu.

### Reloading after updates

1. Click **Reload** on **Meet Auto Admit** in `chrome://extensions`.
2. Open Meet tabs are reconciled automatically on install/update; you can also click **Check / recover** in **Settings → Background diagnostics**.

---

## Permissions & Privacy

| Permission / Scope | Why it is needed |
|---|---|
| `storage` | Persists settings, totals, and privacy-safe activity (`local`) plus per-tab state and diagnostic log (`session`). |
| `activeTab` | Displays whether the active popup tab is a Google Meet room. |
| `alarms` | Low-frequency 1-minute reconciliation check for stale or disconnected Meet tabs (no keep-alive loop). |
| `scripting` + `host_permissions: https://meet.google.com/*` | Strictly scoped to Google Meet so already-open or restored Meet tabs recover cleanly — intentionally avoids broad `tabs` or `webNavigation` history permissions. |

**Privacy guarantees:** zero participant names, emails, or meeting URLs in storage or diagnostic logs; zero remote code, external servers, or analytics.

---

## Known Platform Limitations

| Situation | Behavior & Limitation |
|---|---|
| Active Meet tab | Works normally (honors configured `delayMs`). |
| Another Chrome tab active | Continues working via unthrottled `MutationObserver` microtasks (`delay = 0` in background or unfocused windows to avoid `setTimeout` throttling stalls). |
| VS Code / another desktop app active | Continues working while unfrozen using the background execution path (`delay = 0`, fade-in tolerance). **Keep People panel open** defaults to ON for new installs so Meet renders waiting entries in the drawer immediately (existing saved preferences are preserved). |
| Chrome minimized | Works where Chrome permits. On Windows, Native Window Occlusion pauses `requestAnimationFrame`/paint and may cause Meet itself to delay rendering floating prompts until un-occluded. Keep the window behind another app, or launch Chrome with `--disable-backgrounding-occluded-windows`. |
| Multiple Meet tabs | Independent per-tab ON/OFF state, stats, and toolbar badges. Closing one tab does not affect others. |
| Frozen / discarded tab (Memory Saver) | Chrome halts all renderer JS inside frozen/discarded tabs. Add `meet.google.com` to **Always keep these sites active** (`chrome://settings/performance`). Meet Auto Admit detects discarding and recovers automatically when restored. |
| Screen locked / computer sleeps | Operation is not guaranteed while locked or sleeping; resumes safely on wake (`resume` / `pageshow` / `onActivated`). |
| Chrome closed | Stops, as expected. |

---

## Testing

### Automated Tests (Simulated Node Suite)

Requires Node.js 18+ (zero external dependencies):

```bash
node --test tests/*.test.js
node --check shared.js && node --check matcher.js && node --check background.js && node --check content.js && node --check popup.js
```

### Repeatable Real-World Google Meet Testing Checklist

1. **Test 1 — Active tab**: Open a Meet call as host, enable Auto Admit, request to join from a second account. Verify admission and diagnostic log entries (`Meet tab detected`, `Content script connected`, `DOM observer initialized`, `Waiting participant detected`, `Admission action performed`).
2. **Test 2 — Different Chrome tab**: Keep Meet open (enable **Keep People panel open** recommended), switch to YouTube or another website, request to join from the second account. Verify admission without returning to Meet.
3. **Test 3 — Different desktop application**: Switch focus to VS Code (or another app), request to join. Verify admission.
4. **Test 4 — Minimized Chrome**: Minimize Chrome hosting Meet, request to join. Verify admission and check **Background tab status** in Diagnostics. If Meet itself delays rendering due to Native Window Occlusion, compare with un-minimized behind another window or `--disable-backgrounding-occluded-windows`.
5. **Test 5 — Multiple Meet tabs**: Open two or three Meet sessions. Turn A = ON, B = ON, C = OFF via the **Active Meet tabs** card. Switch to another app, request to join A, B, and C. Confirm A and B admit independently, C does nothing, and closing A does not affect B or C.
6. **Test 6 — Disable while away**: Enable A, switch to another tab, toggle A OFF from the popup's **Active Meet tabs** list, request to join A. Confirm zero clicks occur.
7. **Test 7 — Tab recovery**: Visit `chrome://discards`, click **Discard** on the Meet tab (or freeze it), confirm Diagnostics reports **Discarded**, then activate/restore the Meet tab. Verify automatic recovery without duplicate observers or duplicate clicks.
8. **Test 8 — Browser restart**: Restart Chrome, reopen Meet. Verify persisted global settings (`delayMs`, `theme`, `customLabels`, `keepPeoplePanelOpen`, default `enabled`) restore accurately. Note: per-tab overrides in `chrome.storage.session` intentionally reset on browser restart because tab IDs are ephemeral across sessions.

---

## Project Structure

```text
├── manifest.json           # Manifest V3 configuration (v1.3.0)
├── shared.js               # Defaults, schemas, message validators, diagnostics helpers
├── matcher.js              # Conservative Google Meet admission button & panel matcher
├── background.js           # Event-driven MV3 coordinator & tab lifecycle/recovery manager
├── content.js              # Idempotent per-tab DOM observer & non-blocking action runner
├── popup.html / .css / .js # Overview, per-tab Meet list, Settings & live Diagnostics
├── help.html / .css        # Local help & platform limitations guide
├── icons/                  # Brand icons (16, 48, 128 px)
├── docs/                   # Popup screenshots
└── tests/                  # Zero-dependency Node unit & integration tests
```
