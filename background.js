'use strict';

if (typeof globalThis.MeetAutoAdmitShared === 'undefined' && typeof importScripts === 'function') {
  importScripts('shared.js');
}

const shared = globalThis.MeetAutoAdmitShared;
const {
  MESSAGE_TYPES,
  TAB_STATES,
  TAB_VISIBILITY_STATES,
  DIAG_EVENTS,
  ACTIVITY_TYPES,
  DEFAULT_SETTINGS,
  STORAGE_LOCAL_KEYS,
  SESSION_DEFAULTS,
  MAX_ACTIVITY_ENTRIES,
  MAX_DIAG_ENTRIES,
  sanitizeSettings,
  sanitizeStats,
  sanitizeTabRecord,
  sanitizeSessionState,
  sanitizeActivityEntry,
  sanitizeDiagEntry,
  validateMessagePayload,
  formatFriendlyError,
  formatActionMessage,
  isMeetRoomUrl
} = shared;

const RECONCILE_ALARM = 'meet-auto-admit-reconcile';
const RECONCILE_PERIOD_MINUTES = 1; // Compatible with Chrome 102+ (no keep-alive hack).
const MEET_URL_PATTERN = 'https://meet.google.com/*';
const WINDOW_ID_NONE =
  chrome.windows && typeof chrome.windows.WINDOW_ID_NONE === 'number'
    ? chrome.windows.WINDOW_ID_NONE
    : -1;

let operationChain = Promise.resolve();
const recoveringTabs = new Set(); // Per-turn deduplication only; never relied upon across restarts.

function withLock(fn) {
  const next = operationChain.then(fn, fn);
  operationChain = next.catch(() => {});
  return next;
}

function storageGet(area, keys) {
  return new Promise((resolve, reject) => {
    try {
      area.get(keys, (result) => {
        if (chrome.runtime.lastError) {
          reject(new Error(`storage: ${chrome.runtime.lastError.message}`));
          return;
        }
        resolve(result || {});
      });
    } catch (err) {
      reject(err);
    }
  });
}

function storageSet(area, value) {
  return new Promise((resolve, reject) => {
    try {
      area.set(value, () => {
        if (chrome.runtime.lastError) {
          reject(new Error(`storage: ${chrome.runtime.lastError.message}`));
          return;
        }
        resolve();
      });
    } catch (err) {
      reject(err);
    }
  });
}

function storageRemove(area, keys) {
  return new Promise((resolve, reject) => {
    try {
      area.remove(keys, () => {
        if (chrome.runtime.lastError) {
          reject(new Error(`storage: ${chrome.runtime.lastError.message}`));
          return;
        }
        resolve();
      });
    } catch (err) {
      reject(err);
    }
  });
}

function ignorePromiseRejection(maybePromise) {
  if (maybePromise && typeof maybePromise.catch === 'function') {
    maybePromise.catch(() => {});
  }
}

function applyBadge(enabled, tabId) {
  if (!chrome.action || typeof chrome.action.setBadgeText !== 'function') return;
  const isOn = Boolean(enabled);
  const scope = Number.isInteger(tabId) && tabId >= 0 ? { tabId } : {};
  try {
    ignorePromiseRejection(chrome.action.setBadgeText({ ...scope, text: isOn ? 'ON' : 'OFF' }));
    ignorePromiseRejection(chrome.action.setBadgeBackgroundColor({ ...scope, color: isOn ? '#16a34a' : '#64748b' }));
    if (typeof chrome.action.setBadgeTextColor === 'function') {
      ignorePromiseRejection(chrome.action.setBadgeTextColor({ ...scope, color: '#ffffff' }));
    }
  } catch {
    // Badge API failure must never break service worker logic.
  }
}

function clearTabBadge(tabId) {
  if (!chrome.action || typeof chrome.action.setBadgeText !== 'function') return;
  if (!Number.isInteger(tabId) || tabId < 0) return;
  try {
    ignorePromiseRejection(chrome.action.setBadgeText({ tabId, text: '' }));
  } catch {
    // Ignore badge cleanup errors on closed or replaced tabs.
  }
}

function clearRecoverableError(rec) {
  if (!rec || !rec.lastError) return;
  const code = rec.lastError.code;
  if (code === 'inject_failed' || code === 'background_unavailable') {
    rec.lastError = null;
    if (rec.state === TAB_STATES.ERROR) {
      rec.state = TAB_STATES.IDLE;
      rec.note = '';
    }
  }
}

function getSessionArea() {
  return chrome.storage && chrome.storage.session ? chrome.storage.session : null;
}

async function readLocalState() {
  const raw = await storageGet(chrome.storage.local, null);
  return {
    settings: sanitizeSettings(raw),
    stats: sanitizeStats(raw),
    raw
  };
}

async function readSessionState() {
  const area = getSessionArea();
  if (!area) return sanitizeSessionState(SESSION_DEFAULTS);
  const raw = await storageGet(area, null);
  return sanitizeSessionState(raw);
}

async function writeSessionState(session) {
  const area = getSessionArea();
  if (!area) return;
  await storageSet(area, sanitizeSessionState(session));
}

function getEffectiveEnabled(rec, settings) {
  if (rec && typeof rec.enabled === 'boolean') return rec.enabled;
  return Boolean(settings && settings.enabled);
}

function prependActivity(list, entry) {
  const safe = sanitizeActivityEntry(entry);
  if (!safe) return list;
  return [safe, ...list].slice(0, MAX_ACTIVITY_ENTRIES);
}

