(function () {
  'use strict';

  const shared = globalThis.MeetAutoAdmitShared;
  if (!shared) return;

  const {
    MESSAGE_TYPES,
    TAB_STATES,
    TAB_VISIBILITY_STATES,
    ACTIVITY_TYPES,
    DEFAULT_SETTINGS,
    DEFAULT_STATS,
    SESSION_DEFAULTS,
    sanitizeSettings,
    sanitizeStats,
    sanitizeSessionState,
    sanitizeCustomLabelsWithFeedback,
    formatFriendlyError,
    formatClockTime,
    isMeetingPath,
    countCustomLabels
  } = shared;

  const THEME_HINT_KEY = 'maa_theme_hint';

  // Apply cached explicit theme before first async response to minimize flicker.
  try {
    const hinted = globalThis.localStorage ? globalThis.localStorage.getItem(THEME_HINT_KEY) : null;
    if (hinted === 'light' || hinted === 'dark') {
      document.documentElement.setAttribute('data-theme', hinted);
    }
  } catch {
    // Ignore restricted localStorage contexts.
  }

  // Elements
  const headerBadge = document.getElementById('headerBadge');
  const headerBadgeText = document.getElementById('headerBadgeText');
  const themeQuickBtn = document.getElementById('themeQuickBtn');
  const themeIconSun = document.getElementById('themeIconSun');
  const themeIconMoon = document.getElementById('themeIconMoon');
  const navToggleBtn = document.getElementById('navToggleBtn');
  const navIconSettings = document.getElementById('navIconSettings');
  const navIconBack = document.getElementById('navIconBack');

  const errorBanner = document.getElementById('errorBanner');
  const errorBannerText = document.getElementById('errorBannerText');
  const dismissErrorBtn = document.getElementById('dismissErrorBtn');

  const overviewView = document.getElementById('overviewView');
  const settingsView = document.getElementById('settingsView');

  const heroCard = document.getElementById('heroCard');
  const heroTitle = document.getElementById('heroTitle');
  const heroSubtitle = document.getElementById('heroSubtitle');
  const enabledToggle = document.getElementById('enabledToggle');

  const totalActionsEl = document.getElementById('totalActionsEl');
  const totalConfirmedEl = document.getElementById('totalConfirmedEl');
  const sessionLabelEl = document.getElementById('sessionLabelEl');
  const sessionActionsEl = document.getElementById('sessionActionsEl');
  const sessionConfirmedEl = document.getElementById('sessionConfirmedEl');
  const statusValueEl = document.getElementById('statusValueEl');
  const tabContextEl = document.getElementById('tabContextEl');

  const meetTabsSection = document.getElementById('meetTabsSection');
  const meetTabsList = document.getElementById('meetTabsList');
  const openDiagQuickBtn = document.getElementById('openDiagQuickBtn');

  const delaySelect = document.getElementById('delaySelect');
  const viewAllToggle = document.getElementById('viewAllToggle');
  const keepPanelToggle = document.getElementById('keepPanelToggle');
  const toastToggle = document.getElementById('toastToggle');
  const themeButtons = Array.from(document.querySelectorAll('[data-theme-choice]'));
  const openLabelsBtn = document.getElementById('openLabelsBtn');
  const customLabelCountEl = document.getElementById('customLabelCountEl');

  const quickResetBtn = document.getElementById('quickResetBtn');
  const activityEmpty = document.getElementById('activityEmpty');
  const activityEmptyText = document.getElementById('activityEmptyText');
  const activityList = document.getElementById('activityList');

  const defaultEnabledToggle = document.getElementById('defaultEnabledToggle');
  const diagnosticsSection = document.getElementById('diagnosticsSection');
  const recoverTabBtn = document.getElementById('recoverTabBtn');
  const clearDiagBtn = document.getElementById('clearDiagBtn');

  const customAdmitInput = document.getElementById('customAdmitInput');
  const customAdmitAllInput = document.getElementById('customAdmitAllInput');
  const customViewAllInput = document.getElementById('customViewAllInput');
  const saveLabelsBtn = document.getElementById('saveLabelsBtn');
  const labelsFeedback = document.getElementById('labelsFeedback');
  const labelsWarnings = document.getElementById('labelsWarnings');

  const resetSessionBtn = document.getElementById('resetSessionBtn');
  const resetTotalBtn = document.getElementById('resetTotalBtn');
  const clearActivityBtn = document.getElementById('clearActivityBtn');

  const diagMeetDetectedEl = document.getElementById('diagMeetDetectedEl');
  const diagEnabledEl = document.getElementById('diagEnabledEl');
  const diagConnectedEl = document.getElementById('diagConnectedEl');
  const diagObserverEl = document.getElementById('diagObserverEl');
  const diagLastObsEl = document.getElementById('diagLastObsEl');
  const diagLastActionEl = document.getElementById('diagLastActionEl');
  const diagBgStatusEl = document.getElementById('diagBgStatusEl');
  const diagErrorEl = document.getElementById('diagErrorEl');
  const diagLogEmpty = document.getElementById('diagLogEmpty');
  const diagLogList = document.getElementById('diagLogList');

  const versionLabel = document.getElementById('versionLabel');
  const helpBtn = document.getElementById('helpBtn');
  const footerDiagBtn = document.getElementById('footerDiagBtn');

  let state = {
    settings: sanitizeSettings(DEFAULT_SETTINGS),
    stats: sanitizeStats(DEFAULT_STATS),
    session: sanitizeSessionState(SESSION_DEFAULTS),
    activeTabId: null,
    activeTabLocation: 'unknown' // 'meet_room' | 'meet_home' | 'non_meet' | 'unknown'
  };

  let currentView = 'overview';
  let labelsDirty = false;
  let errorDismissedFor = null;
  let feedbackTimer = null;
  const confirmTimers = new WeakMap();

  function setHidden(el, shouldHide) {
    if (!el) return;
    if (shouldHide) el.setAttribute('hidden', '');
    else el.removeAttribute('hidden');
  }

  function setError(message) {
    if (!message) {
      setHidden(errorBanner, true);
      errorBannerText.textContent = '';
      return;
    }
    errorBannerText.textContent = message;
    setHidden(errorBanner, false);
  }

  function sendMessage(type, payload) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage({ type, payload: payload || {} }, (response) => {
          if (chrome.runtime && chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          if (!response || response.ok === false) {
            reject(new Error((response && response.error) || 'Request failed.'));
            return;
          }
          resolve(response);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  function resolveEffectiveTheme(theme) {
    if (theme === 'light' || theme === 'dark') return theme;
    try {
      if (
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-color-scheme: dark)').matches
      ) {
        return 'dark';
      }
    } catch {
      // Fallback to light.
    }
    return 'light';
  }

  function applyTheme(theme) {
    const safe = shared.sanitizeTheme(theme);
    if (safe === 'system') {
      document.documentElement.removeAttribute('data-theme');
    } else {
      document.documentElement.setAttribute('data-theme', safe);
    }

    try {
      if (globalThis.localStorage) {
        if (safe === 'system') globalThis.localStorage.removeItem(THEME_HINT_KEY);
        else globalThis.localStorage.setItem(THEME_HINT_KEY, safe);
      }
    } catch {
      // Ignore restricted storage.
    }

    const effective = resolveEffectiveTheme(safe);
    setHidden(themeIconSun, effective !== 'dark');
    setHidden(themeIconMoon, effective === 'dark');

    for (const btn of themeButtons) {
      const choice = btn.getAttribute('data-theme-choice');
      const active = choice === safe;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
    }
  }

  function setView(view) {
    currentView = view === 'settings' ? 'settings' : 'overview';
    const inSettings = currentView === 'settings';
    setHidden(overviewView, inSettings);
    setHidden(settingsView, !inSettings);
    setHidden(navIconSettings, inSettings);
    setHidden(navIconBack, !inSettings);
    navToggleBtn.setAttribute('aria-expanded', inSettings ? 'true' : 'false');
    navToggleBtn.setAttribute('aria-label', inSettings ? 'Back to overview' : 'Open settings');
    navToggleBtn.title = inSettings ? 'Back to overview' : 'Open settings';
  }

  function formatRelativeTime(timestamp) {
    const diffSec = Math.max(0, Math.floor((Date.now() - Number(timestamp || 0)) / 1000));
    if (diffSec < 10) return 'now';
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    return formatClockTime(timestamp);
  }

  function getMeetTabRecords() {
    const records = [];
    for (const [key, rec] of Object.entries(state.session.tabsById || {})) {
      if (!rec || !rec.isMeetPage) continue;
      const id = Number(key);
      if (Number.isInteger(id) && id >= 0) {
        records.push({ id, rec });
      }
    }
    records.sort((a, b) => a.id - b.id);
    return records;
  }

  function getEffectiveEnabled(rec) {
    if (rec && typeof rec.enabled === 'boolean') return rec.enabled;
    return Boolean(state.settings.enabled);
  }

  function getActiveTabRecord() {
    if (state.activeTabId === null) return null;
    return state.session.tabsById[String(state.activeTabId)] || null;
  }

  function getInspectedMeetTab() {
    const activeRec = getActiveTabRecord();
    if (state.activeTabLocation === 'meet_room' && activeRec) {
      return { id: state.activeTabId, rec: activeRec };
    }
    const meetTabs = getMeetTabRecords();
    return meetTabs.length > 0 ? meetTabs[0] : null;
  }

  function getTabIndexMap() {
    const map = new Map();
    const meetTabs = getMeetTabRecords();
    meetTabs.forEach((item, idx) => map.set(item.id, idx + 1));
    return map;
  }

  function formatBackgroundStatus(rec) {
    if (!rec) return { text: 'No Meet tab', tone: '' };
    if (rec.discarded || rec.visibilityState === TAB_VISIBILITY_STATES.DISCARDED) {
      return { text: 'Discarded (frozen)', tone: 'is-warn' };
    }
    if (rec.visibilityState === TAB_VISIBILITY_STATES.FROZEN) {
      return { text: 'Frozen by Chrome', tone: 'is-warn' };
    }
    if (rec.visibilityState === TAB_VISIBILITY_STATES.HIDDEN) {
      return { text: 'Background tab (hidden)', tone: 'is-ok' };
    }
    if (rec.visibilityState === TAB_VISIBILITY_STATES.VISIBLE) {
      if (rec.windowFocused === false) {
        return { text: 'Visible (unfocused window)', tone: 'is-ok' };
      }
      return { text: 'Visible (active)', tone: 'is-ok' };
    }
    return { text: 'Unknown', tone: '' };
  }

  function createActivityIcon(type) {
    const wrap = document.createElement('span');
    wrap.className = 'act-icon';
    let svgPath = '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 15"/>';

    switch (type) {
      case ACTIVITY_TYPES.CONFIRMED:
        wrap.classList.add('is-success');
        svgPath = '<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/>';
        break;
      case ACTIVITY_TYPES.ACTION_PERFORMED:
        wrap.classList.add('is-info');
        svgPath = '<polyline points="20 6 9 17 4 12"/>';
        break;
      case ACTIVITY_TYPES.VIEW_ALL_OPENED:
        wrap.classList.add('is-info');
        svgPath = '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/>';
        break;
      case ACTIVITY_TYPES.AUTOMATION_ENABLED:
        wrap.classList.add('is-success');
        svgPath = '<polygon points="5 3 19 12 5 21 5 3"/>';
        break;
      case ACTIVITY_TYPES.AUTOMATION_PAUSED:
        svgPath = '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>';
        break;
      case ACTIVITY_TYPES.STILL_VISIBLE:
      case ACTIVITY_TYPES.UI_WARNING:
        wrap.classList.add('is-warn');
        svgPath = '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>';
        break;
      case ACTIVITY_TYPES.ERROR:
        wrap.classList.add('is-error');
        svgPath = '<circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/>';
        break;
      case ACTIVITY_TYPES.COUNTERS_RESET:
        svgPath = '<polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>';
        break;
      default:
        break;
    }

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.1');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.innerHTML = svgPath;
    wrap.appendChild(svg);
    return wrap;
  }

  function deriveStatusDisplay() {
    const rec = getActiveTabRecord();
    const loc = state.activeTabLocation;
    const isCurrentMeetRoom = loc === 'meet_room';
    const enabled = isCurrentMeetRoom ? getEffectiveEnabled(rec) : state.settings.enabled;
    const meetCount = getMeetTabRecords().length;

    const locText =
      loc === 'meet_room'
        ? 'This Meet tab'
        : loc === 'meet_home'
          ? 'Meet home'
          : meetCount > 0
            ? `${meetCount} Meet tab${meetCount > 1 ? 's' : ''}`
            : loc === 'non_meet'
              ? 'Not a Meet tab'
              : 'Standby';

    if (!enabled) {
      return {
        enabled: false,
        badgeClass: 'is-off',
        badgeText: 'Paused',
        heroTitle: isCurrentMeetRoom ? 'Paused on this tab' : 'Default is paused',
        heroSubtitle: isCurrentMeetRoom
          ? 'Toggle on to resume admitting in this meeting'
          : 'New Meet tabs start paused (active tabs keep overrides)',
        statusText: 'Paused',
        statusClass: '',
        tabContext: locText,
        emptyText: 'Automation is paused.'
      };
    }

    if (rec && rec.state === TAB_STATES.ERROR) {
      return {
        enabled: true,
        badgeClass: 'is-error',
        badgeText: 'Error',
        heroTitle: 'Automation needs attention',
        heroSubtitle: rec.note || 'An error occurred in this Meet tab',
        statusText: 'Error',
        statusClass: 'is-error',
        tabContext: locText,
        emptyText: 'No admissions recorded yet.'
      };
    }

    if (rec && (rec.discarded || rec.visibilityState === TAB_VISIBILITY_STATES.DISCARDED)) {
      return {
        enabled: true,
        badgeClass: 'is-warn',
        badgeText: 'Discarded',
        heroTitle: 'Tab discarded by Chrome',
        heroSubtitle: 'Restore this Meet tab to resume monitoring',
        statusText: 'Discarded',
        statusClass: 'is-warn',
        tabContext: locText,
        emptyText: 'Chrome halted this tab to save memory.'
      };
    }

    if (rec && rec.state === TAB_STATES.UI_WARNING) {
      return {
        enabled: true,
        badgeClass: 'is-warn',
        badgeText: 'Check UI',
        heroTitle: 'Automation is active',
        heroSubtitle: 'Join prompt seen; button not recognized',
        statusText: 'Check UI',
        statusClass: 'is-warn',
        tabContext: locText,
        emptyText: 'Check custom labels if Meet is non-English.'
      };
    }

    if (isCurrentMeetRoom) {
      const statusLabel =
        rec && rec.state === TAB_STATES.CONFIRMED
          ? 'Active'
          : rec && rec.state === TAB_STATES.ACTION_PERFORMED
            ? 'Admitting'
            : 'Waiting';
      return {
        enabled: true,
        badgeClass: 'is-on',
        badgeText: 'Active',
        heroTitle: 'Active on this Meet tab',
        heroSubtitle:
          rec && rec.note ? `This tab · ${rec.note}` : 'Monitoring independently in background',
        statusText: statusLabel,
        statusClass: 'is-success',
        tabContext: locText,
        emptyText: 'No waiting participants detected yet.'
      };
    }

    return {
      enabled: true,
      badgeClass: 'is-on',
      badgeText: 'Active',
      heroTitle: meetCount > 0 ? 'Monitoring background Meet' : 'Automation is active',
      heroSubtitle:
        meetCount > 0
          ? `${meetCount} open meeting${meetCount > 1 ? 's' : ''} tracked independently`
          : loc === 'meet_home'
            ? 'Meet home · Start or join a class'
            : 'Ready · Open a Google Meet call',
      statusText: meetCount > 0 ? 'Running' : 'Ready',
      statusClass: 'is-success',
      tabContext: locText,
      emptyText: 'No activity yet — open a Meet class to begin.'
    };
  }

  function renderMeetTabs() {
    const meetTabs = getMeetTabRecords();
    meetTabsList.textContent = '';

    if (meetTabs.length === 0) {
      setHidden(meetTabsSection, true);
      return;
    }

    setHidden(meetTabsSection, false);
    meetTabs.forEach(({ id, rec }, idx) => {
      const isCurrent = id === state.activeTabId;
      const isOn = getEffectiveEnabled(rec);

      const row = document.createElement('div');
      row.className = 'meet-tab-row';

      const meta = document.createElement('div');
      meta.className = 'meet-tab-meta';

      const titleRow = document.createElement('div');
      titleRow.className = 'meet-tab-title-row';

      const title = document.createElement('span');
      title.className = 'meet-tab-title';
      title.textContent = isCurrent ? `Meet #${idx + 1} (current)` : `Meet #${idx + 1}`;
      titleRow.appendChild(title);

      const chip = document.createElement('span');
      chip.className = 'meet-tab-chip';
      if (rec.discarded || rec.visibilityState === TAB_VISIBILITY_STATES.DISCARDED) {
        chip.classList.add('is-warn');
        chip.textContent = 'Discarded';
      } else if (rec.visibilityState === TAB_VISIBILITY_STATES.FROZEN) {
        chip.classList.add('is-warn');
        chip.textContent = 'Frozen';
      } else if (rec.visibilityState === TAB_VISIBILITY_STATES.HIDDEN) {
        chip.classList.add('is-bg');
        chip.textContent = 'Background';
      } else if (rec.connected && rec.observerActive) {
        chip.textContent = 'Watching';
      } else {
        chip.classList.add('is-warn');
        chip.textContent = 'Pending';
      }
      titleRow.appendChild(chip);

      const sub = document.createElement('span');
      sub.className = 'meet-tab-sub';
      sub.textContent = `${rec.sessionActions} actions · ${rec.sessionConfirmed} confirmed · ${isOn ? 'ON' : 'OFF'}`;

      meta.appendChild(titleRow);
      meta.appendChild(sub);

      const label = document.createElement('label');
      label.className = 'mini-switch';
      label.setAttribute('aria-label', `Toggle Meet tab ${idx + 1}`);

      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = isOn;
      input.addEventListener('change', () => {
        setTabEnabled(id, input.checked);
      });

      const slider = document.createElement('span');
      slider.className = 'mini-slider';

      label.appendChild(input);
      label.appendChild(slider);

      row.appendChild(meta);
      row.appendChild(label);
      meetTabsList.appendChild(row);
    });
  }

  function renderDiagnostics() {
    const meetTabs = getMeetTabRecords();
    const inspected = getInspectedMeetTab();
    const rec = inspected ? inspected.rec : null;
    const enabled = rec ? getEffectiveEnabled(rec) : state.settings.enabled;
    const bgInfo = formatBackgroundStatus(rec);

    const setDiag = (el, text, tone) => {
      el.textContent = text;
      el.className = `diag-val ${tone || ''}`.trim();
    };

    if (meetTabs.length === 0) {
      setDiag(diagMeetDetectedEl, 'No', '');
    } else {
      setDiag(
        diagMeetDetectedEl,
        meetTabs.length === 1 ? 'Yes (1 tab)' : `Yes (${meetTabs.length} tabs)`,
        'is-ok'
      );
    }

    setDiag(diagEnabledEl, enabled ? 'Enabled (ON)' : 'Paused (OFF)', enabled ? 'is-ok' : '');
    setDiag(
      diagConnectedEl,
      rec && rec.connected ? 'Yes' : rec && rec.discarded ? 'Halted' : 'No',
      rec && rec.connected ? 'is-ok' : rec ? 'is-warn' : ''
    );
    setDiag(
      diagObserverEl,
      rec && rec.observerActive ? 'Active' : 'Inactive',
      rec && rec.observerActive ? 'is-ok' : rec ? 'is-warn' : ''
    );
    setDiag(
      diagLastObsEl,
      rec && rec.lastDomObservationAt ? formatClockTime(rec.lastDomObservationAt) : 'Never',
      ''
    );
    setDiag(
      diagLastActionEl,
      rec && rec.lastActionAt ? formatClockTime(rec.lastActionAt) : 'None',
      ''
    );
    setDiag(diagBgStatusEl, bgInfo.text, bgInfo.tone);

    const err = (rec && rec.lastError) || state.stats.lastError;
    setDiag(diagErrorEl, err ? err.message : 'None', err ? 'is-bad' : '');

    // Render timestamped diagnostic log
    const entries = state.session.diagLog || [];
    diagLogList.textContent = '';
    if (entries.length === 0) {
      setHidden(diagLogEmpty, false);
      setHidden(diagLogList, true);
      return;
    }

    setHidden(diagLogEmpty, true);
    setHidden(diagLogList, false);
    const tabMap = getTabIndexMap();

    entries.slice(0, 30).forEach((entry) => {
      const li = document.createElement('li');
      li.className = 'diag-log-item';
      const timeStr = formatClockTime(entry.timestamp);
      const tabPrefix =
        meetTabs.length > 1 && Number.isInteger(entry.tabId) && tabMap.has(entry.tabId)
          ? `[M${tabMap.get(entry.tabId)}] `
          : '';
      const line = `${timeStr} | ${tabPrefix}${entry.message}`;
      li.textContent = line;
      li.title = line;
      diagLogList.appendChild(li);
    });
  }

  function renderActivity() {
    const entries = state.stats.recentActivity;
    activityList.textContent = '';

    if (!entries || entries.length === 0) {
      activityEmpty.hidden = false;
      activityList.hidden = true;
      return;
    }

    activityEmpty.hidden = true;
    activityList.hidden = false;

    const tabMap = getTabIndexMap();
    const showTabTags = tabMap.size > 1;
    const shown = entries.slice(0, 12);

    for (const ev of shown) {
      const li = document.createElement('li');
      li.className = 'activity-item';

      const icon = createActivityIcon(ev.type);
      li.appendChild(icon);

      if (showTabTags && Number.isInteger(ev.tabId) && tabMap.has(ev.tabId)) {
        const tag = document.createElement('span');
        tag.className = 'act-tab-tag';
        tag.textContent = `M${tabMap.get(ev.tabId)}`;
        li.appendChild(tag);
      }

      const text = document.createElement('span');
      text.className = 'act-text';
      text.textContent = ev.message || ev.type;
      text.title = ev.message || '';

      const time = document.createElement('span');
      time.className = 'act-time';
      time.textContent = formatRelativeTime(ev.timestamp);

      li.appendChild(text);
      li.appendChild(time);
      activityList.appendChild(li);
    }
  }

  function render() {
    const { settings, stats, session } = state;
    const display = deriveStatusDisplay();
    const activeMeetRec = state.activeTabLocation === 'meet_room' ? getActiveTabRecord() : null;

    applyTheme(settings.theme);

    headerBadge.className = `status-pill ${display.badgeClass}`;
    headerBadgeText.textContent = display.badgeText;

    heroCard.classList.toggle('is-active', display.enabled && display.badgeClass === 'is-on');
    heroTitle.textContent = display.heroTitle;
    heroSubtitle.textContent = display.heroSubtitle;
    enabledToggle.checked = display.enabled;
    defaultEnabledToggle.checked = settings.enabled;

    totalActionsEl.textContent = String(stats.totalActionsPerformed);
    totalConfirmedEl.textContent = `${stats.totalConfirmed} confirmed`;

    if (activeMeetRec) {
      sessionLabelEl.textContent = 'This tab';
      sessionActionsEl.textContent = String(activeMeetRec.sessionActions);
      sessionConfirmedEl.textContent = `${activeMeetRec.sessionConfirmed} confirmed`;
    } else {
      sessionLabelEl.textContent = 'This session';
      sessionActionsEl.textContent = String(session.sessionActions);
      sessionConfirmedEl.textContent = `${session.sessionConfirmed} confirmed`;
    }

    statusValueEl.textContent = display.statusText;
    statusValueEl.className = `stat-status ${display.statusClass}`.trim();
    tabContextEl.textContent = display.tabContext;
    activityEmptyText.textContent = display.emptyText;

    delaySelect.value = String(settings.delayMs);
    if (!delaySelect.value) {
      delaySelect.value = '400';
    }
    viewAllToggle.checked = settings.autoOpenViewAll;
    keepPanelToggle.checked = settings.keepPeoplePanelOpen;
    toastToggle.checked = settings.showToast;

    const customCount = countCustomLabels(settings.customLabels);
    customLabelCountEl.textContent = customCount > 0 ? `${customCount} added` : 'Default';

    if (!labelsDirty) {
      customAdmitInput.value = settings.customLabels.admit.join(', ');
      customAdmitAllInput.value = settings.customLabels.admitAll.join(', ');
      customViewAllInput.value = settings.customLabels.viewAll.join(', ');
    }

    renderMeetTabs();
    renderDiagnostics();

    if (stats.lastError && stats.lastError.timestamp !== errorDismissedFor) {
      setError(stats.lastError.message);
    }

    renderActivity();
  }

  function queryActiveTab() {
    return new Promise((resolve) => {
      if (!chrome.tabs || typeof chrome.tabs.query !== 'function') {
        resolve();
        return;
      }
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          resolve();
          return;
        }
        const tab = tabs && tabs[0];
        if (!tab) {
          resolve();
          return;
        }
        state.activeTabId = Number.isInteger(tab.id) ? tab.id : null;
        const urlStr = tab.url || '';
        if (!urlStr) {
          state.activeTabLocation = 'unknown';
          resolve();
          return;
        }
        try {
          const parsed = new URL(urlStr);
          if (parsed.hostname === 'meet.google.com' && isMeetingPath(parsed.pathname)) {
            state.activeTabLocation = 'meet_room';
          } else if (parsed.hostname === 'meet.google.com') {
            state.activeTabLocation = 'meet_home';
          } else {
            state.activeTabLocation = 'non_meet';
          }
        } catch {
          state.activeTabLocation = 'unknown';
        }
        resolve();
      });
    });
  }

  async function refreshState() {
    try {
      const response = await sendMessage(MESSAGE_TYPES.GET_STATE);
      state.settings = sanitizeSettings(response.settings);
      state.stats = sanitizeStats(response.stats);
      state.session = sanitizeSessionState(response.session);
      render();
    } catch (err) {
      const friendly = formatFriendlyError(err);
      setError(friendly.message);
      diagErrorEl.textContent = friendly.message;
    }
  }

  async function updateSettings(patch) {
    try {
      const response = await sendMessage(MESSAGE_TYPES.UPDATE_SETTINGS, patch);
      state.settings = sanitizeSettings(response.settings);
      render();
      return true;
    } catch (err) {
      const friendly = formatFriendlyError(err);
      setError(friendly.message);
      return false;
    }
  }

  async function setTabEnabled(targetTabId, enabled) {
    try {
      await sendMessage(MESSAGE_TYPES.SET_TAB_ENABLED, { tabId: targetTabId, enabled });
      await refreshState();
      return true;
    } catch (err) {
      const friendly = formatFriendlyError(err);
      setError(friendly.message);
      return false;
    }
  }

  async function recoverMeetTabs(specificTabId) {
    try {
      const payload = Number.isInteger(specificTabId) ? { tabId: specificTabId } : {};
      await sendMessage(MESSAGE_TYPES.RECOVER_TAB, payload);
      await refreshState();
    } catch (err) {
      setError(formatFriendlyError(err).message);
    }
  }

  function withInlineConfirm(button, defaultText, confirmText, actionFn) {
    if (button.dataset.confirming === 'true') {
      button.dataset.confirming = 'false';
      button.textContent = defaultText;
      button.classList.remove('is-confirming');
      const existing = confirmTimers.get(button);
      if (existing) clearTimeout(existing);
      actionFn();
      return;
    }

    button.dataset.confirming = 'true';
    button.textContent = confirmText;
    button.classList.add('is-confirming');
    const prev = confirmTimers.get(button);
    if (prev) clearTimeout(prev);
    const tid = setTimeout(() => {
      button.dataset.confirming = 'false';
      button.textContent = defaultText;
      button.classList.remove('is-confirming');
    }, 3500);
    confirmTimers.set(button, tid);
  }

  function showLabelsFeedback(text) {
    labelsFeedback.textContent = text;
    if (feedbackTimer) clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(() => {
      labelsFeedback.textContent = '';
    }, 2200);
  }

  function openDiagnosticsView() {
    setView('settings');
    if (diagnosticsSection && typeof diagnosticsSection.scrollIntoView === 'function') {
      diagnosticsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  // Event bindings
  navToggleBtn.addEventListener('click', () => {
    setView(currentView === 'settings' ? 'overview' : 'settings');
  });

  openLabelsBtn.addEventListener('click', () => {
    setView('settings');
    customAdmitInput.focus();
  });

  if (openDiagQuickBtn) {
    openDiagQuickBtn.addEventListener('click', openDiagnosticsView);
  }
  if (footerDiagBtn) {
    footerDiagBtn.addEventListener('click', openDiagnosticsView);
  }

  recoverTabBtn.addEventListener('click', () => {
    const target = state.activeTabLocation === 'meet_room' ? state.activeTabId : null;
    recoverMeetTabs(target);
  });

  clearDiagBtn.addEventListener('click', async () => {
    try {
      await sendMessage(MESSAGE_TYPES.CLEAR_DIAG_LOG);
      await refreshState();
    } catch (err) {
      setError(formatFriendlyError(err).message);
    }
  });

  themeQuickBtn.addEventListener('click', () => {
    const effective = resolveEffectiveTheme(state.settings.theme);
    const next = effective === 'dark' ? 'light' : 'dark';
    updateSettings({ theme: next });
  });

  for (const btn of themeButtons) {
    btn.addEventListener('click', () => {
      const choice = btn.getAttribute('data-theme-choice');
      if (choice) updateSettings({ theme: choice });
    });
  }

  enabledToggle.addEventListener('change', () => {
    const next = enabledToggle.checked;
    if (state.activeTabLocation === 'meet_room' && Number.isInteger(state.activeTabId)) {
      setTabEnabled(state.activeTabId, next);
      return;
    }
    state.settings = { ...state.settings, enabled: next };
    render();
    updateSettings({ enabled: next });
  });

  defaultEnabledToggle.addEventListener('change', () => {
    updateSettings({ enabled: defaultEnabledToggle.checked });
  });

  delaySelect.addEventListener('change', () => {
    updateSettings({ delayMs: Number(delaySelect.value) });
  });

  viewAllToggle.addEventListener('change', () => {
    updateSettings({ autoOpenViewAll: viewAllToggle.checked });
  });

  keepPanelToggle.addEventListener('change', () => {
    updateSettings({ keepPeoplePanelOpen: keepPanelToggle.checked });
  });

  toastToggle.addEventListener('change', () => {
    updateSettings({ showToast: toastToggle.checked });
  });

  for (const input of [customAdmitInput, customAdmitAllInput, customViewAllInput]) {
    input.addEventListener('input', () => {
      labelsDirty = true;
    });
  }

  saveLabelsBtn.addEventListener('click', async () => {
    const raw = {
      admit: customAdmitInput.value.split(','),
      admitAll: customAdmitAllInput.value.split(','),
      viewAll: customViewAllInput.value.split(',')
    };
    const { customLabels, warnings } = sanitizeCustomLabelsWithFeedback(raw);
    if (warnings.length > 0) {
      labelsWarnings.textContent = warnings.join(' ');
      labelsWarnings.hidden = false;
    } else {
      labelsWarnings.hidden = true;
      labelsWarnings.textContent = '';
    }

    const ok = await updateSettings({ customLabels });
    if (ok) {
      labelsDirty = false;
      customAdmitInput.value = customLabels.admit.join(', ');
      customAdmitAllInput.value = customLabels.admitAll.join(', ');
      customViewAllInput.value = customLabels.viewAll.join(', ');
      showLabelsFeedback('Saved');
    }
  });

  quickResetBtn.addEventListener('click', () => {
    withInlineConfirm(quickResetBtn, 'Reset counts', 'Confirm reset', async () => {
      try {
        await sendMessage(MESSAGE_TYPES.RESET_COUNTERS, { scope: 'all' });
        await refreshState();
      } catch (err) {
        setError(formatFriendlyError(err).message);
      }
    });
  });

  resetSessionBtn.addEventListener('click', () => {
    withInlineConfirm(resetSessionBtn, 'Reset', 'Confirm', async () => {
      try {
        await sendMessage(MESSAGE_TYPES.RESET_COUNTERS, { scope: 'session' });
        await refreshState();
      } catch (err) {
        setError(formatFriendlyError(err).message);
      }
    });
  });

  resetTotalBtn.addEventListener('click', () => {
    withInlineConfirm(resetTotalBtn, 'Reset', 'Confirm', async () => {
      try {
        await sendMessage(MESSAGE_TYPES.RESET_COUNTERS, { scope: 'total' });
        await refreshState();
      } catch (err) {
        setError(formatFriendlyError(err).message);
      }
    });
  });

  clearActivityBtn.addEventListener('click', () => {
    withInlineConfirm(clearActivityBtn, 'Clear', 'Confirm', async () => {
      try {
        errorDismissedFor = null;
        await sendMessage(MESSAGE_TYPES.CLEAR_ACTIVITY);
        setError('');
        await refreshState();
      } catch (err) {
        setError(formatFriendlyError(err).message);
      }
    });
  });

  dismissErrorBtn.addEventListener('click', () => {
    if (state.stats.lastError) {
      errorDismissedFor = state.stats.lastError.timestamp;
    }
    setError('');
  });

  helpBtn.addEventListener('click', () => {
    const url = chrome.runtime.getURL('help.html');
    if (chrome.tabs && typeof chrome.tabs.create === 'function') {
      chrome.tabs.create({ url });
    } else if (typeof window.open === 'function') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  });

  chrome.storage.onChanged.addListener(() => {
    refreshState();
  });

  // Initialize version from manifest
  try {
    const manifest = chrome.runtime.getManifest();
    if (manifest && manifest.version) {
      versionLabel.textContent = `v${manifest.version}`;
    }
  } catch {
    // Keep default label.
  }

  // Boot: paint immediately from state, then run a lightweight live tab reconciliation.
  Promise.all([queryActiveTab(), refreshState()])
    .then(() => {
      render();
      // Trigger non-blocking health/ping sync so diagnostics show fresh live observer state.
      const target = state.activeTabLocation === 'meet_room' ? state.activeTabId : null;
      return sendMessage(MESSAGE_TYPES.RECOVER_TAB, target !== null ? { tabId: target } : {}).catch(() => null);
    })
    .then(() => refreshState());
})();
