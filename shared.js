(function (global) {
  'use strict';

  const ALLOWED_DELAYS = Object.freeze([0, 400, 1000, 2000]);
  const ALLOWED_THEMES = Object.freeze(['system', 'light', 'dark']);
  const MAX_ACTIVITY_ENTRIES = 30;
  const MAX_DIAG_ENTRIES = 60;
  const MAX_CUSTOM_LABELS = 20;
  const MAX_LABEL_LENGTH = 60;
  const MAX_ACTION_COUNT = 500;
  const MAX_MESSAGE_LENGTH = 140;
  const MAX_PENDING_ACTIONS = 200;

  const MESSAGE_TYPES = Object.freeze({
    REPORT_ACTION: 'REPORT_ACTION',
    CONFIRM_ACTION: 'CONFIRM_ACTION',
    ACTION_STILL_VISIBLE: 'ACTION_STILL_VISIBLE',
    REPORT_VIEW_ALL: 'REPORT_VIEW_ALL',
    REPORT_TAB_STATUS: 'REPORT_TAB_STATUS',
    REPORT_ERROR: 'REPORT_ERROR',
    UPDATE_SETTINGS: 'UPDATE_SETTINGS',
    RESET_COUNTERS: 'RESET_COUNTERS',
    CLEAR_ACTIVITY: 'CLEAR_ACTIVITY',
    GET_STATE: 'GET_STATE',
    SCAN_NOW: 'SCAN_NOW',
    REGISTER_TAB: 'REGISTER_TAB',
    PING_CONTENT: 'PING_CONTENT',
    SYNC_TAB_STATE: 'SYNC_TAB_STATE',
    SET_TAB_ENABLED: 'SET_TAB_ENABLED',
    RECOVER_TAB: 'RECOVER_TAB',
    REPORT_DIAG: 'REPORT_DIAG',
    CLEAR_DIAG_LOG: 'CLEAR_DIAG_LOG'
  });

  const TAB_STATES = Object.freeze({
    IDLE: 'idle',
    WAITING: 'waiting',
    QUEUED: 'queued',
    ACTION_PERFORMED: 'action_performed',
    CONFIRMED: 'confirmed',
    PAUSED: 'paused',
    UI_WARNING: 'ui_warning',
    ERROR: 'error',
    NOT_MEET: 'not_meet'
  });

  const TAB_VISIBILITY_STATES = Object.freeze({
    VISIBLE: 'visible',
    HIDDEN: 'hidden',
    FROZEN: 'frozen',
    DISCARDED: 'discarded',
    UNKNOWN: 'unknown'
  });

  const DIAG_EVENTS = Object.freeze({
    MEET_DETECTED: 'meet_detected',
    CONTENT_CONNECTED: 'content_connected',
    CONTENT_INJECTED: 'content_injected',
    OBSERVER_INITIALIZED: 'observer_initialized',
    OBSERVER_REATTACHED: 'observer_reattached',
    WAITING_DETECTED: 'waiting_detected',
    ACTION_PERFORMED: 'action_performed',
    ACTION_CONFIRMED: 'action_confirmed',
    ACTION_STILL_VISIBLE: 'action_still_visible',
    VIEW_ALL_OPENED: 'view_all_opened',
    TAB_ENABLED: 'tab_enabled',
    TAB_PAUSED: 'tab_paused',
    TAB_HIDDEN: 'tab_hidden',
    TAB_VISIBLE: 'tab_visible',
    TAB_FROZEN: 'tab_frozen',
    TAB_RESUMED: 'tab_resumed',
    TAB_DISCARDED: 'tab_discarded',
    TAB_RECOVERED: 'tab_recovered',
    TAB_CLOSED: 'tab_closed',
    ERROR: 'error'
  });

  const ACTIVITY_TYPES = Object.freeze({
    ACTION_PERFORMED: 'action_performed',
    CONFIRMED: 'confirmed',
    STILL_VISIBLE: 'still_visible',
    VIEW_ALL_OPENED: 'view_all_opened',
    AUTOMATION_ENABLED: 'automation_enabled',
    AUTOMATION_PAUSED: 'automation_paused',
    WAITING: 'waiting',
    UI_WARNING: 'ui_warning',
    ERROR: 'error',
    COUNTERS_RESET: 'counters_reset'
  });

  const VALID_TAB_STATES = new Set(Object.values(TAB_STATES));
  const VALID_VISIBILITY_STATES = new Set(Object.values(TAB_VISIBILITY_STATES));
  const VALID_DIAG_EVENTS = new Set(Object.values(DIAG_EVENTS));
  const VALID_ACTIVITY_TYPES = new Set(Object.values(ACTIVITY_TYPES));
  const VALID_ACTION_KINDS = new Set(['admit', 'admitAll']);
  const VALID_RESET_SCOPES = new Set(['total', 'session', 'all']);
  const ACTION_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

  const DEFAULT_CUSTOM_LABELS = Object.freeze({
    admit: Object.freeze([]),
    admitAll: Object.freeze([]),
    viewAll: Object.freeze([])
  });

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    delayMs: 400,
    showToast: true,
    autoOpenViewAll: true,
    keepPeoplePanelOpen: true,
    theme: 'system',
    customLabels: DEFAULT_CUSTOM_LABELS
  });

  const DEFAULT_STATS = Object.freeze({
    totalActionsPerformed: 0,
    totalConfirmed: 0,
    recentActivity: Object.freeze([]),
    lastError: null
  });

  const SETTINGS_KEYS = Object.freeze([
    'enabled',
    'delayMs',
    'showToast',
    'autoOpenViewAll',
    'keepPeoplePanelOpen',
    'theme',
    'customLabels'
  ]);

  const STATS_KEYS = Object.freeze([
    'totalActionsPerformed',
    'totalConfirmed',
    'recentActivity',
    'lastError'
  ]);

  const STORAGE_LOCAL_KEYS = Object.freeze([...SETTINGS_KEYS, ...STATS_KEYS]);

  const SESSION_DEFAULTS = Object.freeze({
    sessionActions: 0,
    sessionConfirmed: 0,
    tabsById: Object.freeze({}),
    pendingActions: Object.freeze({}),
    diagLog: Object.freeze([])
  });

  function normalizeText(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function clampString(value, maxLen) {
    if (typeof value !== 'string') return '';
    const trimmed = value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
    return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
  }

  function isAsciiOnly(str) {
    return /^[\x00-\x7F]+$/.test(str);
  }

  function sanitizeTimestamp(value) {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? Math.floor(num) : null;
  }

  function normalizeLabelList(list, warningsOut) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const result = [];

    for (let i = 0; i < list.length; i += 1) {
      const raw = list[i];
      if (typeof raw !== 'string') continue;
      const cleaned = normalizeText(raw);
      if (!cleaned) continue;

      if (cleaned.length > MAX_LABEL_LENGTH) {
        if (warningsOut) warningsOut.push(`Ignored label longer than ${MAX_LABEL_LENGTH} characters.`);
        continue;
      }

      if (isAsciiOnly(cleaned) && cleaned.length < 2) {
        if (warningsOut) warningsOut.push(`Ignored single-character label "${cleaned}".`);
        continue;
      }

      if (seen.has(cleaned)) {
        if (warningsOut) warningsOut.push(`Removed duplicate label "${cleaned}".`);
        continue;
      }

      if (result.length >= MAX_CUSTOM_LABELS) {
        if (warningsOut) warningsOut.push(`Limited custom labels to ${MAX_CUSTOM_LABELS} per field.`);
        break;
      }

      seen.add(cleaned);
      result.push(cleaned);
    }

    return result;
  }

  function sanitizeCustomLabelsWithFeedback(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const warnings = [];
    const customLabels = {
      admit: normalizeLabelList(src.admit, warnings),
      admitAll: normalizeLabelList(src.admitAll, warnings),
      viewAll: normalizeLabelList(src.viewAll, warnings)
    };
    return { customLabels, warnings };
  }

  function sanitizeDelayMs(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_SETTINGS.delayMs;
    if (ALLOWED_DELAYS.includes(parsed)) return parsed;
    return Math.min(Math.round(parsed), 10000);
  }

  function sanitizeTheme(value) {
    return typeof value === 'string' && ALLOWED_THEMES.includes(value)
      ? value
      : DEFAULT_SETTINGS.theme;
  }

  function sanitizeSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const { customLabels } = sanitizeCustomLabelsWithFeedback(src.customLabels);
    return {
      enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_SETTINGS.enabled,
      delayMs: sanitizeDelayMs(src.delayMs),
      showToast: typeof src.showToast === 'boolean' ? src.showToast : DEFAULT_SETTINGS.showToast,
      autoOpenViewAll:
        typeof src.autoOpenViewAll === 'boolean'
          ? src.autoOpenViewAll
          : DEFAULT_SETTINGS.autoOpenViewAll,
      keepPeoplePanelOpen:
        typeof src.keepPeoplePanelOpen === 'boolean'
          ? src.keepPeoplePanelOpen
          : DEFAULT_SETTINGS.keepPeoplePanelOpen,
      theme: sanitizeTheme(src.theme),
      customLabels
    };
  }

  function sanitizeSettingsPatch(raw) {
    const patch = {};
    if (!raw || typeof raw !== 'object') return patch;

    if (Object.prototype.hasOwnProperty.call(raw, 'enabled') && typeof raw.enabled === 'boolean') {
      patch.enabled = raw.enabled;
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'delayMs')) {
      const n = Number(raw.delayMs);
      if (Number.isFinite(n) && n >= 0 && n <= 10000) {
        patch.delayMs = sanitizeDelayMs(n);
      }
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'showToast') && typeof raw.showToast === 'boolean') {
      patch.showToast = raw.showToast;
    }
    if (
      Object.prototype.hasOwnProperty.call(raw, 'autoOpenViewAll') &&
      typeof raw.autoOpenViewAll === 'boolean'
    ) {
      patch.autoOpenViewAll = raw.autoOpenViewAll;
    }
    if (
      Object.prototype.hasOwnProperty.call(raw, 'keepPeoplePanelOpen') &&
      typeof raw.keepPeoplePanelOpen === 'boolean'
    ) {
      patch.keepPeoplePanelOpen = raw.keepPeoplePanelOpen;
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'theme') && ALLOWED_THEMES.includes(raw.theme)) {
      patch.theme = raw.theme;
    }
    if (
      Object.prototype.hasOwnProperty.call(raw, 'customLabels') &&
      raw.customLabels &&
      typeof raw.customLabels === 'object'
    ) {
      patch.customLabels = sanitizeCustomLabelsWithFeedback(raw.customLabels).customLabels;
    }

    return patch;
  }

  function sanitizeNonNegativeInt(value, fallback) {
    return Number.isInteger(value) && value >= 0 ? value : fallback;
  }

  function sanitizeActivityEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const type = typeof raw.type === 'string' && VALID_ACTIVITY_TYPES.has(raw.type)
      ? raw.type
      : null;
    if (!type) return null;

    const safeTimestamp = sanitizeTimestamp(raw.timestamp) || Date.now();
    const count = sanitizeNonNegativeInt(raw.count, 0);
    const id = typeof raw.id === 'string' && ACTION_ID_RE.test(raw.id)
      ? raw.id
      : `evt_${safeTimestamp}`;
    const status = typeof raw.status === 'string'
      ? clampString(raw.status, 32)
      : type;
    const message = clampString(raw.message || '', MAX_MESSAGE_LENGTH);

    // Explicitly whitelist privacy-safe fields only (never store participant names or URLs).
    const entry = {
      id,
      type,
      count: Math.min(count, MAX_ACTION_COUNT),
      status,
      message,
      timestamp: safeTimestamp
    };

    if (Number.isInteger(raw.tabId) && raw.tabId >= 0) {
      entry.tabId = raw.tabId;
    }

    return entry;
  }

  function sanitizeDiagEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const event = typeof raw.event === 'string' && VALID_DIAG_EVENTS.has(raw.event)
      ? raw.event
      : null;
    if (!event) return null;

    const safeTimestamp = sanitizeTimestamp(raw.timestamp) || Date.now();
    const message = clampString(raw.message || '', MAX_MESSAGE_LENGTH);
    if (!message) return null;

    const id = typeof raw.id === 'string' && ACTION_ID_RE.test(raw.id)
      ? raw.id
      : `dg_${safeTimestamp.toString(36)}`;

    // Privacy-safe whitelist: never store participant names, emails, or URLs.
    const entry = {
      id,
      event,
      message,
      timestamp: safeTimestamp
    };

    if (Number.isInteger(raw.tabId) && raw.tabId >= 0) {
      entry.tabId = raw.tabId;
    }

    return entry;
  }

  function sanitizeLastError(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const message = clampString(raw.message || '', MAX_MESSAGE_LENGTH);
    if (!message) return null;
    const timestamp = sanitizeTimestamp(raw.timestamp) || Date.now();
    return {
      code: clampString(raw.code || 'unknown', 40),
      message,
      timestamp
    };
  }

  function sanitizeStats(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};

    // Support clean upgrade migration from v1.0.0 `admittedCount`
    const hasNewTotal = Object.prototype.hasOwnProperty.call(src, 'totalActionsPerformed');
    const totalActionsPerformed = hasNewTotal
      ? sanitizeNonNegativeInt(src.totalActionsPerformed, 0)
      : sanitizeNonNegativeInt(src.admittedCount, 0);

    const totalConfirmed = Math.min(
      sanitizeNonNegativeInt(src.totalConfirmed, 0),
      totalActionsPerformed
    );

    const rawList = Array.isArray(src.recentActivity) ? src.recentActivity : [];
    const recentActivity = [];
    for (let i = 0; i < rawList.length && recentActivity.length < MAX_ACTIVITY_ENTRIES; i += 1) {
      const entry = sanitizeActivityEntry(rawList[i]);
      if (entry) recentActivity.push(entry);
    }

    return {
      totalActionsPerformed,
      totalConfirmed,
      recentActivity,
      lastError: sanitizeLastError(src.lastError)
    };
  }

  function sanitizeTabRecord(tabId, item) {
    const src = item && typeof item === 'object' ? item : {};
    const sessionActions = sanitizeNonNegativeInt(src.sessionActions, 0);
    const sessionConfirmed = Math.min(
      sanitizeNonNegativeInt(src.sessionConfirmed, 0),
      sessionActions
    );
    const safeTabId = Number.isInteger(tabId) && tabId >= 0
      ? tabId
      : Number.isInteger(src.tabId) && src.tabId >= 0
        ? src.tabId
        : null;

    return {
      tabId: safeTabId,
      enabled: typeof src.enabled === 'boolean' ? src.enabled : null,
      state: VALID_TAB_STATES.has(src.state) ? src.state : TAB_STATES.IDLE,
      isMeetPage: Boolean(src.isMeetPage),
      connected: Boolean(src.connected),
      observerActive: Boolean(src.observerActive),
      visibilityState: VALID_VISIBILITY_STATES.has(src.visibilityState)
        ? src.visibilityState
        : TAB_VISIBILITY_STATES.UNKNOWN,
      windowFocused: typeof src.windowFocused === 'boolean' ? src.windowFocused : null,
      discarded: Boolean(src.discarded),
      sessionActions,
      sessionConfirmed,
      syncSeq: sanitizeNonNegativeInt(src.syncSeq, 0),
      lastDomObservationAt: sanitizeTimestamp(src.lastDomObservationAt),
      lastActionAt: sanitizeTimestamp(src.lastActionAt),
      lastActionKind: VALID_ACTION_KINDS.has(src.lastActionKind) ? src.lastActionKind : null,
      lastHeartbeatAt: sanitizeTimestamp(src.lastHeartbeatAt),
      lastError: sanitizeLastError(src.lastError),
      note: clampString(src.note || '', MAX_MESSAGE_LENGTH),
      updatedAt: sanitizeTimestamp(src.updatedAt) || Date.now()
    };
  }

  function sanitizeSessionState(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const sessionActions = sanitizeNonNegativeInt(src.sessionActions, 0);
    const sessionConfirmed = Math.min(
      sanitizeNonNegativeInt(src.sessionConfirmed, 0),
      sessionActions
    );

    const tabsById = {};
    if (src.tabsById && typeof src.tabsById === 'object') {
      const keys = Object.keys(src.tabsById);
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        const item = src.tabsById[key];
        if (!/^\d+$/.test(key) || !item || typeof item !== 'object') continue;
        tabsById[key] = sanitizeTabRecord(Number(key), item);
      }
    }

    const pendingActions = {};
    if (src.pendingActions && typeof src.pendingActions === 'object') {
      const entries = Object.entries(src.pendingActions)
        .filter(([id, val]) => ACTION_ID_RE.test(id) && val && typeof val === 'object')
        .sort((a, b) => (Number(b[1].timestamp) || 0) - (Number(a[1].timestamp) || 0))
        .slice(0, MAX_PENDING_ACTIONS);

      for (const [id, val] of entries) {
        pendingActions[id] = {
          count: Math.max(1, Math.min(sanitizeNonNegativeInt(val.count, 1), MAX_ACTION_COUNT)),
          status:
            val.status === 'confirmed' || val.status === 'still_visible'
              ? val.status
              : 'action_performed',
          tabId: Number.isInteger(val.tabId) && val.tabId >= 0 ? val.tabId : null,
          timestamp: sanitizeTimestamp(val.timestamp) || Date.now()
        };
      }
    }

    const rawDiag = Array.isArray(src.diagLog) ? src.diagLog : [];
    const diagLog = [];
    for (let i = 0; i < rawDiag.length && diagLog.length < MAX_DIAG_ENTRIES; i += 1) {
      const entry = sanitizeDiagEntry(rawDiag[i]);
      if (entry) diagLog.push(entry);
    }

    return {
      sessionActions,
      sessionConfirmed,
      tabsById,
      pendingActions,
      diagLog
    };
  }

  function formatFriendlyError(errorOrCode) {
    const raw =
      typeof errorOrCode === 'string'
        ? errorOrCode
        : errorOrCode && typeof errorOrCode.message === 'string'
          ? errorOrCode.message
          : '';
    const lower = raw.toLowerCase();

    if (lower.includes('context invalidated') || lower.includes('extension needs to be reloaded')) {
      return {
        code: 'context_invalidated',
        message: 'Extension was updated. Please refresh this Google Meet tab.'
      };
    }
    if (lower.includes('quota')) {
      return {
        code: 'storage_quota',
        message: 'Local storage is full. Try clearing activity history in Settings.'
      };
    }
    if (lower.includes('storage')) {
      return {
        code: 'storage_error',
        message: 'Unable to access Chrome storage right now.'
      };
    }
    if (lower.includes('receiving end does not exist')) {
      return {
        code: 'background_unavailable',
        message: 'Content script or background worker is reconnecting.'
      };
    }
    if (lower.includes('ui_warning') || lower.includes('meet interface')) {
      return {
        code: 'ui_warning',
        message: 'Join prompt detected, but the admission button could not be identified.'
      };
    }
    return {
      code: 'unexpected_error',
      message: raw ? clampString(raw, MAX_MESSAGE_LENGTH) : 'An unexpected error occurred.'
    };
  }

  function validateMessagePayload(message) {
    if (!message || typeof message !== 'object') {
      return { ok: false, error: 'Message must be an object.' };
    }
    const type = message.type;
    if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(MESSAGE_TYPES, type)) {
      return { ok: false, error: 'Unsupported message type.' };
    }

    const p = message.payload && typeof message.payload === 'object' ? message.payload : {};

    switch (type) {
      case MESSAGE_TYPES.GET_STATE:
      case MESSAGE_TYPES.CLEAR_ACTIVITY:
      case MESSAGE_TYPES.CLEAR_DIAG_LOG:
      case MESSAGE_TYPES.SCAN_NOW:
      case MESSAGE_TYPES.PING_CONTENT:
        return { ok: true, type, payload: {} };

      case MESSAGE_TYPES.RESET_COUNTERS: {
        const scope = VALID_RESET_SCOPES.has(p.scope) ? p.scope : 'all';
        return { ok: true, type, payload: { scope } };
      }

      case MESSAGE_TYPES.UPDATE_SETTINGS: {
        const patch = sanitizeSettingsPatch(p);
        return { ok: true, type, payload: patch };
      }

      case MESSAGE_TYPES.SET_TAB_ENABLED: {
        if (!Number.isInteger(p.tabId) || p.tabId < 0) {
          return { ok: false, error: 'Invalid tabId.' };
        }
        if (typeof p.enabled !== 'boolean') {
          return { ok: false, error: 'Invalid enabled flag.' };
        }
        return { ok: true, type, payload: { tabId: p.tabId, enabled: p.enabled } };
      }

      case MESSAGE_TYPES.RECOVER_TAB: {
        if (p.tabId !== undefined && p.tabId !== null) {
          if (!Number.isInteger(p.tabId) || p.tabId < 0) {
            return { ok: false, error: 'Invalid tabId.' };
          }
          return { ok: true, type, payload: { tabId: p.tabId } };
        }
        return { ok: true, type, payload: {} };
      }

      case MESSAGE_TYPES.REGISTER_TAB: {
        const out = {
          isMeetPage: Boolean(p.isMeetPage),
          observerActive: Boolean(p.observerActive),
          visibilityState: VALID_VISIBILITY_STATES.has(p.visibilityState)
            ? p.visibilityState
            : TAB_VISIBILITY_STATES.UNKNOWN,
          reason: clampString(p.reason || 'boot', 32)
        };
        if (typeof p.windowFocused === 'boolean') out.windowFocused = p.windowFocused;
        const lastObs = sanitizeTimestamp(p.lastDomObservationAt);
        if (lastObs !== null) out.lastDomObservationAt = lastObs;
        const lastAct = sanitizeTimestamp(p.lastActionAt);
        if (lastAct !== null) out.lastActionAt = lastAct;
        if (VALID_ACTION_KINDS.has(p.lastActionKind)) out.lastActionKind = p.lastActionKind;
        return { ok: true, type, payload: out };
      }

      case MESSAGE_TYPES.SYNC_TAB_STATE: {
        const out = {};
        if (Number.isInteger(p.tabId) && p.tabId >= 0) out.tabId = p.tabId;
        if (typeof p.enabled === 'boolean') out.enabled = p.enabled;
        if (typeof p.windowFocused === 'boolean') out.windowFocused = p.windowFocused;
        if (Number.isInteger(p.syncSeq) && p.syncSeq >= 0) out.syncSeq = p.syncSeq;
        if (p.settings && typeof p.settings === 'object') {
          out.settings = sanitizeSettings(p.settings);
        }
        return { ok: true, type, payload: out };
      }

      case MESSAGE_TYPES.REPORT_DIAG: {
        if (typeof p.event !== 'string' || !VALID_DIAG_EVENTS.has(p.event)) {
          return { ok: false, error: 'Invalid diagnostic event.' };
        }
        const messageText = clampString(p.message || '', MAX_MESSAGE_LENGTH);
        if (!messageText) {
          return { ok: false, error: 'Diagnostic message required.' };
        }
        const out = {
          event: p.event,
          message: messageText
        };
        if (VALID_VISIBILITY_STATES.has(p.visibilityState)) {
          out.visibilityState = p.visibilityState;
        }
        if (typeof p.observerActive === 'boolean') {
          out.observerActive = p.observerActive;
        }
        const lastObs = sanitizeTimestamp(p.lastDomObservationAt);
        if (lastObs !== null) out.lastDomObservationAt = lastObs;
        return { ok: true, type, payload: out };
      }

      case MESSAGE_TYPES.REPORT_ACTION: {
        if (typeof p.actionId !== 'string' || !ACTION_ID_RE.test(p.actionId)) {
          return { ok: false, error: 'Invalid actionId.' };
        }
        if (typeof p.kind !== 'string' || !VALID_ACTION_KINDS.has(p.kind)) {
          return { ok: false, error: 'Invalid action kind.' };
        }
        const rawCount = Number(p.count);
        const count =
          Number.isInteger(rawCount) && rawCount >= 1
            ? Math.min(rawCount, MAX_ACTION_COUNT)
            : 1;
        return {
          ok: true,
          type,
          payload: {
            actionId: p.actionId,
            kind: p.kind,
            count
          }
        };
      }

      case MESSAGE_TYPES.CONFIRM_ACTION:
      case MESSAGE_TYPES.ACTION_STILL_VISIBLE: {
        if (typeof p.actionId !== 'string' || !ACTION_ID_RE.test(p.actionId)) {
          return { ok: false, error: 'Invalid actionId.' };
        }
        return { ok: true, type, payload: { actionId: p.actionId } };
      }

      case MESSAGE_TYPES.REPORT_VIEW_ALL:
        return { ok: true, type, payload: {} };

      case MESSAGE_TYPES.REPORT_TAB_STATUS: {
        const state = VALID_TAB_STATES.has(p.state) ? p.state : null;
        if (!state) return { ok: false, error: 'Invalid tab state.' };
        const out = {
          state,
          isMeetPage: Boolean(p.isMeetPage),
          note: clampString(p.note || '', MAX_MESSAGE_LENGTH),
          logEvent: Boolean(p.logEvent)
        };
        if (typeof p.observerActive === 'boolean') out.observerActive = p.observerActive;
        if (VALID_VISIBILITY_STATES.has(p.visibilityState)) {
          out.visibilityState = p.visibilityState;
        }
        if (typeof p.windowFocused === 'boolean') out.windowFocused = p.windowFocused;
        const lastObs = sanitizeTimestamp(p.lastDomObservationAt);
        if (lastObs !== null) out.lastDomObservationAt = lastObs;
        return { ok: true, type, payload: out };
      }

      case MESSAGE_TYPES.REPORT_ERROR: {
        const friendly = formatFriendlyError(p.message || p.code || '');
        return {
          ok: true,
          type,
          payload: {
            code: clampString(p.code || friendly.code, 40),
            message: friendly.message
          }
        };
      }

      default:
        return { ok: false, error: 'Unsupported message type.' };
    }
  }

  function isMeetingPath(pathname) {
    if (typeof pathname !== 'string') return false;
    const trimmed = pathname.trim();
    if (!trimmed || trimmed === '/') return false;
    if (/^\/(landing|calling|about|help|terms|privacy|new)(\/|$)/i.test(trimmed)) {
      return false;
    }
    return true;
  }

  function isMeetRoomUrl(urlStr) {
    if (typeof urlStr !== 'string' || !urlStr) return false;
    try {
      const parsed = new URL(urlStr);
      return parsed.hostname === 'meet.google.com' && isMeetingPath(parsed.pathname);
    } catch {
      return false;
    }
  }

  function formatActionMessage(kind, count) {
    const safeCount = Math.max(1, sanitizeNonNegativeInt(count, 1));
    if (kind === 'admitAll') {
      return safeCount > 1
        ? `Admit-all action performed (${safeCount} participants)`
        : 'Admit-all action performed';
    }
    return safeCount > 1
      ? `Admit action performed (${safeCount} participants)`
      : 'Admit action performed (1 participant)';
  }

  function formatClockTime(timestamp) {
    const safe = sanitizeTimestamp(timestamp);
    if (!safe) return 'Never';
    const d = new Date(safe);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }

  function countCustomLabels(customLabels) {
    if (!customLabels || typeof customLabels !== 'object') return 0;
    return (
      (Array.isArray(customLabels.admit) ? customLabels.admit.length : 0) +
      (Array.isArray(customLabels.admitAll) ? customLabels.admitAll.length : 0) +
      (Array.isArray(customLabels.viewAll) ? customLabels.viewAll.length : 0)
    );
  }

  function createActionId(prefix) {
    const safePrefix = typeof prefix === 'string' && /^[a-zA-Z0-9_-]{1,12}$/.test(prefix)
      ? prefix
      : 'act';
    const rand = Math.random().toString(36).slice(2, 10);
    return `${safePrefix}_${Date.now().toString(36)}_${rand}`;
  }

  const api = {
    ALLOWED_DELAYS,
    ALLOWED_THEMES,
    MAX_ACTIVITY_ENTRIES,
    MAX_DIAG_ENTRIES,
    MAX_CUSTOM_LABELS,
    MAX_LABEL_LENGTH,
    MESSAGE_TYPES,
    TAB_STATES,
    TAB_VISIBILITY_STATES,
    DIAG_EVENTS,
    ACTIVITY_TYPES,
    DEFAULT_CUSTOM_LABELS,
    DEFAULT_SETTINGS,
    DEFAULT_STATS,
    SETTINGS_KEYS,
    STATS_KEYS,
    STORAGE_LOCAL_KEYS,
    SESSION_DEFAULTS,
    normalizeText,
    clampString,
    normalizeLabelList,
    sanitizeCustomLabelsWithFeedback,
    sanitizeDelayMs,
    sanitizeTheme,
    sanitizeSettings,
    sanitizeSettingsPatch,
    sanitizeActivityEntry,
    sanitizeDiagEntry,
    sanitizeLastError,
    sanitizeStats,
    sanitizeTabRecord,
    sanitizeSessionState,
    formatFriendlyError,
    validateMessagePayload,
    isMeetingPath,
    isMeetRoomUrl,
    formatActionMessage,
    formatClockTime,
    countCustomLabels,
    createActionId
  };

  global.MeetAutoAdmitShared = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