function appendDiag(session, event, message, tabId, now, dedupeWindowMs) {
  const list = Array.isArray(session.diagLog) ? session.diagLog : [];
  const windowMs = typeof dedupeWindowMs === 'number' ? dedupeWindowMs : 2000;
  const safeTabId = Number.isInteger(tabId) && tabId >= 0 ? tabId : null;

  if (windowMs > 0 && list.length > 0) {
    for (let i = 0; i < Math.min(list.length, 8); i += 1) {
      const prev = list[i];
      const prevTab = Number.isInteger(prev.tabId) ? prev.tabId : null;
      if (prev.event === event && prevTab === safeTabId && now - prev.timestamp < windowMs) {
        return false;
      }
    }
  }

  const entry = sanitizeDiagEntry({
    id: `dg_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    event,
    message,
    timestamp: now,
    ...(safeTabId !== null ? { tabId: safeTabId } : {})
  });
  if (!entry) return false;
  session.diagLog = [entry, ...list].slice(0, MAX_DIAG_ENTRIES);
  return true;
}

function isDuplicateRecent(list, type, tabId, windowMs, now) {
  if (!Array.isArray(list) || list.length === 0) return false;
  for (let i = 0; i < Math.min(list.length, 5); i += 1) {
    const item = list[i];
    if (
      item.type === type &&
      (tabId === null || item.tabId === tabId) &&
      now - item.timestamp < windowMs
    ) {
      return true;
    }
  }
  return false;
}

function ensureTabRecord(session, tabId, now) {
  const key = String(tabId);
  const existing = session.tabsById[key];
  if (existing) return existing;
  const created = sanitizeTabRecord(tabId, {
    tabId,
    state: TAB_STATES.IDLE,
    isMeetPage: true,
    connected: false,
    observerActive: false,
    visibilityState: TAB_VISIBILITY_STATES.UNKNOWN,
    windowFocused: null,
    discarded: false,
    sessionActions: 0,
    sessionConfirmed: 0,
    syncSeq: 0,
    note: '',
    updatedAt: now
  });
  session.tabsById[key] = created;
  return created;
}

function bumpTabSyncSeq(rec) {
  const prev = Number.isInteger(rec && rec.syncSeq) && rec.syncSeq >= 0 ? rec.syncSeq : 0;
  rec.syncSeq = prev + 1;
  return rec.syncSeq;
}

function sendTabMessage(tabId, message) {
  return new Promise((resolve) => {
    if (!chrome.tabs || typeof chrome.tabs.sendMessage !== 'function') {
      resolve({ ok: false, error: 'tabs_send_unavailable' });
      return;
    }
    try {
      chrome.tabs.sendMessage(tabId, message, (response) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          resolve({
            ok: false,
            error: chrome.runtime.lastError.message || 'receiving end does not exist'
          });
          return;
        }
        resolve(response || { ok: false, error: 'no_response' });
      });
    } catch (err) {
      resolve({ ok: false, error: err && err.message ? err.message : 'send_failed' });
    }
  });
}

function queryMeetTabs() {
  return new Promise((resolve) => {
    if (!chrome.tabs || typeof chrome.tabs.query !== 'function') {
      resolve([]);
      return;
    }
    try {
      chrome.tabs.query({ url: MEET_URL_PATTERN }, (tabs) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          resolve([]);
          return;
        }
        resolve(Array.isArray(tabs) ? tabs : []);
      });
    } catch {
      resolve([]);
    }
  });
}

function getTabById(tabId) {
  return new Promise((resolve) => {
    if (!chrome.tabs || typeof chrome.tabs.get !== 'function') {
      resolve(null);
      return;
    }
    try {
      chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(tab || null);
      });
    } catch {
      resolve(null);
    }
  });
}

function injectContentScripts(tabId) {
  return new Promise((resolve) => {
    if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') {
      resolve({ ok: false, error: 'scripting_unavailable' });
      return;
    }
    try {
      chrome.scripting.executeScript(
        {
          target: { tabId },
          files: ['shared.js', 'matcher.js', 'content.js']
        },
        () => {
          if (chrome.runtime && chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message || 'inject_failed' });
            return;
          }
          resolve({ ok: true });
        }
      );
    } catch (err) {
      resolve({ ok: false, error: err && err.message ? err.message : 'inject_failed' });
    }
  });
}

function isMissingReceiverError(errorText) {
  const lower = String(errorText || '').toLowerCase();
  return (
    lower.includes('receiving end does not exist') ||
    lower.includes('could not establish connection') ||
    lower.includes('no_response')
  );
}

async function pushSyncToTab(tabId, settings, rec) {
  if (!Number.isInteger(tabId) || tabId < 0) return { ok: false };
  const effectiveEnabled = getEffectiveEnabled(rec, settings);
  const syncSeq = Number.isInteger(rec && rec.syncSeq) && rec.syncSeq >= 0 ? rec.syncSeq : undefined;
  return sendTabMessage(tabId, {
    type: MESSAGE_TYPES.SYNC_TAB_STATE,
    payload: {
      tabId,
      enabled: effectiveEnabled,
      settings,
      ...(syncSeq !== undefined ? { syncSeq } : {}),
      ...(typeof (rec && rec.windowFocused) === 'boolean' ? { windowFocused: rec.windowFocused } : {})
    }
  });
}

async function sendScanNowIfEligible(tabId, options) {
  if (!Number.isInteger(tabId) || tabId < 0) return { ok: false, skipped: 'invalid_tab' };
  const opts = options || {};

  // Always re-read latest storage state outside the lock so stale callers never scan a disabled tab.
  const [{ settings }, session] = await Promise.all([readLocalState(), readSessionState()]);
  const rec = session.tabsById[String(tabId)];
  if (!rec || !rec.isMeetPage) return { ok: false, skipped: 'not_meet' };
  if (rec.discarded) return { ok: false, skipped: 'discarded' };
  if (!rec.connected) return { ok: false, skipped: 'disconnected' };
  if (!getEffectiveEnabled(rec, settings)) return { ok: false, skipped: 'disabled' };
  if (Number.isInteger(opts.expectedSeq) && rec.syncSeq > opts.expectedSeq) {
    return { ok: false, skipped: 'superseded' };
  }

  if (opts.verifyLiveTab) {
    const liveTab = await getTabById(tabId);
    if (!liveTab || liveTab.discarded || !isMeetRoomUrl(liveTab.url || '')) {
      return { ok: false, skipped: 'tab_ineligible' };
    }
  }

  return sendTabMessage(tabId, {
    type: MESSAGE_TYPES.SCAN_NOW,
    payload: {}
  });
}

function shouldSendFollowUpScan(reason, syncRes, scanNowOpt) {
  if (scanNowOpt === false) return false;
  if (syncRes && syncRes.stale === true) return false;
  if (!syncRes || syncRes.ok !== true) return true;
  // SYNC_TAB_STATE already schedules an immediate scan; only send explicit SCAN_NOW on recovery/alarm/manual checks.
  return reason === 'alarm' || reason === 'manual_recover';
}

async function ensureContentScriptReady(tabId, options) {
  if (!Number.isInteger(tabId) || tabId < 0) return { ok: false, reason: 'invalid_tab' };
  const opts = options || {};
  if (recoveringTabs.has(tabId) && !opts.force) {
    return { ok: true, skipped: 'in_progress' };
  }

  recoveringTabs.add(tabId);
  try {
    const tab = opts.tab || (await getTabById(tabId));
    const now = Date.now();

    if (tab) {
      if (tab.url && !isMeetRoomUrl(tab.url)) {
        await withLock(async () => {
          const session = await readSessionState();
          const key = String(tabId);
          if (Object.prototype.hasOwnProperty.call(session.tabsById, key)) {
            delete session.tabsById[key];
            await writeSessionState(session);
          }
        });
        clearTabBadge(tabId);
        return { ok: false, reason: 'not_meet_room' };
      }

      if (tab.discarded) {
        await withLock(async () => {
          const session = await readSessionState();
          const rec = ensureTabRecord(session, tabId, now);
          const wasDiscarded = rec.discarded;
          rec.isMeetPage = true;
          rec.discarded = true;
          rec.connected = false;
          rec.observerActive = false;
          rec.visibilityState = TAB_VISIBILITY_STATES.DISCARDED;
          rec.note = 'Tab discarded by Chrome';
          rec.updatedAt = now;
          if (!wasDiscarded) {
            appendDiag(session, DIAG_EVENTS.TAB_DISCARDED, 'Meet tab discarded by Chrome', tabId, now, 10000);
          }
          await writeSessionState(session);
        });
        return { ok: false, reason: 'discarded' };
      }
    }

    const ping = await sendTabMessage(tabId, {
      type: MESSAGE_TYPES.PING_CONTENT,
      payload: {}
    });

    if (ping && ping.ok === true) {
      const syncInfo = await withLock(async () => {
        const [{ settings }, session] = await Promise.all([readLocalState(), readSessionState()]);
        const rec = ensureTabRecord(session, tabId, now);
        const wasDisconnected = !rec.connected;
        rec.isMeetPage = typeof ping.isMeetPage === 'boolean' ? ping.isMeetPage : true;
        rec.connected = true;
        rec.discarded = false;
        if (typeof ping.observerActive === 'boolean') rec.observerActive = ping.observerActive;
        if (ping.visibilityState && Object.values(TAB_VISIBILITY_STATES).includes(ping.visibilityState)) {
          rec.visibilityState = ping.visibilityState;
        }
        if (typeof ping.windowFocused === 'boolean') rec.windowFocused = ping.windowFocused;
        if (Number.isFinite(Number(ping.lastDomObservationAt)) && Number(ping.lastDomObservationAt) > 0) {
          rec.lastDomObservationAt = Math.floor(Number(ping.lastDomObservationAt));
        }
        if (Number.isFinite(Number(ping.lastActionAt)) && Number(ping.lastActionAt) > 0) {
          rec.lastActionAt = Math.floor(Number(ping.lastActionAt));
        }
        if (ping.lastActionKind === 'admit' || ping.lastActionKind === 'admitAll') {
          rec.lastActionKind = ping.lastActionKind;
        }
        rec.lastHeartbeatAt = now;
        rec.updatedAt = now;
        clearRecoverableError(rec);

        const enabled = getEffectiveEnabled(rec, settings);
        if (!enabled) {
          rec.state = TAB_STATES.PAUSED;
          rec.note = 'Automation is paused';
        } else if (rec.state === TAB_STATES.IDLE || rec.note === 'Tab discarded by Chrome') {
          rec.state = TAB_STATES.WAITING;
          rec.note = 'Waiting for participants';
        }

        if (wasDisconnected) {
          appendDiag(session, DIAG_EVENTS.CONTENT_CONNECTED, 'Content script connected', tabId, now, 10000);
        }
        bumpTabSyncSeq(rec);
        await writeSessionState(session);
        return { settings, rec: { ...rec }, enabled };
      });

      applyBadge(syncInfo.enabled, tabId);
      const syncRes = await pushSyncToTab(tabId, syncInfo.settings, syncInfo.rec);
      if (syncInfo.enabled && !syncInfo.rec.discarded && shouldSendFollowUpScan(opts.reason, syncRes, opts.scanNow)) {
        await sendScanNowIfEligible(tabId, { expectedSeq: syncInfo.rec.syncSeq });
      }
      return { ok: true, recovered: false, enabled: syncInfo.enabled };
    }

    if (!isMissingReceiverError(ping && ping.error)) {
      return { ok: false, reason: ping ? ping.error : 'ping_failed' };
    }

    const injectRes = await injectContentScripts(tabId);
    if (!injectRes.ok) {
      await withLock(async () => {
        const session = await readSessionState();
        const rec = ensureTabRecord(session, tabId, now);
        rec.connected = false;
        rec.observerActive = false;
        const friendly = formatFriendlyError(injectRes.error);
        rec.lastError = {
          code: friendly.code === 'unexpected_error' ? 'inject_failed' : friendly.code,
          message: friendly.message,
          timestamp: now
        };
        rec.updatedAt = now;
        appendDiag(
          session,
          DIAG_EVENTS.ERROR,
          `Content script recovery failed: ${friendly.message}`,
          tabId,
          now,
          15000
        );
        await writeSessionState(session);
      });
      return { ok: false, reason: injectRes.error };
    }

    const syncInfo = await withLock(async () => {
      const [{ settings }, session] = await Promise.all([readLocalState(), readSessionState()]);
      const rec = ensureTabRecord(session, tabId, now);
      rec.isMeetPage = true;
      rec.connected = true;
      rec.discarded = false;
      rec.lastHeartbeatAt = now;
      rec.updatedAt = now;
      bumpTabSyncSeq(rec);
      appendDiag(session, DIAG_EVENTS.CONTENT_INJECTED, 'Content script injected (recovery)', tabId, now, 5000);
      await writeSessionState(session);
      return { settings, rec: { ...rec }, enabled: getEffectiveEnabled(rec, settings) };
    });

    applyBadge(syncInfo.enabled, tabId);
    const syncRes = await pushSyncToTab(tabId, syncInfo.settings, syncInfo.rec);
    if (syncInfo.enabled && !syncInfo.rec.discarded && shouldSendFollowUpScan(opts.reason, syncRes, opts.scanNow)) {
      await sendScanNowIfEligible(tabId, { expectedSeq: syncInfo.rec.syncSeq });
    }
    return { ok: true, recovered: true, enabled: syncInfo.enabled };
  } finally {
    recoveringTabs.delete(tabId);
  }
}

async function discoverAndReconcileTabs(reason) {
  if (!chrome.tabs || typeof chrome.tabs.query !== 'function') {
    return [];
  }
  const tabs = await queryMeetTabs();
  const liveRoomTabs = [];
  const liveRoomIds = new Set();

  for (const tab of tabs) {
    if (!tab || !Number.isInteger(tab.id) || tab.id < 0) continue;
    if (isMeetRoomUrl(tab.url || '')) {
      liveRoomTabs.push(tab);
      liveRoomIds.add(tab.id);
    }
  }

  const now = Date.now();
  await withLock(async () => {
    const [{ settings }, session] = await Promise.all([readLocalState(), readSessionState()]);
    let changed = false;

    for (const key of Object.keys(session.tabsById)) {
      const id = Number(key);
      if (tabs.length > 0 || reason === 'alarm' || reason === 'startup' || reason === 'install') {
        if (!liveRoomIds.has(id)) {
          delete session.tabsById[key];
          clearTabBadge(id);
          changed = true;
        }
      }
    }

    for (const tab of liveRoomTabs) {
      const existed = Object.prototype.hasOwnProperty.call(session.tabsById, String(tab.id));
      const rec = ensureTabRecord(session, tab.id, now);
      if (!existed) {
        appendDiag(session, DIAG_EVENTS.MEET_DETECTED, 'Meet tab detected', tab.id, now, 5000);
        changed = true;
      }
      rec.isMeetPage = true;
      if (tab.discarded) {
        if (!rec.discarded) {
          appendDiag(session, DIAG_EVENTS.TAB_DISCARDED, 'Meet tab discarded by Chrome', tab.id, now, 10000);
        }
        rec.discarded = true;
        rec.connected = false;
        rec.observerActive = false;
        rec.visibilityState = TAB_VISIBILITY_STATES.DISCARDED;
        rec.note = 'Tab discarded by Chrome';
        rec.updatedAt = now;
        changed = true;
      }
      applyBadge(getEffectiveEnabled(rec, settings), tab.id);
    }

    if (changed) {
      await writeSessionState(session);
    }
  });

  // Check/recover each non-discarded Meet tab outside the storage lock.
  for (const tab of liveRoomTabs) {
    if (!tab.discarded) {
      await ensureContentScriptReady(tab.id, { tab, reason });
    }
  }

  return liveRoomTabs.map((t) => t.id);
}

function ensureReconcileAlarm() {
  if (!chrome.alarms || typeof chrome.alarms.create !== 'function') return;
  const createAlarm = () => {
    try {
      chrome.alarms.create(RECONCILE_ALARM, { periodInMinutes: RECONCILE_PERIOD_MINUTES });
    } catch {
      // Ignore alarm registration errors on restricted runtimes.
    }
  };
  try {
    if (typeof chrome.alarms.get === 'function') {
      chrome.alarms.get(RECONCILE_ALARM, (existing) => {
        if (chrome.runtime && chrome.runtime.lastError) return;
        if (!existing) {
          createAlarm();
        }
      });
      return;
    }
    createAlarm();
  } catch {
    // Ignore alarm registration errors on restricted runtimes.
  }
}

async function initializeOrMigrate() {
  const { settings, stats, raw } = await readLocalState();
  const payload = {};

  for (const key of STORAGE_LOCAL_KEYS) {
    payload[key] = key in settings ? settings[key] : stats[key];
  }

  await storageSet(chrome.storage.local, payload);

  // Clean up legacy v1.0.0 keys that could hold old participant names
  const legacyKeys = [];
  if (Object.prototype.hasOwnProperty.call(raw, 'admittedCount')) legacyKeys.push('admittedCount');
  if (Object.prototype.hasOwnProperty.call(raw, 'recentEvents')) legacyKeys.push('recentEvents');
  if (legacyKeys.length > 0) {
    await storageRemove(chrome.storage.local, legacyKeys);
  }

  applyBadge(settings.enabled);
}

async function syncBadgeFromStorage() {
  try {
    const raw = await storageGet(chrome.storage.local, { enabled: DEFAULT_SETTINGS.enabled });
    applyBadge(typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_SETTINGS.enabled);
  } catch {
    applyBadge(DEFAULT_SETTINGS.enabled);
  }
}

async function handleMessage(type, payload, sender) {
  const tabId =
    sender && sender.tab && Number.isInteger(sender.tab.id) && sender.tab.id >= 0
      ? sender.tab.id
      : null;
  const now = Date.now();

  switch (type) {
    case MESSAGE_TYPES.GET_STATE: {
      const [{ settings, stats }, session] = await Promise.all([
        readLocalState(),
        readSessionState()
      ]);
      return { ok: true, settings, stats, session };
    }

    case MESSAGE_TYPES.REGISTER_TAB: {
      const [{ settings }, session] = await Promise.all([readLocalState(), readSessionState()]);
      if (tabId === null) {
        return {
          ok: true,
          tabId: null,
          enabled: settings.enabled,
          settings
        };
      }

      if (!payload.isMeetPage) {
        const key = String(tabId);
        if (Object.prototype.hasOwnProperty.call(session.tabsById, key)) {
          delete session.tabsById[key];
          await writeSessionState(session);
        }
        clearTabBadge(tabId);
        return {
          ok: true,
          tabId,
          enabled: settings.enabled,
          settings
        };
      }

      const existed = Object.prototype.hasOwnProperty.call(session.tabsById, String(tabId));
      const rec = ensureTabRecord(session, tabId, now);
      const wasObserverActive = rec.observerActive;
      const wasConnected = rec.connected;

      rec.isMeetPage = true;
      rec.connected = true;
      rec.discarded = false;
      rec.observerActive = payload.observerActive;
      rec.visibilityState = payload.visibilityState;
      if (typeof payload.windowFocused === 'boolean') rec.windowFocused = payload.windowFocused;
      if (payload.lastDomObservationAt) rec.lastDomObservationAt = payload.lastDomObservationAt;
      if (payload.lastActionAt) rec.lastActionAt = payload.lastActionAt;
      if (payload.lastActionKind) rec.lastActionKind = payload.lastActionKind;
      rec.lastHeartbeatAt = now;
      rec.updatedAt = now;
      clearRecoverableError(rec);

      const effectiveEnabled = getEffectiveEnabled(rec, settings);
      rec.state = effectiveEnabled
        ? (rec.state === TAB_STATES.PAUSED || rec.state === TAB_STATES.IDLE ? TAB_STATES.WAITING : rec.state)
        : TAB_STATES.PAUSED;
      rec.note = effectiveEnabled
        ? (rec.note === 'Automation is paused' || !rec.note ? 'Waiting for participants' : rec.note)
        : 'Automation is paused';

      if (!existed) {
        appendDiag(session, DIAG_EVENTS.MEET_DETECTED, 'Meet tab detected', tabId, now, 5000);
      }
      if (!wasConnected || payload.reason === 'resume' || payload.reason === 'pageshow') {
        appendDiag(
          session,
          payload.reason === 'resume' ? DIAG_EVENTS.TAB_RESUMED : DIAG_EVENTS.CONTENT_CONNECTED,
          payload.reason === 'resume' ? 'Meet tab resumed; content script connected' : 'Content script connected',
          tabId,
          now,
          5000
        );
      }
      if (payload.observerActive && !wasObserverActive) {
        appendDiag(session, DIAG_EVENTS.OBSERVER_INITIALIZED, 'DOM observer initialized', tabId, now, 5000);
      }

      const syncSeq = bumpTabSyncSeq(rec);
      await writeSessionState(session);
      applyBadge(effectiveEnabled, tabId);
      return {
        ok: true,
        tabId,
        enabled: effectiveEnabled,
        settings,
        windowFocused: rec.windowFocused,
        syncSeq
      };
    }

    case MESSAGE_TYPES.SET_TAB_ENABLED: {
      const [{ settings, stats }, session] = await Promise.all([
        readLocalState(),
        readSessionState()
      ]);
      const targetTabId = payload.tabId;
      const rec = ensureTabRecord(session, targetTabId, now);
      const prevEnabled = getEffectiveEnabled(rec, settings);

      rec.enabled = payload.enabled;
      rec.isMeetPage = true;
      rec.state = payload.enabled ? TAB_STATES.WAITING : TAB_STATES.PAUSED;
      rec.note = payload.enabled ? 'Waiting for participants' : 'Automation is paused';
      rec.updatedAt = now;
      bumpTabSyncSeq(rec);

      const localUpdates = {};
      if (prevEnabled !== payload.enabled) {
        localUpdates.recentActivity = prependActivity(stats.recentActivity, {
          id: `tcfg_${now.toString(36)}`,
          type: payload.enabled
            ? ACTIVITY_TYPES.AUTOMATION_ENABLED
            : ACTIVITY_TYPES.AUTOMATION_PAUSED,
          count: 0,
          status: payload.enabled ? 'active' : 'paused',
          message: payload.enabled ? 'Automation enabled for tab' : 'Automation paused for tab',
          timestamp: now,
          tabId: targetTabId
        });
        appendDiag(
          session,
          payload.enabled ? DIAG_EVENTS.TAB_ENABLED : DIAG_EVENTS.TAB_PAUSED,
          payload.enabled ? 'Meeting automation enabled' : 'Meeting automation paused',
          targetTabId,
          now,
          1000
        );
      }

      await Promise.all([
        Object.keys(localUpdates).length > 0 ? storageSet(chrome.storage.local, localUpdates) : Promise.resolve(),
        writeSessionState(session)
      ]);
      applyBadge(payload.enabled, targetTabId);

      // Return sync instruction so caller runs sendMessage outside the storage lock.
      return {
        ok: true,
        tabId: targetTabId,
        enabled: payload.enabled,
        _syncTargets: [{ tabId: targetTabId, settings, rec: { ...rec } }]
      };
    }

    case MESSAGE_TYPES.UPDATE_SETTINGS: {
      const [{ settings, stats }, session] = await Promise.all([
        readLocalState(),
        readSessionState()
      ]);
      const nextSettings = sanitizeSettings({ ...settings, ...payload });
      const updates = { ...nextSettings };
      const enabledChanged =
        Object.prototype.hasOwnProperty.call(payload, 'enabled') &&
        payload.enabled !== settings.enabled;

      const syncTargets = [];
      let sessionChanged = false;

      if (enabledChanged) {
        const eventType = nextSettings.enabled
          ? ACTIVITY_TYPES.AUTOMATION_ENABLED
          : ACTIVITY_TYPES.AUTOMATION_PAUSED;
        updates.recentActivity = prependActivity(stats.recentActivity, {
          id: `cfg_${now.toString(36)}`,
          type: eventType,
          count: 0,
          status: nextSettings.enabled ? 'active' : 'paused',
          message: nextSettings.enabled ? 'Automation enabled' : 'Automation paused',
          timestamp: now
        });
      }

      for (const key of Object.keys(session.tabsById)) {
        const rec = session.tabsById[key];
        if (!rec || !rec.isMeetPage) continue;
        const targetId = Number(key);
        if (enabledChanged && rec.enabled === null) {
          rec.state = nextSettings.enabled ? TAB_STATES.WAITING : TAB_STATES.PAUSED;
          rec.note = nextSettings.enabled ? 'Waiting for participants' : 'Automation is paused';
          rec.updatedAt = now;
          appendDiag(
            session,
            nextSettings.enabled ? DIAG_EVENTS.TAB_ENABLED : DIAG_EVENTS.TAB_PAUSED,
            nextSettings.enabled ? 'Automation enabled (default)' : 'Automation paused (default)',
            targetId,
            now,
            1000
          );
          applyBadge(nextSettings.enabled, targetId);
          sessionChanged = true;
        }
        if (!rec.discarded) {
          bumpTabSyncSeq(rec);
          sessionChanged = true;
          syncTargets.push({ tabId: targetId, settings: nextSettings, rec: { ...rec } });
        }
      }

      await Promise.all([
        storageSet(chrome.storage.local, updates),
        sessionChanged ? writeSessionState(session) : Promise.resolve()
      ]);
      applyBadge(nextSettings.enabled);
      return { ok: true, settings: nextSettings, _syncTargets: syncTargets };
    }

    case MESSAGE_TYPES.REPORT_ACTION: {
      const [{ stats }, session] = await Promise.all([readLocalState(), readSessionState()]);
      if (session.pendingActions[payload.actionId]) {
        return { ok: true, duplicate: true };
      }

      const count = payload.count;
      const msg = formatActionMessage(payload.kind, count);
      const nextTotal = stats.totalActionsPerformed + count;
      const nextActivity = prependActivity(stats.recentActivity, {
        id: payload.actionId,
        type: ACTIVITY_TYPES.ACTION_PERFORMED,
        count,
        status: 'action_performed',
        message: msg,
        timestamp: now,
        ...(tabId !== null ? { tabId } : {})
      });

      session.sessionActions += count;
      session.pendingActions[payload.actionId] = {
        count,
        status: 'action_performed',
        tabId,
        timestamp: now
      };

      if (tabId !== null) {
        const rec = ensureTabRecord(session, tabId, now);
        rec.state = TAB_STATES.ACTION_PERFORMED;
        rec.isMeetPage = true;
        rec.connected = true;
        rec.sessionActions += count;
        rec.lastActionAt = now;
        rec.lastActionKind = payload.kind;
        rec.note = msg;
        rec.updatedAt = now;
      }

      appendDiag(session, DIAG_EVENTS.ACTION_PERFORMED, msg, tabId, now, 0);

      await Promise.all([
        storageSet(chrome.storage.local, {
          totalActionsPerformed: nextTotal,
          recentActivity: nextActivity
        }),
        writeSessionState(session)
      ]);
      return { ok: true, duplicate: false };
    }

    case MESSAGE_TYPES.CONFIRM_ACTION: {
      const [{ stats }, session] = await Promise.all([readLocalState(), readSessionState()]);
      const pending = session.pendingActions[payload.actionId];
      if (!pending || pending.status === 'confirmed') {
        return { ok: true, duplicate: true };
      }

      const count = pending.count;
      pending.status = 'confirmed';
      pending.timestamp = now;

      const nextConfirmed = Math.min(stats.totalConfirmed + count, stats.totalActionsPerformed);
      session.sessionConfirmed = Math.min(session.sessionConfirmed + count, session.sessionActions);

      const confirmMsg =
        count > 1
          ? `Confirmed (${count} participants)`
          : 'Confirmed (prompt cleared)';

      let updatedExisting = false;
      const nextActivity = stats.recentActivity.map((item) => {
        if (item.id === payload.actionId) {
          updatedExisting = true;
          return {
            ...item,
            type: ACTIVITY_TYPES.CONFIRMED,
            status: 'confirmed',
            message: confirmMsg,
            timestamp: now
          };
        }
        return item;
      });

      const finalActivity = updatedExisting
        ? nextActivity
        : prependActivity(nextActivity, {
            id: payload.actionId,
            type: ACTIVITY_TYPES.CONFIRMED,
            count,
            status: 'confirmed',
            message: confirmMsg,
            timestamp: now,
            ...(tabId !== null ? { tabId } : {})
          });

      if (tabId !== null) {
        const rec = ensureTabRecord(session, tabId, now);
        rec.state = TAB_STATES.CONFIRMED;
        rec.sessionConfirmed = Math.min(rec.sessionConfirmed + count, rec.sessionActions);
        rec.note = confirmMsg;
        rec.updatedAt = now;
      }

      appendDiag(session, DIAG_EVENTS.ACTION_CONFIRMED, confirmMsg, tabId, now, 0);

      await Promise.all([
        storageSet(chrome.storage.local, {
          totalConfirmed: nextConfirmed,
          recentActivity: finalActivity
        }),
        writeSessionState(session)
      ]);
      return { ok: true, duplicate: false };
    }

    case MESSAGE_TYPES.ACTION_STILL_VISIBLE: {
      const [{ stats }, session] = await Promise.all([readLocalState(), readSessionState()]);
      const pending = session.pendingActions[payload.actionId];
      if (!pending || pending.status === 'confirmed' || pending.status === 'still_visible') {
        return { ok: true, duplicate: true };
      }

      pending.status = 'still_visible';
      pending.timestamp = now;

      const warnMsg = 'Admission prompt still visible after click';
      let found = false;
      const nextActivity = stats.recentActivity.map((item) => {
        if (item.id === payload.actionId) {
          found = true;
          return {
            ...item,
            type: ACTIVITY_TYPES.STILL_VISIBLE,
            status: 'still_visible',
            message: warnMsg,
            timestamp: now
          };
        }
        return item;
      });

      const finalActivity = found
        ? nextActivity
        : prependActivity(nextActivity, {
            id: payload.actionId,
            type: ACTIVITY_TYPES.STILL_VISIBLE,
            count: pending.count,
            status: 'still_visible',
            message: warnMsg,
            timestamp: now,
            ...(tabId !== null ? { tabId } : {})
          });

      if (tabId !== null) {
        const rec = ensureTabRecord(session, tabId, now);
        rec.state = TAB_STATES.UI_WARNING;
        rec.note = warnMsg;
        rec.updatedAt = now;
      }

      appendDiag(session, DIAG_EVENTS.ACTION_STILL_VISIBLE, warnMsg, tabId, now, 3000);

      await Promise.all([
        storageSet(chrome.storage.local, { recentActivity: finalActivity }),
        writeSessionState(session)
      ]);
      return { ok: true };
    }

    case MESSAGE_TYPES.REPORT_VIEW_ALL: {
      const [{ stats }, session] = await Promise.all([readLocalState(), readSessionState()]);
      if (!isDuplicateRecent(stats.recentActivity, ACTIVITY_TYPES.VIEW_ALL_OPENED, tabId, 5000, now)) {
        const nextActivity = prependActivity(stats.recentActivity, {
          id: `va_${now.toString(36)}`,
          type: ACTIVITY_TYPES.VIEW_ALL_OPENED,
          count: 0,
          status: 'view_all_opened',
          message: 'Waiting list opened',
          timestamp: now,
          ...(tabId !== null ? { tabId } : {})
        });
        appendDiag(session, DIAG_EVENTS.VIEW_ALL_OPENED, 'Waiting list opened', tabId, now, 5000);
        await Promise.all([
          storageSet(chrome.storage.local, { recentActivity: nextActivity }),
          writeSessionState(session)
        ]);
      }
      return { ok: true };
    }

    case MESSAGE_TYPES.REPORT_TAB_STATUS: {
      const [{ stats }, session] = await Promise.all([readLocalState(), readSessionState()]);
      if (tabId !== null) {
        const rec = ensureTabRecord(session, tabId, now);
        rec.state = payload.state;
        rec.isMeetPage = payload.isMeetPage;
        rec.connected = true;
        rec.discarded = false;
        rec.note = payload.note;
        rec.lastHeartbeatAt = now;
        rec.updatedAt = now;
        if (typeof payload.observerActive === 'boolean') rec.observerActive = payload.observerActive;
        if (payload.visibilityState) rec.visibilityState = payload.visibilityState;
        if (typeof payload.windowFocused === 'boolean') rec.windowFocused = payload.windowFocused;
        if (payload.lastDomObservationAt) rec.lastDomObservationAt = payload.lastDomObservationAt;
        await writeSessionState(session);
      }

      if (payload.logEvent && payload.note) {
        const actType =
          payload.state === TAB_STATES.UI_WARNING
            ? ACTIVITY_TYPES.UI_WARNING
            : payload.state === TAB_STATES.ERROR
              ? ACTIVITY_TYPES.ERROR
              : ACTIVITY_TYPES.WAITING;
        if (!isDuplicateRecent(stats.recentActivity, actType, tabId, 60000, now)) {
          const nextActivity = prependActivity(stats.recentActivity, {
            id: `st_${now.toString(36)}`,
            type: actType,
            count: 0,
            status: payload.state,
            message: payload.note,
            timestamp: now,
            ...(tabId !== null ? { tabId } : {})
          });
          await storageSet(chrome.storage.local, { recentActivity: nextActivity });
        }
      }
      return { ok: true };
    }

    case MESSAGE_TYPES.REPORT_DIAG: {
      const session = await readSessionState();
      if (tabId !== null) {
        const rec = ensureTabRecord(session, tabId, now);
        rec.connected = true;
        rec.lastHeartbeatAt = now;
        rec.updatedAt = now;
        if (typeof payload.observerActive === 'boolean') rec.observerActive = payload.observerActive;
        if (payload.visibilityState) {
          rec.visibilityState = payload.visibilityState;
          if (payload.visibilityState !== TAB_VISIBILITY_STATES.DISCARDED) {
            rec.discarded = false;
          }
        }
        if (payload.lastDomObservationAt) rec.lastDomObservationAt = payload.lastDomObservationAt;
      }
      const dedupeMs =
        payload.event === DIAG_EVENTS.WAITING_DETECTED
          ? 5000
          : payload.event === DIAG_EVENTS.OBSERVER_INITIALIZED
            ? 5000
            : 2500;
      appendDiag(session, payload.event, payload.message, tabId, now, dedupeMs);
      await writeSessionState(session);
      return { ok: true };
    }

    case MESSAGE_TYPES.CLEAR_DIAG_LOG: {
      const session = await readSessionState();
      session.diagLog = [];
      await writeSessionState(session);
      return { ok: true };
    }

    case MESSAGE_TYPES.REPORT_ERROR: {
      const [{ stats }, session] = await Promise.all([readLocalState(), readSessionState()]);
      const lastError = {
        code: payload.code,
        message: payload.message,
        timestamp: now
      };
      const updates = { lastError };
      if (!isDuplicateRecent(stats.recentActivity, ACTIVITY_TYPES.ERROR, tabId, 30000, now)) {
        updates.recentActivity = prependActivity(stats.recentActivity, {
          id: `err_${now.toString(36)}`,
          type: ACTIVITY_TYPES.ERROR,
          count: 0,
          status: 'error',
          message: payload.message,
          timestamp: now,
          ...(tabId !== null ? { tabId } : {})
        });
      }
      if (tabId !== null) {
        const rec = ensureTabRecord(session, tabId, now);
        rec.state = TAB_STATES.ERROR;
        rec.lastError = lastError;
        rec.note = payload.message;
        rec.updatedAt = now;
      }
      appendDiag(session, DIAG_EVENTS.ERROR, payload.message, tabId, now, 10000);
      await Promise.all([
        storageSet(chrome.storage.local, updates),
        writeSessionState(session)
      ]);
      return { ok: true };
    }

    case MESSAGE_TYPES.RESET_COUNTERS: {
      const [{ stats }, session] = await Promise.all([readLocalState(), readSessionState()]);
      const scope = payload.scope;

      const localUpdates = {};
      if (scope === 'total' || scope === 'all') {
        localUpdates.totalActionsPerformed = 0;
        localUpdates.totalConfirmed = 0;
      }

      if (scope === 'session' || scope === 'all') {
        session.sessionActions = 0;
        session.sessionConfirmed = 0;
        session.pendingActions = {};
        for (const key of Object.keys(session.tabsById)) {
          session.tabsById[key].sessionActions = 0;
          session.tabsById[key].sessionConfirmed = 0;
        }
        await writeSessionState(session);
      }

      const label =
        scope === 'total'
          ? 'Total counters reset'
          : scope === 'session'
            ? 'Session counters reset'
            : 'All counters reset';

      localUpdates.recentActivity = prependActivity(stats.recentActivity, {
        id: `rst_${now.toString(36)}`,
        type: ACTIVITY_TYPES.COUNTERS_RESET,
        count: 0,
        status: 'reset',
        message: label,
        timestamp: now
      });

      await storageSet(chrome.storage.local, localUpdates);
      return { ok: true };
    }

    case MESSAGE_TYPES.CLEAR_ACTIVITY: {
      await storageSet(chrome.storage.local, {
        recentActivity: [],
        lastError: null
      });
      return { ok: true };
    }

    default:
      return { ok: false, error: 'Unsupported message type.' };
  }
}

// --- Extension & Browser Lifecycle Events (strictly event-driven) ---

chrome.runtime.onInstalled.addListener(() => {
  ensureReconcileAlarm();
  withLock(initializeOrMigrate)
    .then(() => discoverAndReconcileTabs('install'))
    .catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  ensureReconcileAlarm();
  syncBadgeFromStorage();
  discoverAndReconcileTabs('startup').catch(() => {});
});

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === RECONCILE_ALARM) {
      discoverAndReconcileTabs('alarm').catch(() => {});
    }
  });
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes.enabled) {
    applyBadge(changes.enabled.newValue);
  }
});

if (chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (!Number.isInteger(tabId) || tabId < 0) return;
    const info = changeInfo || {};
    const urlStr = info.url || (tab && tab.url) || '';
    const now = Date.now();

    if (info.discarded === true) {
      withLock(async () => {
        const session = await readSessionState();
        const key = String(tabId);
        if (!Object.prototype.hasOwnProperty.call(session.tabsById, key) && !isMeetRoomUrl(urlStr)) {
          return;
        }
        const rec = ensureTabRecord(session, tabId, now);
        rec.isMeetPage = true;
        rec.discarded = true;
        rec.connected = false;
        rec.observerActive = false;
        rec.visibilityState = TAB_VISIBILITY_STATES.DISCARDED;
        rec.note = 'Tab discarded by Chrome';
        rec.updatedAt = now;
        appendDiag(session, DIAG_EVENTS.TAB_DISCARDED, 'Meet tab discarded by Chrome', tabId, now, 5000);
        await writeSessionState(session);
      }).catch(() => {});
      return;
    }

    if (info.discarded === false && isMeetRoomUrl(urlStr)) {
      withLock(async () => {
        const session = await readSessionState();
        const rec = ensureTabRecord(session, tabId, now);
        rec.discarded = false;
        rec.updatedAt = now;
        appendDiag(session, DIAG_EVENTS.TAB_RESUMED, 'Meet tab restored from discard', tabId, now, 5000);
        await writeSessionState(session);
      })
        .then(() => ensureContentScriptReady(tabId, { tab, reason: 'undiscarded' }))
        .catch(() => {});
      return;
    }

    if (typeof info.url === 'string') {
      if (isMeetRoomUrl(info.url)) {
        withLock(async () => {
          const session = await readSessionState();
          const existed = Object.prototype.hasOwnProperty.call(session.tabsById, String(tabId));
          const rec = ensureTabRecord(session, tabId, now);
          rec.isMeetPage = true;
          rec.updatedAt = now;
          if (!existed) {
            appendDiag(session, DIAG_EVENTS.MEET_DETECTED, 'Meet tab detected', tabId, now, 5000);
          }
          await writeSessionState(session);
        })
          .then(() => ensureContentScriptReady(tabId, { tab, reason: 'url_change' }))
          .catch(() => {});
      } else {
        withLock(async () => {
          const session = await readSessionState();
          const key = String(tabId);
          if (Object.prototype.hasOwnProperty.call(session.tabsById, key)) {
            delete session.tabsById[key];
            appendDiag(session, DIAG_EVENTS.TAB_CLOSED, 'Meet tab left meeting room', tabId, now, 3000);
            await writeSessionState(session);
            clearTabBadge(tabId);
          }
        }).catch(() => {});
      }
      return;
    }

    if (info.status === 'complete' && isMeetRoomUrl(urlStr) && !(tab && tab.discarded)) {
      ensureContentScriptReady(tabId, { tab, reason: 'load_complete' }).catch(() => {});
    }
  });
}

if (chrome.tabs && chrome.tabs.onActivated) {
  chrome.tabs.onActivated.addListener((activeInfo) => {
    const tabId = activeInfo && activeInfo.tabId;
    if (!Number.isInteger(tabId) || tabId < 0) return;

    (async () => {
      const liveTab = await getTabById(tabId);
      if (!liveTab || !isMeetRoomUrl(liveTab.url || '')) {
        await withLock(async () => {
          const session = await readSessionState();
          const key = String(tabId);
          if (Object.prototype.hasOwnProperty.call(session.tabsById, key)) {
            delete session.tabsById[key];
            await writeSessionState(session);
            clearTabBadge(tabId);
          }
        });
        return;
      }

      if (liveTab.discarded) {
        await ensureContentScriptReady(tabId, { tab: liveTab, reason: 'activated' });
        return;
      }

      const [{ settings }, session] = await Promise.all([readLocalState(), readSessionState()]);
      const rec = session.tabsById[String(tabId)];
      if (rec && rec.isMeetPage) {
        applyBadge(getEffectiveEnabled(rec, settings), tabId);
        if (rec.discarded || !rec.connected || !rec.observerActive) {
          await ensureContentScriptReady(tabId, { tab: liveTab, reason: 'activated' });
        } else {
          await sendScanNowIfEligible(tabId, { expectedSeq: rec.syncSeq });
        }
        return;
      }

      await ensureContentScriptReady(tabId, { tab: liveTab, reason: 'activated' });
    })().catch(() => {});
  });
}

if (chrome.tabs && chrome.tabs.onReplaced) {
  chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
    const now = Date.now();
    withLock(async () => {
      const [{ settings }, session] = await Promise.all([readLocalState(), readSessionState()]);
      const oldKey = String(removedTabId);
      const oldRec = Object.prototype.hasOwnProperty.call(session.tabsById, oldKey)
        ? session.tabsById[oldKey]
        : null;
      if (oldRec) {
        delete session.tabsById[oldKey];
        const migrated = sanitizeTabRecord(addedTabId, {
          ...oldRec,
          tabId: addedTabId,
          connected: false,
          observerActive: false,
          updatedAt: now
        });
        bumpTabSyncSeq(migrated);
        session.tabsById[String(addedTabId)] = migrated;
        await writeSessionState(session);
        clearTabBadge(removedTabId);
        applyBadge(getEffectiveEnabled(migrated, settings), addedTabId);
      }
    })
      .then(() => ensureContentScriptReady(addedTabId, { reason: 'replaced' }))
      .catch(() => {});
  });
}

if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    withLock(async () => {
      const session = await readSessionState();
      const key = String(tabId);
      if (Object.prototype.hasOwnProperty.call(session.tabsById, key)) {
        delete session.tabsById[key];
        appendDiag(session, DIAG_EVENTS.TAB_CLOSED, 'Meet tab closed', tabId, Date.now(), 1000);
        await writeSessionState(session);
      }
    }).catch(() => {});
  });
}

if (chrome.windows && chrome.windows.onFocusChanged) {
  chrome.windows.onFocusChanged.addListener((windowId) => {
    (async () => {
      const tabs = await queryMeetTabs();
      const roomTabWindowMap = new Map();
      for (const tab of tabs) {
        if (tab && Number.isInteger(tab.id) && isMeetRoomUrl(tab.url || '')) {
          roomTabWindowMap.set(tab.id, tab);
        }
      }
      if (roomTabWindowMap.size === 0) return;

      const now = Date.now();
      const syncTargets = await withLock(async () => {
        const [{ settings }, session] = await Promise.all([readLocalState(), readSessionState()]);
        const targets = [];
        let changed = false;
        for (const [id, tabObj] of roomTabWindowMap.entries()) {
          const rec = session.tabsById[String(id)];
          if (!rec) continue;
          const focused = windowId !== WINDOW_ID_NONE && tabObj.windowId === windowId;
          if (rec.windowFocused !== focused) {
            rec.windowFocused = focused;
            rec.updatedAt = now;
            changed = true;
            if (!tabObj.discarded && !rec.discarded && rec.connected) {
              bumpTabSyncSeq(rec);
              targets.push({
                tabId: id,
                focused,
                enabled: getEffectiveEnabled(rec, settings),
                settings,
                rec: { ...rec }
              });
            }
          }
        }
        if (changed) {
          await writeSessionState(session);
        }
        return targets;
      });

      await Promise.all(
        syncTargets.map(async (target) => {
          const syncRes = await pushSyncToTab(target.tabId, target.settings, target.rec);
          if (!target.focused && target.enabled && !(syncRes && syncRes.stale === true)) {
            await sendScanNowIfEligible(target.tabId, { expectedSeq: target.rec.syncSeq });
          }
        })
      );
    })().catch(() => {});
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Reject messages from outside this extension.
  if (!sender || sender.id !== chrome.runtime.id) {
    sendResponse({ ok: false, error: 'Unauthorized sender.' });
    return false;
  }

  const check = validateMessagePayload(message);
  if (!check.ok) {
    sendResponse({ ok: false, error: check.error });
    return false;
  }

  if (check.type === MESSAGE_TYPES.RECOVER_TAB) {
    const task = Number.isInteger(check.payload.tabId)
      ? ensureContentScriptReady(check.payload.tabId, { force: true, reason: 'manual_recover' })
      : discoverAndReconcileTabs('manual_recover').then((tabIds) => ({ ok: true, tabIds }));

    task
      .then((res) => sendResponse(res))
      .catch((err) => {
        const friendly = formatFriendlyError(err);
        sendResponse({ ok: false, error: friendly.message, code: friendly.code });
      });
    return true;
  }

  withLock(() => handleMessage(check.type, check.payload, sender))
    .then(async (result) => {
      if (result && Array.isArray(result._syncTargets)) {
        const targets = result._syncTargets;
        delete result._syncTargets;
        // Dispatch tab sync messages outside the storage lock.
        await Promise.all(targets.map((t) => pushSyncToTab(t.tabId, t.settings, t.rec)));
      }
      sendResponse(result);
    })
    .catch((err) => {
      const friendly = formatFriendlyError(err);
      sendResponse({ ok: false, error: friendly.message, code: friendly.code });
    });

  return true;
});

ensureReconcileAlarm();
