'use strict';

if (typeof globalThis.MeetAutoAdmitShared === 'undefined' && typeof importScripts === 'function') {
  importScripts('shared.js');
}

const shared = globalThis.MeetAutoAdmitShared;
const {
  MESSAGE_TYPES,
  TAB_STATES,
  ACTIVITY_TYPES,
  DEFAULT_SETTINGS,
  STORAGE_LOCAL_KEYS,
  SESSION_DEFAULTS,
  MAX_ACTIVITY_ENTRIES,
  sanitizeSettings,
  sanitizeStats,
  sanitizeSessionState,
  sanitizeActivityEntry,
  validateMessagePayload,
  formatFriendlyError,
  formatActionMessage
} = shared;

let operationChain = Promise.resolve();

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

function updateBadge(enabled) {
  if (!chrome.action || typeof chrome.action.setBadgeText !== 'function') return;
  const isOn = Boolean(enabled);
  try {
    chrome.action.setBadgeText({ text: isOn ? 'ON' : 'OFF' });
    chrome.action.setBadgeBackgroundColor({ color: isOn ? '#16a34a' : '#64748b' });
    if (typeof chrome.action.setBadgeTextColor === 'function') {
      chrome.action.setBadgeTextColor({ color: '#ffffff' });
    }
  } catch {
    // Badge API failure must never break service worker logic.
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

function prependActivity(list, entry) {
  const safe = sanitizeActivityEntry(entry);
  if (!safe) return list;
  return [safe, ...list].slice(0, MAX_ACTIVITY_ENTRIES);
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
  const created = {
    state: TAB_STATES.IDLE,
    isMeetPage: true,
    sessionActions: 0,
    sessionConfirmed: 0,
    note: '',
    updatedAt: now
  };
  session.tabsById[key] = created;
  return created;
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

  updateBadge(settings.enabled);
}

async function syncBadgeFromStorage() {
  try {
    const raw = await storageGet(chrome.storage.local, { enabled: DEFAULT_SETTINGS.enabled });
    updateBadge(typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_SETTINGS.enabled);
  } catch {
    updateBadge(DEFAULT_SETTINGS.enabled);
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

    case MESSAGE_TYPES.UPDATE_SETTINGS: {
      const { settings, stats } = await readLocalState();
      const nextSettings = sanitizeSettings({ ...settings, ...payload });
      const updates = { ...nextSettings };

      if (Object.prototype.hasOwnProperty.call(payload, 'enabled') && payload.enabled !== settings.enabled) {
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

        const session = await readSessionState();
        for (const key of Object.keys(session.tabsById)) {
          const rec = session.tabsById[key];
          if (rec.isMeetPage) {
            rec.state = nextSettings.enabled ? TAB_STATES.WAITING : TAB_STATES.PAUSED;
            rec.note = nextSettings.enabled ? 'Waiting for participants' : 'Automation is paused';
            rec.updatedAt = now;
          }
        }
        await writeSessionState(session);
      }

      await storageSet(chrome.storage.local, updates);
      updateBadge(nextSettings.enabled);
      if (nextSettings.enabled) startBackgroundPulse();
      else stopBackgroundPulse();
      return { ok: true, settings: nextSettings };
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
        rec.sessionActions += count;
        rec.note = msg;
        rec.updatedAt = now;
      }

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

      await Promise.all([
        storageSet(chrome.storage.local, { recentActivity: finalActivity }),
        writeSessionState(session)
      ]);
      return { ok: true };
    }

    case MESSAGE_TYPES.REPORT_VIEW_ALL: {
      const { stats } = await readLocalState();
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
        await storageSet(chrome.storage.local, { recentActivity: nextActivity });
      }
      return { ok: true };
    }

    case MESSAGE_TYPES.REPORT_TAB_STATUS: {
      const [{ stats }, session] = await Promise.all([readLocalState(), readSessionState()]);
      if (tabId !== null) {
        const rec = ensureTabRecord(session, tabId, now);
        rec.state = payload.state;
        rec.isMeetPage = payload.isMeetPage;
        rec.note = payload.note;
        rec.updatedAt = now;
        await writeSessionState(session);
        if (payload.isMeetPage) startBackgroundPulse();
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
        rec.note = payload.message;
        rec.updatedAt = now;
        await writeSessionState(session);
      }
      await storageSet(chrome.storage.local, updates);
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

chrome.runtime.onInstalled.addListener(() => {
  withLock(initializeOrMigrate).catch(() => {});
  ensureKeepAliveAlarm();
});

chrome.runtime.onStartup.addListener(() => {
  syncBadgeFromStorage();
  ensureKeepAliveAlarm();
});

const KEEPALIVE_ALARM = 'meet-auto-admit-keepalive';
const PULSE_INTERVAL_MS = 2500;
let pulseTimer = null;

function ensureKeepAliveAlarm() {
  if (!chrome.alarms || typeof chrome.alarms.create !== 'function') return;
  try {
    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  } catch {
    // Ignore alarm registration errors on restricted runtimes.
  }
}

function stopBackgroundPulse() {
  if (pulseTimer !== null) {
    clearInterval(pulseTimer);
    pulseTimer = null;
  }
}

function startBackgroundPulse() {
  if (pulseTimer !== null || typeof setInterval !== 'function') return;
  pulseTimer = setInterval(() => {
    pingActiveMeetTabs().catch(() => {});
  }, PULSE_INTERVAL_MS);
}

async function pingActiveMeetTabs() {
  const { settings } = await readLocalState();
  if (!settings.enabled) {
    stopBackgroundPulse();
    return;
  }
  const session = await readSessionState();
  const meetTabIds = [];
  for (const [key, rec] of Object.entries(session.tabsById)) {
    if (!rec || !rec.isMeetPage) continue;
    const tabId = Number(key);
    if (Number.isInteger(tabId) && tabId >= 0) meetTabIds.push(tabId);
  }
  if (meetTabIds.length === 0) {
    stopBackgroundPulse();
    return;
  }
  if (!chrome.tabs || typeof chrome.tabs.sendMessage !== 'function') return;

  for (const tabId of meetTabIds) {
    try {
      chrome.tabs.sendMessage(tabId, { type: MESSAGE_TYPES.SCAN_NOW, payload: {} }, () => {
        // Ignore tabs where the content script is not attached or was closed.
        void (chrome.runtime && chrome.runtime.lastError);
      });
    } catch {
      // Ignore closed tabs.
    }
  }
}

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === KEEPALIVE_ALARM) {
      startBackgroundPulse();
      pingActiveMeetTabs().catch(() => {});
    }
  });
}

ensureKeepAliveAlarm();
startBackgroundPulse();

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes.enabled) {
    updateBadge(changes.enabled.newValue);
  }
});

if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    withLock(async () => {
      const session = await readSessionState();
      const key = String(tabId);
      if (Object.prototype.hasOwnProperty.call(session.tabsById, key)) {
        delete session.tabsById[key];
        await writeSessionState(session);
      }
    }).catch(() => {});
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

  withLock(() => handleMessage(check.type, check.payload, sender))
    .then((result) => {
      sendResponse(result);
    })
    .catch((err) => {
      const friendly = formatFriendlyError(err);
      sendResponse({ ok: false, error: friendly.message, code: friendly.code });
    });

  return true;
});
