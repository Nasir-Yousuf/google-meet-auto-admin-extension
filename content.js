(function () {
  'use strict';

  const shared = globalThis.MeetAutoAdmitShared;
  const matcher = globalThis.MeetAutoAdmitMatcher;
  if (!shared || !matcher) return;

  const {
    MESSAGE_TYPES,
    TAB_STATES,
    DEFAULT_SETTINGS,
    SETTINGS_KEYS,
    sanitizeSettings,
    formatFriendlyError,
    formatActionMessage,
    createActionId,
    isMeetingPath
  } = shared;

  const CLICK_COOLDOWN_MS = 3000;
  const VIEW_ALL_COOLDOWN_MS = 6000;
  const PEOPLE_PANEL_COOLDOWN_MS = 8000;
  const KEEP_OPEN_COOLDOWN_MS = 10000;
  const SCAN_THROTTLE_MS = 150;
  const FALLBACK_POLL_MS = 1500;
  const CONFIRM_DELAY_MS = 1200;
  const UI_WARNING_DELAY_MS = 2500;
  const TOAST_DURATION_MS = 2800;

  let settings = sanitizeSettings(DEFAULT_SETTINGS);
  let lastPath = typeof location !== 'undefined' ? location.pathname : '';
  let lastReportedState = null;
  let lastReportedNote = '';
  let contextInvalidated = false;

  const lastClickedAt = new WeakMap();
  let lastPeopleClickAt = 0;
  let activeAction = null; // { id, kind, button, count, container, phase }
  let scanTimer = null;
  let microScanQueued = false;
  let actionTimer = null;
  let confirmTimer = null;
  let uiWarningTimer = null;
  let pollInterval = null;
  let observer = null;

  let toastHost = null;
  let toastPillEl = null;
  let toastIconEl = null;
  let toastTextEl = null;
  let toastHideTimer = null;

  function isTabHidden() {
    return typeof document !== 'undefined' && document.hidden === true;
  }

  function resolveEffectiveTheme() {
    if (settings.theme === 'light' || settings.theme === 'dark') {
      return settings.theme;
    }
    try {
      if (
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-color-scheme: dark)').matches
      ) {
        return 'dark';
      }
    } catch {
      // Fallback to dark toast surface when matchMedia is unavailable.
    }
    return 'dark';
  }

  function applyToastTheme() {
    if (!toastPillEl) return;
    toastPillEl.setAttribute('data-theme', resolveEffectiveTheme());
  }

  function showToast(message, variant) {
    if (!settings.showToast || !document.body || contextInvalidated) return;

    if (!toastHost || !toastHost.isConnected) {
      toastHost = document.createElement('div');
      toastHost.setAttribute('data-meet-auto-admit-ui', 'true');
      toastHost.style.position = 'fixed';
      toastHost.style.left = '20px';
      toastHost.style.bottom = '88px';
      toastHost.style.zIndex = '2147483647';
      toastHost.style.pointerEvents = 'none';
      toastHost.style.transition = 'opacity 180ms ease, transform 180ms ease';
      toastHost.style.opacity = '0';
      toastHost.style.transform = 'translateY(8px)';

      const shadow = toastHost.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = `
        .pill {
          display: inline-flex;
          align-items: center;
          gap: 9px;
          padding: 9px 14px;
          border-radius: 12px;
          font: 500 12.5px/1.25 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          letter-spacing: -0.01em;
          box-shadow: 0 10px 28px rgba(0, 0, 0, 0.24);
          border: 1px solid rgba(255, 255, 255, 0.12);
          background: rgba(17, 19, 24, 0.94);
          color: #f4f4f6;
          backdrop-filter: blur(10px);
        }
        .pill[data-theme="light"] {
          background: rgba(255, 255, 255, 0.96);
          color: #18181b;
          border-color: rgba(24, 24, 27, 0.12);
          box-shadow: 0 10px 28px rgba(15, 23, 42, 0.16);
        }
        .icon {
          width: 18px;
          height: 18px;
          border-radius: 6px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
          background: rgba(22, 163, 74, 0.18);
          color: #22c55e;
        }
        .pill[data-theme="light"] .icon {
          background: rgba(22, 163, 74, 0.12);
          color: #15803d;
        }
        .pill[data-variant="info"] .icon {
          background: rgba(79, 70, 229, 0.2);
          color: #818cf8;
        }
        .pill[data-theme="light"][data-variant="info"] .icon {
          background: rgba(79, 70, 229, 0.12);
          color: #4f46e5;
        }
        .pill[data-variant="warn"] .icon {
          background: rgba(217, 119, 6, 0.2);
          color: #fbbf24;
        }
        .pill[data-theme="light"][data-variant="warn"] .icon {
          background: rgba(217, 119, 6, 0.12);
          color: #b45309;
        }
      `;

      toastPillEl = document.createElement('div');
      toastPillEl.className = 'pill';
      toastIconEl = document.createElement('span');
      toastIconEl.className = 'icon';
      toastIconEl.innerHTML =
        '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
      toastTextEl = document.createElement('span');

      toastPillEl.appendChild(toastIconEl);
      toastPillEl.appendChild(toastTextEl);
      shadow.appendChild(style);
      shadow.appendChild(toastPillEl);
      document.body.appendChild(toastHost);
    }

    toastPillEl.setAttribute('data-variant', variant || 'success');
    applyToastTheme();
    toastTextEl.textContent = message;

    const reveal = () => {
      if (!toastHost) return;
      toastHost.style.opacity = '1';
      toastHost.style.transform = 'translateY(0)';
    };
    if (typeof requestAnimationFrame === 'function' && !isTabHidden()) {
      requestAnimationFrame(reveal);
    } else {
      reveal();
    }

    if (toastHideTimer) clearTimeout(toastHideTimer);
    toastHideTimer = setTimeout(() => {
      toastHideTimer = null;
      if (!toastHost) return;
      toastHost.style.opacity = '0';
      toastHost.style.transform = 'translateY(8px)';
    }, TOAST_DURATION_MS);
  }

  function shutdown() {
    cancelPendingWork();
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (pollInterval !== null) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
    if (toastHideTimer !== null) {
      clearTimeout(toastHideTimer);
      toastHideTimer = null;
    }
  }

  function handleRuntimeError(err) {
    const friendly = formatFriendlyError(err);
    if (friendly.code === 'context_invalidated') {
      contextInvalidated = true;
      shutdown();
    }
  }

  function safeSendMessage(type, payload) {
    if (contextInvalidated) return;
    try {
      chrome.runtime.sendMessage({ type, payload }, () => {
        if (chrome.runtime && chrome.runtime.lastError) {
          handleRuntimeError(chrome.runtime.lastError.message);
        }
      });
    } catch (err) {
      handleRuntimeError(err);
    }
  }

  function reportTabStatus(state, note, logEvent) {
    const isMeetPage = isMeetingPath(location.pathname);
    if (!logEvent && state === lastReportedState && note === lastReportedNote) {
      return;
    }
    lastReportedState = state;
    lastReportedNote = note;
    safeSendMessage(MESSAGE_TYPES.REPORT_TAB_STATUS, {
      state,
      isMeetPage,
      note,
      logEvent: Boolean(logEvent)
    });
  }

  function clearTimer(id) {
    if (id !== null) clearTimeout(id);
    return null;
  }

  function cancelPendingWork() {
    scanTimer = clearTimer(scanTimer);
    microScanQueued = false;
    actionTimer = clearTimer(actionTimer);
    confirmTimer = clearTimer(confirmTimer);
    uiWarningTimer = clearTimer(uiWarningTimer);
    activeAction = null;
  }

  function isCoolingDown(button, kind) {
    const prev = lastClickedAt.get(button);
    if (!prev) return false;
    const cooldown = kind === 'viewAll' ? VIEW_ALL_COOLDOWN_MS : CLICK_COOLDOWN_MS;
    return Date.now() - prev < cooldown;
  }

  function loadSettings() {
    if (contextInvalidated) return;
    try {
      chrome.storage.local.get(SETTINGS_KEYS, (stored) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          const friendly = formatFriendlyError(chrome.runtime.lastError.message);
          safeSendMessage(MESSAGE_TYPES.REPORT_ERROR, friendly);
          return;
        }
        settings = sanitizeSettings(stored);
        applyToastTheme();
        syncAutomationState();
      });
    } catch (err) {
      handleRuntimeError(err);
    }
  }

  function syncAutomationState() {
    if (!isMeetingPath(location.pathname)) {
      cancelPendingWork();
      reportTabStatus(TAB_STATES.NOT_MEET, 'Not in an active meeting room', false);
      return;
    }

    if (!settings.enabled) {
      cancelPendingWork();
      reportTabStatus(TAB_STATES.PAUSED, 'Automation is paused', false);
      return;
    }

    reportTabStatus(TAB_STATES.WAITING, 'Waiting for participants', false);
    scheduleScan();
  }

  function clearUiWarningTimer() {
    uiWarningTimer = clearTimer(uiWarningTimer);
  }

  function tryOpenPeoplePanel(reason, cooldownMs) {
    const now = Date.now();
    if (now - lastPeopleClickAt < cooldownMs) return false;

    const people = matcher.findPeoplePanelButton(document, {
      window,
      allowZeroOpacity: isTabHidden()
    });
    if (!people || people.isExpanded) return false;

    if (reason === 'waiting' && !people.hasWaitingBadge) {
      // Only open for 'waiting' if there is a waiting badge OR a live join announcement.
      if (!matcher.hasWaitingAnnouncement(document, { window })) {
        return false;
      }
    }

    lastPeopleClickAt = now;
    try {
      people.button.click();
    } catch (err) {
      const friendly = formatFriendlyError(err);
      safeSendMessage(MESSAGE_TYPES.REPORT_ERROR, {
        code: 'people_panel_click_failed',
        message: friendly.message
      });
      return false;
    }

    if (reason === 'waiting') {
      safeSendMessage(MESSAGE_TYPES.REPORT_VIEW_ALL, {});
      showToast('Opening waiting list', 'info');
    }
    scheduleScanImmediate();
    return true;
  }

  function scheduleScanImmediate() {
    if (contextInvalidated || !settings.enabled || !isMeetingPath(location.pathname)) return;
    if (activeAction || microScanQueued) return;
    microScanQueued = true;
    const run = () => {
      microScanQueued = false;
      scanAndQueue();
    };
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(run);
    } else {
      Promise.resolve().then(run);
    }
  }

  function verifyConfirmation(action) {
    confirmTimer = null;
    if (contextInvalidated || !activeAction || activeAction.id !== action.id) return;

    const labels = matcher.buildLabelSets(settings.customLabels);
    const btn = action.button;
    const allowZeroOpacity = isTabHidden();
    const stillMountedAndEnabled =
      btn &&
      btn.isConnected !== false &&
      matcher.isVisibleElement(btn, window, { allowZeroOpacity }) &&
      matcher.classifyButton(btn, labels, {
        document,
        autoOpenViewAll: settings.autoOpenViewAll
      }) !== null;

    if (!stillMountedAndEnabled) {
      safeSendMessage(MESSAGE_TYPES.CONFIRM_ACTION, { actionId: action.id });
    } else {
      safeSendMessage(MESSAGE_TYPES.ACTION_STILL_VISIBLE, { actionId: action.id });
      showToast('Prompt still visible after click', 'warn');
    }

    activeAction = null;
    if (settings.enabled && isMeetingPath(location.pathname)) {
      scheduleScan();
    }
  }

  function executeActiveAction() {
    actionTimer = null;
    const action = activeAction;
    if (!action || contextInvalidated) return;

    if (!settings.enabled || !isMeetingPath(location.pathname)) {
      cancelPendingWork();
      return;
    }

    if (!action.button || action.button.isConnected === false) {
      activeAction = null;
      scheduleScan();
      return;
    }

    if (isCoolingDown(action.button, action.kind)) {
      activeAction = null;
      scheduleScan();
      return;
    }

    const labels = matcher.buildLabelSets(settings.customLabels);
    if (!matcher.isVisibleElement(action.button, window, { allowZeroOpacity: isTabHidden() })) {
      activeAction = null;
      scheduleScan();
      return;
    }
    const recheck = matcher.classifyButton(action.button, labels, {
      document,
      autoOpenViewAll: settings.autoOpenViewAll
    });
    if (!recheck || recheck.kind !== action.kind) {
      activeAction = null;
      scheduleScan();
      return;
    }

    lastClickedAt.set(action.button, Date.now());
    try {
      action.button.click();
    } catch (err) {
      activeAction = null;
      const friendly = formatFriendlyError(err);
      safeSendMessage(MESSAGE_TYPES.REPORT_ERROR, {
        code: 'click_failed',
        message: friendly.message
      });
      scheduleScan();
      return;
    }

    clearUiWarningTimer();

    if (action.kind === 'viewAll') {
      safeSendMessage(MESSAGE_TYPES.REPORT_VIEW_ALL, {});
      showToast('Opening waiting list', 'info');
      activeAction = null;
      if (isTabHidden()) {
        scheduleScanImmediate();
      } else {
        setTimeout(scheduleScan, 350);
      }
      return;
    }

    action.phase = 'confirming';
    safeSendMessage(MESSAGE_TYPES.REPORT_ACTION, {
      actionId: action.id,
      kind: action.kind,
      count: action.count
    });
    showToast(formatActionMessage(action.kind, action.count), 'success');
    confirmTimer = setTimeout(() => verifyConfirmation(action), CONFIRM_DELAY_MS);
  }

  function pickNextAction(actions) {
    for (let i = 0; i < actions.length; i += 1) {
      const candidate = actions[i];
      if (!isCoolingDown(candidate.button, candidate.kind)) {
        return candidate;
      }
    }
    return null;
  }

  function scanAndQueue() {
    if (contextInvalidated || !settings.enabled || !isMeetingPath(location.pathname)) {
      return;
    }
    if (activeAction) return;

    const hidden = isTabHidden();
    const actions = matcher.findAdmitActions(document, {
      window,
      customLabels: settings.customLabels,
      autoOpenViewAll: settings.autoOpenViewAll,
      allowZeroOpacity: hidden
    });

    const next = pickNextAction(actions);
    if (next) {
      clearUiWarningTimer();
      activeAction = {
        id: createActionId(next.kind === 'admitAll' ? 'all' : next.kind === 'viewAll' ? 'va' : 'adm'),
        kind: next.kind,
        button: next.button,
        count: next.count,
        container: next.container,
        phase: 'queued'
      };

      // Bypass Chrome background-tab timer throttling when the host is in another tab/window.
      const delay = hidden
        ? 0
        : next.kind === 'viewAll'
          ? Math.min(settings.delayMs, 300)
          : settings.delayMs;

      if (delay === 0) {
        executeActiveAction();
      } else {
        actionTimer = setTimeout(executeActiveAction, delay);
      }
      return;
    }

    if (actions.length > 0) {
      // A matching button exists but is currently cooling down; wait quietly.
      return;
    }

    // No Admit / Admit all / View all button visible yet.
    // Auto-open the People panel if someone is waiting or the user enabled Keep People panel open.
    if (settings.autoOpenViewAll && tryOpenPeoplePanel('waiting', PEOPLE_PANEL_COOLDOWN_MS)) {
      return;
    }

    if (settings.keepPeoplePanelOpen && tryOpenPeoplePanel('keep_open', KEEP_OPEN_COOLDOWN_MS)) {
      return;
    }

    if (matcher.hasWaitingAnnouncement(document, { window })) {
      if (uiWarningTimer === null && lastReportedState !== TAB_STATES.UI_WARNING) {
        uiWarningTimer = setTimeout(() => {
          uiWarningTimer = null;
          if (!settings.enabled || !isMeetingPath(location.pathname) || activeAction) return;
          const retry = matcher.findAdmitActions(document, {
            window,
            customLabels: settings.customLabels,
            autoOpenViewAll: settings.autoOpenViewAll,
            allowZeroOpacity: isTabHidden()
          });
          if (retry.length === 0 && matcher.hasWaitingAnnouncement(document, { window })) {
            reportTabStatus(
              TAB_STATES.UI_WARNING,
              'Join prompt detected, but the admission button could not be identified.',
              true
            );
          }
        }, UI_WARNING_DELAY_MS);
      }
    } else {
      clearUiWarningTimer();
      if (lastReportedState === TAB_STATES.UI_WARNING || lastReportedState === null) {
        reportTabStatus(TAB_STATES.WAITING, 'Waiting for participants', false);
      }
    }
  }

  function scheduleScan() {
    if (contextInvalidated || !settings.enabled || !isMeetingPath(location.pathname)) return;
    if (activeAction) return;

    if (isTabHidden()) {
      scheduleScanImmediate();
      return;
    }

    if (scanTimer !== null) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanAndQueue();
    }, SCAN_THROTTLE_MS);
  }

  function checkRouteChange() {
    if (typeof location === 'undefined') return;
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      lastReportedState = null;
      lastReportedNote = '';
      lastPeopleClickAt = 0;
      syncAutomationState();
    }
  }

  function isOwnUiMutation(mutation) {
    if (!toastHost) return false;
    return (
      mutation.target === toastHost ||
      (typeof toastHost.contains === 'function' && toastHost.contains(mutation.target))
    );
  }

  function startWatching() {
    if (!document.body || observer) return;

    observer = new MutationObserver((mutations) => {
      if (!settings.enabled || contextInvalidated) return;
      for (let i = 0; i < mutations.length; i += 1) {
        const m = mutations[i];
        if (isOwnUiMutation(m)) continue;
        if (
          (m.addedNodes && m.addedNodes.length > 0) ||
          m.type === 'attributes' ||
          m.type === 'characterData'
        ) {
          scheduleScan();
          break;
        }
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-label', 'aria-expanded', 'data-badge', 'data-tooltip']
    });

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('popstate', checkRouteChange);
    }
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (settings.enabled && isMeetingPath(location.pathname)) {
          scheduleScanImmediate();
        }
      });
    }

    pollInterval = setInterval(() => {
      if (contextInvalidated) {
        shutdown();
        return;
      }
      checkRouteChange();
      if (settings.enabled && isMeetingPath(location.pathname)) {
        scheduleScan();
      }
    }, FALLBACK_POLL_MS);
  }

  if (chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!sender || sender.id !== chrome.runtime.id) return false;
      if (message && message.type === MESSAGE_TYPES.SCAN_NOW) {
        if (settings.enabled && isMeetingPath(location.pathname)) {
          scanAndQueue();
        }
        sendResponse({ ok: true });
      }
      return false;
    });
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || contextInvalidated) return;
    const touched = SETTINGS_KEYS.some((key) => key in changes);
    if (!touched) return;

    try {
      chrome.storage.local.get(SETTINGS_KEYS, (stored) => {
        if (chrome.runtime && chrome.runtime.lastError) return;
        const wasEnabled = settings.enabled;
        settings = sanitizeSettings(stored);
        applyToastTheme();

        if (!settings.enabled) {
          cancelPendingWork();
          reportTabStatus(TAB_STATES.PAUSED, 'Automation is paused', false);
        } else if (!wasEnabled && settings.enabled) {
          syncAutomationState();
        } else {
          scheduleScan();
        }
      });
    } catch (err) {
      handleRuntimeError(err);
    }
  });

  startWatching();
  loadSettings();
})();
