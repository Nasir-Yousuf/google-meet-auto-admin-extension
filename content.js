(function () {
  'use strict';

  const shared = globalThis.MeetAutoAdmitShared;
  const matcher = globalThis.MeetAutoAdmitMatcher;
  if (!shared || !matcher) return;

  // Idempotent injection guard: prevent duplicate observers/listeners if re-injected on recovery.
  const existingController = globalThis.__meetAutoAdmitController;
  if (
    existingController &&
    typeof existingController.isAlive === 'function' &&
    existingController.isAlive()
  ) {
    if (typeof existingController.refresh === 'function') {
      existingController.refresh();
    }
    return;
  }

  const {
    MESSAGE_TYPES,
    TAB_STATES,
    TAB_VISIBILITY_STATES,
    DIAG_EVENTS,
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
  const PEOPLE_PANEL_MIN_GAP_MS = 1500;
  const SCAN_THROTTLE_MS = 150;
  const FALLBACK_POLL_MS = 3000;
  const HEARTBEAT_THROTTLE_MS = 15000;
  const CONFIRM_DELAY_MS = 1200;
  const UI_WARNING_DELAY_MS = 2500;
  const TOAST_DURATION_MS = 2800;
  const MAX_CHAINED_MICROSCANS = 2;

  const OBSERVED_ATTRIBUTES = [
    'aria-label',
    'aria-labelledby',
    'aria-expanded',
    'aria-pressed',
    'aria-selected',
    'aria-hidden',
    'aria-disabled',
    'data-panel-open',
    'data-badge',
    'data-tooltip',
    'title',
    'hidden',
    'inert',
    'disabled',
    'class',
    'style',
    'role'
  ];
  const MEDIA_NOISE_TAGS = new Set(['SVG', 'PATH', 'VIDEO', 'CANVAS', 'IMG']);

  let settings = sanitizeSettings(DEFAULT_SETTINGS);
  // Start disabled until authoritative state finishes loading (prevents accidental click when OFF).
  let tabEnabled = false;
  let stateReady = false;
  let tabId = null;
  let hasBackgroundSync = false;
  let registrationPending = true;
  let lastSyncSeq = 0;
  let lastWindowFocused = null;
  let lastPath = typeof location !== 'undefined' ? location.pathname : '';
  let lastReportedState = null;
  let lastReportedNote = '';
  let lastHeartbeatSentAt = 0;
  let lastDomObservationAt = null;
  let lastActionAt = null;
  let lastActionKind = null;
  let contextInvalidated = false;
  let alive = true;
  let isFrozen = false;
  let isScanning = false;
  let rescanRequested = false;
  let chainedMicroscans = 0;

  const lastClickedAt = new WeakMap();
  let lastPeopleClickAt = 0;
  let lastWaitingPeopleClickAt = 0;
  let lastKeepOpenClickAt = 0;
  let keepOpenAttempted = false;
  let ambiguousWaitingAttempted = false;
  let queuedAction = null; // { id, kind, button, count, container, doc, win, queuedAt, targetDelayMs }
  const confirmingActions = new Map(); // actionId -> { id, kind, button, doc, win, clickedAt, timerId }
  let scanTimer = null;
  let microScanQueued = false;
  let actionTimer = null;
  let uiWarningTimer = null;
  let pollInterval = null;
  let observer = null;
  let observedRoot = null;
  let pipWindow = null;
  let pipObserver = null;
  let pipObservedRoot = null;
  let pipPageHideListener = null;
  let domReadyListener = null;

  let toastHost = null;
  let toastPillEl = null;
  let toastIconEl = null;
  let toastTextEl = null;
  let toastHideTimer = null;

  function isTabHidden() {
    if (typeof document === 'undefined') return false;
    if (document.hidden === true) return true;
    return document.visibilityState === 'hidden';
  }

  function isDocumentFocused() {
    if (typeof document !== 'undefined' && typeof document.hasFocus === 'function') {
      try {
        return Boolean(document.hasFocus());
      } catch {
        return true;
      }
    }
    return lastWindowFocused;
  }

  function isBackgroundContext() {
    return isTabHidden() || isDocumentFocused() === false;
  }

  function getVisibilityState() {
    if (isFrozen) return TAB_VISIBILITY_STATES.FROZEN;
    if (isTabHidden()) return TAB_VISIBILITY_STATES.HIDDEN;
    if (typeof document !== 'undefined') return TAB_VISIBILITY_STATES.VISIBLE;
    return TAB_VISIBILITY_STATES.UNKNOWN;
  }

  function getActivePipContext() {
    try {
      const pipApi =
        typeof window !== 'undefined' && window.documentPictureInPicture
          ? window.documentPictureInPicture
          : null;
      const liveWin = pipWindow && !pipWindow.closed
        ? pipWindow
        : pipApi && pipApi.window && !pipApi.window.closed
          ? pipApi.window
          : null;
      if (liveWin && liveWin.document && liveWin.document.body) {
        return { doc: liveWin.document, win: liveWin };
      }
    } catch {
      // Ignore cross-window teardown errors.
    }
    return null;
  }

  function getScanTargets() {
    const targets = [{ doc: document, win: window }];
    const pipCtx = getActivePipContext();
    if (pipCtx && pipCtx.doc !== document) {
      targets.push(pipCtx);
    }
    return targets;
  }

  function isObserverActive() {
    return Boolean(
      observer &&
      typeof document !== 'undefined' &&
      document.body &&
      observedRoot === document.body &&
      observedRoot.isConnected !== false
    );
  }

  function simulateButtonClick(el, targetWin) {
    if (!el) return;
    const view = targetWin || (typeof window !== 'undefined' ? window : undefined);
    if (typeof el.dispatchEvent === 'function') {
      const baseOpts = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view,
        button: 0,
        buttons: 1
      };
      try {
        const PointerCtor =
          (view && typeof view.PointerEvent === 'function' && view.PointerEvent) ||
          (typeof PointerEvent === 'function' ? PointerEvent : null);
        const MouseCtor =
          (view && typeof view.MouseEvent === 'function' && view.MouseEvent) ||
          (typeof MouseEvent === 'function' ? MouseEvent : null);
        if (PointerCtor) {
          el.dispatchEvent(new PointerCtor('pointerdown', { ...baseOpts, pointerType: 'mouse', isPrimary: true }));
        }
        if (MouseCtor) {
          el.dispatchEvent(new MouseCtor('mousedown', baseOpts));
        }
        if (PointerCtor) {
          el.dispatchEvent(new PointerCtor('pointerup', { ...baseOpts, buttons: 0, pointerType: 'mouse', isPrimary: true }));
        }
        if (MouseCtor) {
          el.dispatchEvent(new MouseCtor('mouseup', { ...baseOpts, buttons: 0 }));
        }
      } catch {
        // Fall through to el.click() even if synthetic pointer/mouse events are unsupported.
      }
    }
    el.click();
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
    if (typeof requestAnimationFrame === 'function' && !isBackgroundContext()) {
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

  function clearTimer(id) {
    if (id !== null) clearTimeout(id);
    return null;
  }

  function cancelPendingWork() {
    scanTimer = clearTimer(scanTimer);
    microScanQueued = false;
    rescanRequested = false;
    actionTimer = clearTimer(actionTimer);
    uiWarningTimer = clearTimer(uiWarningTimer);
    queuedAction = null;
    for (const entry of confirmingActions.values()) {
      clearTimer(entry.timerId);
    }
    confirmingActions.clear();
  }

  function handleRuntimeError(err) {
    const friendly = formatFriendlyError(err);
    if (friendly.code === 'context_invalidated') {
      contextInvalidated = true;
      shutdown();
    }
  }

  function safeSendMessage(type, payload, onResponse) {
    if (contextInvalidated) return;
    try {
      chrome.runtime.sendMessage({ type, payload }, (response) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          handleRuntimeError(chrome.runtime.lastError.message);
          if (typeof onResponse === 'function') onResponse(null, chrome.runtime.lastError);
          return;
        }
        if (typeof onResponse === 'function') onResponse(response || null, null);
      });
    } catch (err) {
      handleRuntimeError(err);
      if (typeof onResponse === 'function') onResponse(null, err);
    }
  }

  function reportDiag(event, message) {
    safeSendMessage(MESSAGE_TYPES.REPORT_DIAG, {
      event,
      message,
      visibilityState: getVisibilityState(),
      observerActive: isObserverActive(),
      ...(lastDomObservationAt ? { lastDomObservationAt } : {})
    });
  }

  function reportTabStatus(state, note, logEvent, forceHeartbeat) {
    const now = Date.now();
    const isMeetPage = isMeetingPath(location.pathname);
    const unchanged = state === lastReportedState && note === lastReportedNote;
    if (!logEvent && unchanged && (!forceHeartbeat || now - lastHeartbeatSentAt < HEARTBEAT_THROTTLE_MS)) {
      return;
    }
    lastReportedState = state;
    lastReportedNote = note;
    lastHeartbeatSentAt = now;
    safeSendMessage(MESSAGE_TYPES.REPORT_TAB_STATUS, {
      state,
      isMeetPage,
      note,
      logEvent: Boolean(logEvent),
      observerActive: isObserverActive(),
      visibilityState: getVisibilityState(),
      ...(typeof isDocumentFocused() === 'boolean' ? { windowFocused: isDocumentFocused() } : {}),
      ...(lastDomObservationAt ? { lastDomObservationAt } : {})
    });
  }

  function isCoolingDown(button, kind) {
    const prev = lastClickedAt.get(button);
    if (!prev) return false;
    const cooldown = kind === 'viewAll' ? VIEW_ALL_COOLDOWN_MS : CLICK_COOLDOWN_MS;
    return Date.now() - prev < cooldown;
  }

  function loadSettingsFromLocal(fallbackEnableFlag) {
    if (contextInvalidated) return;
    try {
      chrome.storage.local.get(SETTINGS_KEYS, (stored) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          const friendly = formatFriendlyError(chrome.runtime.lastError.message);
          safeSendMessage(MESSAGE_TYPES.REPORT_ERROR, friendly);
          return;
        }
        settings = sanitizeSettings(stored);
        if (fallbackEnableFlag) {
          tabEnabled = settings.enabled;
        }
        stateReady = true;
        applyToastTheme();
        syncAutomationState();
      });
    } catch (err) {
      handleRuntimeError(err);
    }
  }

  function registerWithBackground(reason) {
    if (contextInvalidated) return;
    const isMeetPage = isMeetingPath(location.pathname);
    safeSendMessage(
      MESSAGE_TYPES.REGISTER_TAB,
      {
        isMeetPage,
        observerActive: isObserverActive(),
        visibilityState: getVisibilityState(),
        ...(typeof isDocumentFocused() === 'boolean' ? { windowFocused: isDocumentFocused() } : {}),
        ...(lastDomObservationAt ? { lastDomObservationAt } : {}),
        ...(lastActionAt ? { lastActionAt } : {}),
        ...(lastActionKind ? { lastActionKind } : {}),
        reason: reason || 'boot'
      },
      (response) => {
        if (contextInvalidated) return;
        if (response && response.ok === true && typeof response.enabled === 'boolean') {
          registrationPending = false;
          hasBackgroundSync = true;
          if (Number.isInteger(response.tabId)) tabId = response.tabId;
          const respSeq = Number.isInteger(response.syncSeq) && response.syncSeq >= 0
            ? response.syncSeq
            : null;
          if (respSeq !== null && respSeq < lastSyncSeq) {
            return;
          }
          if (respSeq !== null) {
            lastSyncSeq = respSeq;
          }
          if (typeof response.windowFocused === 'boolean') lastWindowFocused = response.windowFocused;
          if (response.settings && typeof response.settings === 'object') {
            settings = sanitizeSettings(response.settings);
          }
          tabEnabled = response.enabled;
          stateReady = true;
          applyToastTheme();
          syncAutomationState();
        } else {
          registrationPending = true;
          if (!stateReady) {
            // Fallback to local storage when SW is temporarily unavailable or in standalone tests.
            loadSettingsFromLocal(true);
          }
        }
      }
    );
  }

  function syncAutomationState() {
    if (!stateReady) return;
    ensureObserverHealthy('sync');

    if (!isMeetingPath(location.pathname)) {
      cancelPendingWork();
      reportTabStatus(TAB_STATES.NOT_MEET, 'Not in an active meeting room', false);
      return;
    }

    if (!tabEnabled) {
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

  function anyTargetHasWaitingAnnouncement(targets) {
    for (let i = 0; i < targets.length; i += 1) {
      if (matcher.hasWaitingAnnouncement(targets[i].doc, { window: targets[i].win })) {
        return true;
      }
    }
    return false;
  }

  function tryOpenPeoplePanel(reason, cooldownMs, targets) {
    const now = Date.now();
    if (now - lastPeopleClickAt < PEOPLE_PANEL_MIN_GAP_MS) return false;
    const reasonLastClick = reason === 'keep_open' ? lastKeepOpenClickAt : lastWaitingPeopleClickAt;
    if (now - reasonLastClick < cooldownMs) return false;

    const scanTargets = targets || getScanTargets();
    const allowZeroOpacity = isBackgroundContext();
    let people = null;
    let targetCtx = null;

    for (let i = 0; i < scanTargets.length; i += 1) {
      const ctx = scanTargets[i];
      const found = matcher.findPeoplePanelButton(ctx.doc, {
        window: ctx.win,
        allowZeroOpacity
      });
      if (found) {
        people = found;
        targetCtx = ctx;
        break;
      }
    }

    if (!people || !targetCtx) return false;
    if (people.isExpanded) {
      keepOpenAttempted = false;
      ambiguousWaitingAttempted = false;
      return false;
    }

    if (people.stateKnown === false) {
      // Panel state is ambiguous (no aria-expanded/pressed/controls and no detected drawer);
      // click at most once to avoid toggling it closed and open repeatedly.
      if (keepOpenAttempted || (reason === 'waiting' && ambiguousWaitingAttempted)) {
        return false;
      }
    }

    if (reason === 'waiting' && !people.hasWaitingBadge) {
      if (!anyTargetHasWaitingAnnouncement(scanTargets)) {
        return false;
      }
    }

    lastPeopleClickAt = now;
    if (reason === 'keep_open') {
      lastKeepOpenClickAt = now;
    } else {
      lastWaitingPeopleClickAt = now;
    }
    if (people.stateKnown === false) {
      keepOpenAttempted = true;
      if (reason === 'waiting') {
        ambiguousWaitingAttempted = true;
      }
    }
    try {
      simulateButtonClick(people.button, targetCtx.win);
    } catch (err) {
      const friendly = formatFriendlyError(err);
      safeSendMessage(MESSAGE_TYPES.REPORT_ERROR, {
        code: 'people_panel_click_failed',
        message: friendly.message
      });
      return false;
    }

    if (reason === 'waiting') {
      reportDiag(DIAG_EVENTS.WAITING_DETECTED, 'Waiting participant detected');
      safeSendMessage(MESSAGE_TYPES.REPORT_VIEW_ALL, {});
      showToast('Opening waiting list', 'info');
    }
    scheduleScanImmediate();
    return true;
  }

  function flushQueuedActionIfDue(forceNow) {
    if (!queuedAction || contextInvalidated) return false;
    const elapsed = Date.now() - queuedAction.queuedAt;
    if (forceNow || isBackgroundContext() || elapsed >= queuedAction.targetDelayMs) {
      actionTimer = clearTimer(actionTimer);
      executeQueuedAction();
      return true;
    }
    return false;
  }

  function scheduleScanImmediate() {
    if (contextInvalidated || !stateReady || !tabEnabled || !isMeetingPath(location.pathname)) {
      return;
    }
    if (flushQueuedActionIfDue(false)) return;
    if (queuedAction) return;
    if (isScanning) {
      rescanRequested = true;
      return;
    }
    if (microScanQueued) return;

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

  function isActionButtonStillActive(btn, labels, doc, win) {
    const targetDoc = doc || document;
    const targetWin = win || window;
    return (
      btn &&
      btn.isConnected !== false &&
      matcher.isVisibleElement(btn, targetWin, { allowZeroOpacity: isBackgroundContext() }) &&
      matcher.classifyButton(btn, labels, {
        document: targetDoc,
        autoOpenViewAll: settings.autoOpenViewAll
      }) !== null
    );
  }

  function checkPendingConfirmations(forceExpiredOnly) {
    if (confirmingActions.size === 0 || contextInvalidated) return;
    const labels = matcher.buildLabelSets(settings.customLabels);
    const now = Date.now();

    for (const [id, entry] of Array.from(confirmingActions.entries())) {
      if (entry.win && entry.win !== window && entry.win.closed) {
        clearTimer(entry.timerId);
        confirmingActions.delete(id);
        continue;
      }
      const stillActive = isActionButtonStillActive(entry.button, labels, entry.doc, entry.win);
      if (!stillActive) {
        clearTimer(entry.timerId);
        confirmingActions.delete(id);
        safeSendMessage(MESSAGE_TYPES.CONFIRM_ACTION, { actionId: id });
      } else if (forceExpiredOnly || now - entry.clickedAt >= CONFIRM_DELAY_MS) {
        clearTimer(entry.timerId);
        confirmingActions.delete(id);
        safeSendMessage(MESSAGE_TYPES.ACTION_STILL_VISIBLE, { actionId: id });
        showToast('Prompt still visible after click', 'warn');
      }
    }
  }

  function verifyConfirmationById(actionId) {
    const entry = confirmingActions.get(actionId);
    if (!entry || contextInvalidated) return;
    entry.timerId = null;

    if (entry.win && entry.win !== window && entry.win.closed) {
      confirmingActions.delete(actionId);
      return;
    }

    const labels = matcher.buildLabelSets(settings.customLabels);
    const stillActive = isActionButtonStillActive(entry.button, labels, entry.doc, entry.win);
    confirmingActions.delete(actionId);

    if (!stillActive) {
      safeSendMessage(MESSAGE_TYPES.CONFIRM_ACTION, { actionId });
    } else {
      safeSendMessage(MESSAGE_TYPES.ACTION_STILL_VISIBLE, { actionId });
      showToast('Prompt still visible after click', 'warn');
    }

    if (tabEnabled && isMeetingPath(location.pathname)) {
      scheduleScan();
    }
  }

  function executeQueuedAction() {
    actionTimer = null;
    const action = queuedAction;
    queuedAction = null;
    if (!action || contextInvalidated) return;

    if (!stateReady || !tabEnabled || !isMeetingPath(location.pathname)) {
      cancelPendingWork();
      return;
    }

    const targetDoc = action.doc || document;
    const targetWin = action.win || window;
    if ((targetWin && targetWin !== window && targetWin.closed) || !action.button || action.button.isConnected === false) {
      scheduleScan();
      return;
    }

    if (isCoolingDown(action.button, action.kind)) {
      scheduleScan();
      return;
    }

    const labels = matcher.buildLabelSets(settings.customLabels);
    if (!matcher.isVisibleElement(action.button, targetWin, { allowZeroOpacity: isBackgroundContext() })) {
      scheduleScan();
      return;
    }
    const recheck = matcher.classifyButton(action.button, labels, {
      document: targetDoc,
      autoOpenViewAll: settings.autoOpenViewAll
    });
    if (!recheck || recheck.kind !== action.kind) {
      scheduleScan();
      return;
    }

    const now = Date.now();
    lastClickedAt.set(action.button, now);
    try {
      simulateButtonClick(action.button, targetWin);
    } catch (err) {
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
      if (isBackgroundContext()) {
        scheduleScanImmediate();
      } else {
        setTimeout(scheduleScan, 350);
      }
      return;
    }

    lastActionAt = now;
    lastActionKind = action.kind;
    safeSendMessage(MESSAGE_TYPES.REPORT_ACTION, {
      actionId: action.id,
      kind: action.kind,
      count: action.count
    });
    showToast(formatActionMessage(action.kind, action.count), 'success');

    // Track confirmation independently so a throttled confirmTimer NEVER blocks admitting others.
    const timerId = setTimeout(() => verifyConfirmationById(action.id), CONFIRM_DELAY_MS);
    confirmingActions.set(action.id, {
      id: action.id,
      kind: action.kind,
      button: action.button,
      doc: targetDoc,
      win: targetWin,
      clickedAt: now,
      timerId
    });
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
    if (contextInvalidated || !stateReady || !tabEnabled || !isMeetingPath(location.pathname)) {
      return;
    }
    if (isScanning) {
      rescanRequested = true;
      return;
    }

    isScanning = true;
    try {
      lastDomObservationAt = Date.now();
      // Always settle pending confirmations immediately (even if setTimeout was throttled).
      checkPendingConfirmations(false);

      if (flushQueuedActionIfDue(false)) {
        return;
      }
      if (queuedAction) return;

      const inBackground = isBackgroundContext();
      const targets = getScanTargets();
      const actions = [];
      for (let i = 0; i < targets.length; i += 1) {
        const ctx = targets[i];
        const found = matcher.findAdmitActions(ctx.doc, {
          window: ctx.win,
          customLabels: settings.customLabels,
          autoOpenViewAll: settings.autoOpenViewAll,
          allowZeroOpacity: inBackground,
          includeFallback: true
        });
        for (let j = 0; j < found.length; j += 1) {
          actions.push({ ...found[j], doc: ctx.doc, win: ctx.win });
        }
      }

      const next = pickNextAction(actions);
      if (next) {
        clearUiWarningTimer();
        reportDiag(DIAG_EVENTS.WAITING_DETECTED, 'Waiting participant detected');
        // Bypass Chrome background/unfocused timer throttling so admissions do not stall.
        const delay = inBackground
          ? 0
          : next.kind === 'viewAll'
            ? Math.min(settings.delayMs, 300)
            : settings.delayMs;

        queuedAction = {
          id: createActionId(next.kind === 'admitAll' ? 'all' : next.kind === 'viewAll' ? 'va' : 'adm'),
          kind: next.kind,
          button: next.button,
          count: next.count,
          container: next.container,
          doc: next.doc,
          win: next.win,
          queuedAt: Date.now(),
          targetDelayMs: delay
        };

        if (delay === 0) {
          executeQueuedAction();
        } else {
          actionTimer = setTimeout(executeQueuedAction, delay);
        }
        return;
      }

      const hasActiveAdmitButton = actions.some((a) => a.kind === 'admit' || a.kind === 'admitAll');
      if (hasActiveAdmitButton) {
        // Real Admit/Admit-all button exists and is cooling down; avoid unnecessary People toggles.
        return;
      }

      // Auto-open the People panel if someone is waiting or Keep People panel open is enabled.
      if (settings.autoOpenViewAll && tryOpenPeoplePanel('waiting', PEOPLE_PANEL_COOLDOWN_MS, targets)) {
        return;
      }

      if (settings.keepPeoplePanelOpen && tryOpenPeoplePanel('keep_open', KEEP_OPEN_COOLDOWN_MS, targets)) {
        return;
      }

      if (actions.length > 0) {
        // Only a cooling-down View all button remains; wait quietly.
        return;
      }

      if (anyTargetHasWaitingAnnouncement(targets)) {
        reportDiag(DIAG_EVENTS.WAITING_DETECTED, 'Waiting participant detected');
        if (uiWarningTimer === null && lastReportedState !== TAB_STATES.UI_WARNING) {
          uiWarningTimer = setTimeout(() => {
            uiWarningTimer = null;
            if (!stateReady || !tabEnabled || !isMeetingPath(location.pathname) || queuedAction) return;
            const retryTargets = getScanTargets();
            let hasRetry = false;
            for (let i = 0; i < retryTargets.length; i += 1) {
              const ctx = retryTargets[i];
              const retry = matcher.findAdmitActions(ctx.doc, {
                window: ctx.win,
                customLabels: settings.customLabels,
                autoOpenViewAll: settings.autoOpenViewAll,
                allowZeroOpacity: isBackgroundContext()
              });
              if (retry.length > 0) {
                hasRetry = true;
                break;
              }
            }
            if (!hasRetry && anyTargetHasWaitingAnnouncement(retryTargets)) {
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
        } else {
          reportTabStatus(lastReportedState, lastReportedNote, false, true);
        }
      }
    } finally {
      isScanning = false;
      if (rescanRequested && !contextInvalidated && stateReady && tabEnabled) {
        rescanRequested = false;
        if (chainedMicroscans < MAX_CHAINED_MICROSCANS) {
          chainedMicroscans += 1;
          scheduleScanImmediate();
        } else {
          chainedMicroscans = 0;
          if (scanTimer === null) {
            scanTimer = setTimeout(() => {
              scanTimer = null;
              scanAndQueue();
            }, 0);
          }
        }
      } else {
        chainedMicroscans = 0;
      }
    }
  }

  function scheduleScan() {
    if (contextInvalidated || !stateReady || !tabEnabled || !isMeetingPath(location.pathname)) {
      return;
    }
    if (flushQueuedActionIfDue(false)) return;
    if (queuedAction) return;

    if (isBackgroundContext()) {
      scheduleScanImmediate();
      return;
    }

    if (scanTimer !== null) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanAndQueue();
    }, SCAN_THROTTLE_MS);
  }

  function checkRouteChange(options) {
    const skipSync = Boolean(options && options.skipSync === true);
    if (typeof location === 'undefined') return false;
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      lastReportedState = null;
      lastReportedNote = '';
      lastPeopleClickAt = 0;
      lastWaitingPeopleClickAt = 0;
      lastKeepOpenClickAt = 0;
      keepOpenAttempted = false;
      ambiguousWaitingAttempted = false;
      lastSyncSeq = 0;
      ensureObserverHealthy('route_change');
      registerWithBackground('route_change');
      if (!skipSync) {
        syncAutomationState();
      }
      return true;
    }
    return false;
  }

  function isOwnUiMutation(mutation) {
    if (!toastHost) return false;
    return (
      mutation.target === toastHost ||
      (typeof toastHost.contains === 'function' && toastHost.contains(mutation.target))
    );
  }

  function isIgnoredNoiseMutation(mutation) {
    if (isOwnUiMutation(mutation)) return true;
    const target = mutation.target;
    if (!target) return true;

    if (mutation.type === 'attributes') {
      const attr = mutation.attributeName || '';
      const tag = (target.tagName || '').toUpperCase();
      if ((attr === 'class' || attr === 'style') && MEDIA_NOISE_TAGS.has(tag)) {
        return true;
      }
    }

    // Ignore pure chat log noise without blocking dialogs/live announcements.
    let cur = target.nodeType === 1 ? target : target.parentElement;
    let depth = 0;
    while (cur && depth < 6) {
      if (typeof cur.getAttribute === 'function') {
        const role = (cur.getAttribute('role') || '').toLowerCase();
        if (role === 'log') return true;
        if (
          typeof cur.hasAttribute === 'function' &&
          (cur.hasAttribute('data-message-text') || cur.hasAttribute('data-sender-id'))
        ) {
          return true;
        }
      }
      cur = cur.parentElement;
      depth += 1;
    }
    return false;
  }

  function onMutations(mutations) {
    if (!stateReady || !tabEnabled || contextInvalidated) return;
    let shouldCheckConfirmations = false;
    for (let i = 0; i < mutations.length; i += 1) {
      const m = mutations[i];
      if (isIgnoredNoiseMutation(m)) continue;
      if (
        (m.addedNodes && m.addedNodes.length > 0) ||
        m.type === 'attributes' ||
        m.type === 'characterData'
      ) {
        scheduleScan();
        return;
      }
      if (
        confirmingActions.size > 0 &&
        m.removedNodes &&
        m.removedNodes.length > 0
      ) {
        shouldCheckConfirmations = true;
      }
    }
    if (shouldCheckConfirmations) {
      checkPendingConfirmations(false);
    }
  }

  function attachObserver(reason) {
    if (!document.body || contextInvalidated) return false;
    if (observer && observedRoot === document.body && observedRoot.isConnected !== false) {
      return true;
    }
    if (observer) {
      try {
        observer.disconnect();
      } catch {
        // Ignore disconnect errors on detached nodes.
      }
      observer = null;
      observedRoot = null;
    }

    observer = new MutationObserver(onMutations);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
      attributeFilter: OBSERVED_ATTRIBUTES
    });
    observedRoot = document.body;

    if (reason === 'reattach') {
      reportDiag(DIAG_EVENTS.OBSERVER_REATTACHED, 'DOM observer reinitialized');
    } else if (stateReady) {
      reportDiag(DIAG_EVENTS.OBSERVER_INITIALIZED, 'DOM observer initialized');
    }
    return true;
  }

  function detachPipObserver() {
    if (pipObserver) {
      try {
        pipObserver.disconnect();
      } catch {
        // Ignore disconnect errors during PiP teardown.
      }
      pipObserver = null;
      pipObservedRoot = null;
    }
    if (pipWindow && pipPageHideListener && typeof pipWindow.removeEventListener === 'function') {
      try {
        pipWindow.removeEventListener('pagehide', pipPageHideListener);
      } catch {
        // Ignore closed-window listener cleanup errors.
      }
    }
    pipPageHideListener = null;
    pipWindow = null;
  }

  function attachPipObserver(targetWin) {
    if (contextInvalidated) return false;
    let body = null;
    try {
      if (!targetWin || targetWin.closed || !targetWin.document) return false;
      body = targetWin.document.body;
    } catch {
      return false;
    }
    if (!body) return false;
    if (
      pipObserver &&
      pipWindow === targetWin &&
      pipObservedRoot === body &&
      pipObservedRoot.isConnected !== false
    ) {
      return true;
    }
    detachPipObserver();

    pipWindow = targetWin;
    pipObservedRoot = body;
    pipObserver = new MutationObserver(onMutations);
    pipObserver.observe(body, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
      attributeFilter: OBSERVED_ATTRIBUTES
    });
    if (typeof targetWin.addEventListener === 'function') {
      pipPageHideListener = () => {
        detachPipObserver();
      };
      targetWin.addEventListener('pagehide', pipPageHideListener, { once: true });
    }
    return true;
  }

  function ensurePipObserverHealthy() {
    if (contextInvalidated) return;
    try {
      const pipApi =
        typeof window !== 'undefined' && window.documentPictureInPicture
          ? window.documentPictureInPicture
          : null;
      const liveWin = pipApi && pipApi.window && !pipApi.window.closed ? pipApi.window : null;
      if (liveWin) {
        attachPipObserver(liveWin);
      } else if (pipWindow && pipWindow.closed) {
        detachPipObserver();
      }
    } catch {
      detachPipObserver();
    }
  }

  function onPipEnter(event) {
    if (contextInvalidated) return;
    const targetWin = event && event.window ? event.window : null;
    if (!targetWin) return;
    attachPipObserver(targetWin);
    if (stateReady && tabEnabled && isMeetingPath(location.pathname)) {
      scheduleScanImmediate();
    }
  }

  function ensureObserverHealthy(reason) {
    if (contextInvalidated) return false;
    ensurePipObserverHealthy();
    if (!document.body) {
      if (!domReadyListener && typeof document.addEventListener === 'function') {
        domReadyListener = () => {
          domReadyListener = null;
          if (attachObserver('dom_ready') && stateReady && tabEnabled) {
            scheduleScanImmediate();
          }
        };
        document.addEventListener('DOMContentLoaded', domReadyListener, { once: true });
      }
      return false;
    }
    if (!isObserverActive()) {
      return attachObserver(reason === 'init' ? 'init' : 'reattach');
    }
    return true;
  }

  function onVisibilityChange() {
    if (contextInvalidated) return;
    isFrozen = false;
    ensureObserverHealthy('visibility');
    const vis = getVisibilityState();
    reportDiag(
      vis === TAB_VISIBILITY_STATES.HIDDEN ? DIAG_EVENTS.TAB_HIDDEN : DIAG_EVENTS.TAB_VISIBLE,
      vis === TAB_VISIBILITY_STATES.HIDDEN ? 'Meet tab moved to background' : 'Meet tab visible again'
    );
    if (registrationPending) {
      registerWithBackground('visibility');
    }
    if (stateReady && tabEnabled && isMeetingPath(location.pathname)) {
      flushQueuedActionIfDue(isBackgroundContext());
      scheduleScanImmediate();
    }
  }

  function onFreeze() {
    if (contextInvalidated) return;
    isFrozen = true;
    scanTimer = clearTimer(scanTimer);
    uiWarningTimer = clearTimer(uiWarningTimer);
    reportDiag(DIAG_EVENTS.TAB_FROZEN, 'Meet tab frozen by browser');
  }

  function onResume() {
    if (contextInvalidated) return;
    isFrozen = false;
    ensureObserverHealthy('resume');
    registerWithBackground('resume');
    if (stateReady && tabEnabled && isMeetingPath(location.pathname)) {
      flushQueuedActionIfDue(false);
      scheduleScanImmediate();
    }
  }

  function onPageShow() {
    if (contextInvalidated) return;
    isFrozen = false;
    ensureObserverHealthy('pageshow');
    registerWithBackground('pageshow');
    if (stateReady && tabEnabled && isMeetingPath(location.pathname)) {
      scheduleScanImmediate();
    }
  }

  function onWindowFocus() {
    if (contextInvalidated) return;
    lastWindowFocused = true;
    if (stateReady && tabEnabled && isMeetingPath(location.pathname)) {
      scheduleScanImmediate();
    }
  }

  function onWindowBlur() {
    if (contextInvalidated) return;
    lastWindowFocused = false;
    if (stateReady && tabEnabled && isMeetingPath(location.pathname)) {
      if (!flushQueuedActionIfDue(true)) {
        scheduleScanImmediate();
      }
    }
  }

  function onRuntimeMessage(message, sender, sendResponse) {
    if (!sender || sender.id !== chrome.runtime.id || contextInvalidated) return false;
    if (!message || typeof message !== 'object') return false;

    if (message.type === MESSAGE_TYPES.PING_CONTENT) {
      ensureObserverHealthy('ping');
      if (stateReady && tabEnabled && isMeetingPath(location.pathname)) {
        flushQueuedActionIfDue(false);
      }
      sendResponse({
        ok: true,
        tabId,
        isMeetPage: isMeetingPath(location.pathname),
        tabEnabled,
        syncSeq: lastSyncSeq,
        observerActive: isObserverActive(),
        visibilityState: getVisibilityState(),
        windowFocused: isDocumentFocused(),
        lastDomObservationAt,
        lastActionAt,
        lastActionKind
      });
      return false;
    }

    if (message.type === MESSAGE_TYPES.SYNC_TAB_STATE) {
      const p = message.payload && typeof message.payload === 'object' ? message.payload : {};
      const routeChanged = checkRouteChange({ skipSync: true });

      const incomingSeq = Number.isInteger(p.syncSeq) && p.syncSeq >= 0 ? p.syncSeq : null;
      if (incomingSeq !== null && incomingSeq < lastSyncSeq) {
        sendResponse({ ok: true, stale: true, syncSeq: lastSyncSeq });
        return false;
      }

      hasBackgroundSync = true;
      registrationPending = false;
      if (Number.isInteger(p.tabId)) tabId = p.tabId;
      if (incomingSeq !== null) lastSyncSeq = incomingSeq;
      if (typeof p.windowFocused === 'boolean') lastWindowFocused = p.windowFocused;
      if (p.settings && typeof p.settings === 'object') {
        settings = sanitizeSettings(p.settings);
        applyToastTheme();
      }
      const wasEnabled = tabEnabled;
      if (typeof p.enabled === 'boolean') {
        tabEnabled = p.enabled;
      }
      stateReady = true;
      if (!tabEnabled) {
        cancelPendingWork();
        reportTabStatus(
          isMeetingPath(location.pathname) ? TAB_STATES.PAUSED : TAB_STATES.NOT_MEET,
          isMeetingPath(location.pathname) ? 'Automation is paused' : 'Not in an active meeting room',
          false
        );
      } else if (routeChanged || (!wasEnabled && tabEnabled)) {
        syncAutomationState();
      } else {
        ensureObserverHealthy('sync');
        scheduleScanImmediate();
      }
      sendResponse({ ok: true, stale: false, syncSeq: lastSyncSeq });
      return false;
    }

    if (message.type === MESSAGE_TYPES.SCAN_NOW) {
      checkRouteChange();
      ensureObserverHealthy('scan_now');
      if (stateReady && tabEnabled && isMeetingPath(location.pathname)) {
        flushQueuedActionIfDue(false);
        scanAndQueue();
      }
      sendResponse({ ok: true });
      return false;
    }

    return false;
  }

  function onStorageChanged(changes, areaName) {
    if (areaName !== 'local' || contextInvalidated) return;
    const touched = SETTINGS_KEYS.some((key) => key in changes);
    if (!touched) return;

    try {
      chrome.storage.local.get(SETTINGS_KEYS, (stored) => {
        if (chrome.runtime && chrome.runtime.lastError || contextInvalidated) return;
        const wasEnabled = tabEnabled;
        settings = sanitizeSettings(stored);
        // Only let global storage.enabled toggle this tab when no per-tab SW coordinator is bound.
        if (!hasBackgroundSync) {
          tabEnabled = settings.enabled;
        }
        stateReady = true;
        applyToastTheme();

        if (!tabEnabled) {
          cancelPendingWork();
          reportTabStatus(TAB_STATES.PAUSED, 'Automation is paused', false);
        } else if (!wasEnabled && tabEnabled) {
          syncAutomationState();
        } else {
          scheduleScan();
        }
      });
    } catch (err) {
      handleRuntimeError(err);
    }
  }

  function attachListeners() {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('popstate', checkRouteChange);
      window.addEventListener('pageshow', onPageShow);
      window.addEventListener('focus', onWindowFocus);
      window.addEventListener('blur', onWindowBlur);
      if (window.documentPictureInPicture && typeof window.documentPictureInPicture.addEventListener === 'function') {
        window.documentPictureInPicture.addEventListener('enter', onPipEnter);
      }
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
      document.addEventListener('freeze', onFreeze);
      document.addEventListener('resume', onResume);
    }
    if (chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener(onRuntimeMessage);
    }
    if (chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener(onStorageChanged);
    }
  }

  function detachListeners() {
    if (domReadyListener && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('DOMContentLoaded', domReadyListener);
      domReadyListener = null;
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('popstate', checkRouteChange);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('focus', onWindowFocus);
      window.removeEventListener('blur', onWindowBlur);
      if (window.documentPictureInPicture && typeof window.documentPictureInPicture.removeEventListener === 'function') {
        window.documentPictureInPicture.removeEventListener('enter', onPipEnter);
      }
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('freeze', onFreeze);
      document.removeEventListener('resume', onResume);
    }
    if (
      chrome.runtime &&
      chrome.runtime.onMessage &&
      typeof chrome.runtime.onMessage.removeListener === 'function'
    ) {
      chrome.runtime.onMessage.removeListener(onRuntimeMessage);
    }
    if (
      chrome.storage &&
      chrome.storage.onChanged &&
      typeof chrome.storage.onChanged.removeListener === 'function'
    ) {
      chrome.storage.onChanged.removeListener(onStorageChanged);
    }
  }

  function shutdown() {
    alive = false;
    cancelPendingWork();
    detachPipObserver();
    if (observer) {
      try {
        observer.disconnect();
      } catch {
        // Ignore disconnect errors during teardown.
      }
      observer = null;
      observedRoot = null;
    }
    if (pollInterval !== null) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
    if (toastHideTimer !== null) {
      clearTimeout(toastHideTimer);
      toastHideTimer = null;
    }
    detachListeners();
  }

  function startWatching() {
    attachListeners();
    ensureObserverHealthy('init');

    pollInterval = setInterval(() => {
      if (contextInvalidated) {
        shutdown();
        return;
      }
      checkRouteChange();
      ensureObserverHealthy('poll');
      if (registrationPending) {
        registerWithBackground('retry');
      }
      if (stateReady && tabEnabled && isMeetingPath(location.pathname)) {
        flushQueuedActionIfDue(false);
        scheduleScan();
      }
    }, FALLBACK_POLL_MS);
  }

  globalThis.__meetAutoAdmitController = {
    isAlive: () => alive && !contextInvalidated,
    refresh: () => {
      ensureObserverHealthy('reinject_guard');
      registerWithBackground('reinject_guard');
      if (stateReady && tabEnabled && isMeetingPath(location.pathname)) {
        scheduleScanImmediate();
      }
    },
    shutdown
  };

  startWatching();
  registerWithBackground('boot');
})();
