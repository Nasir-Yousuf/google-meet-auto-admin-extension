(function () {
  'use strict';

  const shared = globalThis.MeetAutoAdmitShared;
  if (!shared) return;

  const {
    MESSAGE_TYPES,
    TAB_STATES,
    ACTIVITY_TYPES,
    DEFAULT_SETTINGS,
    DEFAULT_STATS,
    SESSION_DEFAULTS,
    sanitizeSettings,
    sanitizeStats,
    sanitizeSessionState,
    sanitizeCustomLabelsWithFeedback,
    formatFriendlyError,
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
  const sessionActionsEl = document.getElementById('sessionActionsEl');
  const sessionConfirmedEl = document.getElementById('sessionConfirmedEl');
  const statusValueEl = document.getElementById('statusValueEl');
  const tabContextEl = document.getElementById('tabContextEl');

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

  const customAdmitInput = document.getElementById('customAdmitInput');
  const customAdmitAllInput = document.getElementById('customAdmitAllInput');
  const customViewAllInput = document.getElementById('customViewAllInput');
  const saveLabelsBtn = document.getElementById('saveLabelsBtn');
  const labelsFeedback = document.getElementById('labelsFeedback');
  const labelsWarnings = document.getElementById('labelsWarnings');

  const resetSessionBtn = document.getElementById('resetSessionBtn');
  const resetTotalBtn = document.getElementById('resetTotalBtn');
  const clearActivityBtn = document.getElementById('clearActivityBtn');

  const diagTabEl = document.getElementById('diagTabEl');
  const diagErrorEl = document.getElementById('diagErrorEl');
  const versionLabel = document.getElementById('versionLabel');
  const helpBtn = document.getElementById('helpBtn');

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
    // Show moon in light mode (click for dark) and sun in dark mode (click for light).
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
    try {
      return new Date(timestamp).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch {
      return '';
    }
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

  function getActiveTabRecord() {
    if (state.activeTabId === null) return null;
    return state.session.tabsById[String(state.activeTabId)] || null;
  }

  function deriveStatusDisplay() {
    const enabled = state.settings.enabled;
    const rec = getActiveTabRecord();
    const loc = state.activeTabLocation;

    const locText =
      loc === 'meet_room'
        ? 'In Google Meet'
        : loc === 'meet_home'
          ? 'Meet home'
          : loc === 'non_meet'
            ? 'Not a Meet tab'
            : 'Standby';

    if (!enabled) {
      return {
        badgeClass: 'is-off',
        badgeText: 'Paused',
        heroTitle: 'Automation is paused',
        heroSubtitle: 'Toggle on to resume admitting participants',
        statusText: 'Paused',
        statusClass: '',
        tabContext: locText,
        emptyText: 'Automation is paused.'
      };
    }

    if (rec && rec.state === TAB_STATES.ERROR) {
      return {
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

    if (rec && rec.state === TAB_STATES.UI_WARNING) {
      return {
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

    if (loc === 'meet_room') {
      const statusLabel =
        rec && rec.state === TAB_STATES.CONFIRMED
          ? 'Active'
          : rec && rec.state === TAB_STATES.ACTION_PERFORMED
            ? 'Admitting'
            : 'Waiting';
      return {
        badgeClass: 'is-on',
        badgeText: 'Active',
        heroTitle: 'Automation is active',
        heroSubtitle:
          rec && rec.note ? `${locText} · ${rec.note}` : 'In Google Meet · Waiting for participants',
        statusText: statusLabel,
        statusClass: 'is-success',
        tabContext: locText,
        emptyText: 'No waiting participants detected yet.'
      };
    }

    return {
      badgeClass: 'is-on',
      badgeText: 'Active',
      heroTitle: 'Automation is active',
      heroSubtitle:
        loc === 'meet_home'
          ? 'Meet home · Start or join a class'
          : 'Ready · Open a Google Meet call',
      statusText: 'Ready',
      statusClass: 'is-success',
      tabContext: locText,
      emptyText: 'No activity yet — open a Meet class to begin.'
    };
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

    const shown = entries.slice(0, 12);
    for (const ev of shown) {
      const li = document.createElement('li');
      li.className = 'activity-item';

      const icon = createActivityIcon(ev.type);
      const text = document.createElement('span');
      text.className = 'act-text';
      text.textContent = ev.message || ev.type;
      text.title = ev.message || '';

      const time = document.createElement('span');
      time.className = 'act-time';
      time.textContent = formatRelativeTime(ev.timestamp);

      li.appendChild(icon);
      li.appendChild(text);
      li.appendChild(time);
      activityList.appendChild(li);
    }
  }

  function render() {
    const { settings, stats, session } = state;
    const display = deriveStatusDisplay();

    applyTheme(settings.theme);

    headerBadge.className = `status-pill ${display.badgeClass}`;
    headerBadgeText.textContent = display.badgeText;

    heroCard.classList.toggle('is-active', settings.enabled && display.badgeClass === 'is-on');
    heroTitle.textContent = display.heroTitle;
    heroSubtitle.textContent = display.heroSubtitle;
    enabledToggle.checked = settings.enabled;

    totalActionsEl.textContent = String(stats.totalActionsPerformed);
    totalConfirmedEl.textContent = `${stats.totalConfirmed} confirmed`;
    sessionActionsEl.textContent = String(session.sessionActions);
    sessionConfirmedEl.textContent = `${session.sessionConfirmed} confirmed`;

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

    diagTabEl.textContent = display.tabContext;
    diagErrorEl.textContent = stats.lastError ? stats.lastError.message : 'None';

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

  // Event bindings
  navToggleBtn.addEventListener('click', () => {
    setView(currentView === 'settings' ? 'overview' : 'settings');
  });

  openLabelsBtn.addEventListener('click', () => {
    setView('settings');
    customAdmitInput.focus();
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
    state.settings = { ...state.settings, enabled: next };
    render();
    updateSettings({ enabled: next });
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

  // Boot
  Promise.all([queryActiveTab(), refreshState()]).then(() => render());
})();
