'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const shared = require('../shared.js');
const { createChromeMock, flushMicrotasks } = require('./helpers/mock-dom.js');

const BG_CODE = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

function bootBackground(mock) {
  let intervalCalls = 0;
  const sandbox = {
    globalThis: null,
    chrome: mock.chrome,
    MeetAutoAdmitShared: shared,
    importScripts: () => {},
    setInterval: () => {
      intervalCalls += 1;
      return intervalCalls;
    },
    clearInterval: () => {},
    console,
    Date,
    Math,
    Promise,
    Set,
    Map,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    URL
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(BG_CODE, sandbox, { filename: 'background.js' });
  return { getIntervalCalls: () => intervalCalls };
}

test('background service worker uses no setInterval keep-alive and registers 1-minute reconcile alarm', async () => {
  const mock = createChromeMock();
  const bg = bootBackground(mock);
  mock._triggerInstalled();
  await flushMicrotasks();

  assert.equal(bg.getIntervalCalls(), 0);
  assert.ok(
    mock._alarmsCreated.some(
      (a) => a.name === 'meet-auto-admit-reconcile' && a.info.periodInMinutes === 1
    )
  );
});

test('migrates v1.0.0 legacy storage and strips participant names on install', async () => {
  const mock = createChromeMock({
    initialLocal: {
      enabled: false,
      admittedCount: 12,
      recentEvents: [{ label: 'Alice Secret', timestamp: 123 }]
    }
  });
  bootBackground(mock);
  mock._triggerInstalled();
  await flushMicrotasks();

  assert.equal(mock._local._data.enabled, false);
  assert.equal(mock._local._data.totalActionsPerformed, 12);
  assert.equal(mock._local._data.totalConfirmed, 0);
  assert.equal('admittedCount' in mock._local._data, false);
  assert.equal('recentEvents' in mock._local._data, false);
  assert.equal(mock._badge.text, 'OFF');
  assert.equal(mock._badge.color, '#64748b');
});

test('multi-tab concurrent REPORT_ACTION and CONFIRM_ACTION avoid lost updates and duplicates', async () => {
  const mock = createChromeMock();
  bootBackground(mock);
  mock._triggerInstalled();
  await flushMicrotasks();

  const [r1, r2, dup] = await Promise.all([
    mock._send({
      type: shared.MESSAGE_TYPES.REPORT_ACTION,
      payload: { actionId: 'adm_tab1_0001', kind: 'admit', count: 1 }
    }, 101),
    mock._send({
      type: shared.MESSAGE_TYPES.REPORT_ACTION,
      payload: { actionId: 'all_tab2_0001', kind: 'admitAll', count: 3 }
    }, 202),
    mock._send({
      type: shared.MESSAGE_TYPES.REPORT_ACTION,
      payload: { actionId: 'adm_tab1_0001', kind: 'admit', count: 1 }
    }, 101)
  ]);

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(dup.duplicate, true);

  await Promise.all([
    mock._send({ type: shared.MESSAGE_TYPES.CONFIRM_ACTION, payload: { actionId: 'adm_tab1_0001' } }, 101),
    mock._send({ type: shared.MESSAGE_TYPES.CONFIRM_ACTION, payload: { actionId: 'adm_tab1_0001' } }, 101),
    mock._send({ type: shared.MESSAGE_TYPES.CONFIRM_ACTION, payload: { actionId: 'all_tab2_0001' } }, 202)
  ]);

  const state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.stats.totalActionsPerformed, 4);
  assert.equal(state.stats.totalConfirmed, 4);
  assert.equal(state.session.sessionActions, 4);
  assert.equal(state.session.sessionConfirmed, 4);
  assert.equal(state.session.tabsById['101'].sessionActions, 1);
  assert.equal(state.session.tabsById['202'].sessionActions, 3);
});

test('independent per-tab ON/OFF state survives global default changes, tab switching, and closing other tabs', async () => {
  const mock = createChromeMock({
    initialTabs: [
      { id: 1, windowId: 10, url: 'https://meet.google.com/aaa-bbbb-ccc', active: true, discarded: false },
      { id: 2, windowId: 10, url: 'https://meet.google.com/ddd-eeee-fff', active: false, discarded: false },
      { id: 3, windowId: 10, url: 'https://meet.google.com/ggg-hhhh-iii', active: false, discarded: false }
    ]
  });
  mock._setTabMessageHandler((tabId, msg) => {
    if (msg.type === shared.MESSAGE_TYPES.PING_CONTENT) {
      return { ok: true, isMeetPage: true, observerActive: true, visibilityState: 'visible' };
    }
    return { ok: true };
  });
  bootBackground(mock);
  mock._triggerInstalled();
  await flushMicrotasks();

  // Register A, B, C
  await mock._send({
    type: shared.MESSAGE_TYPES.REGISTER_TAB,
    payload: { isMeetPage: true, observerActive: true, visibilityState: 'visible', reason: 'boot' }
  }, 1);
  await mock._send({
    type: shared.MESSAGE_TYPES.REGISTER_TAB,
    payload: { isMeetPage: true, observerActive: true, visibilityState: 'hidden', reason: 'boot' }
  }, 2);
  await mock._send({
    type: shared.MESSAGE_TYPES.REGISTER_TAB,
    payload: { isMeetPage: true, observerActive: true, visibilityState: 'hidden', reason: 'boot' }
  }, 3);

  // Set explicit overrides: A=ON, B=ON, C=OFF
  await mock._send({ type: shared.MESSAGE_TYPES.SET_TAB_ENABLED, payload: { tabId: 1, enabled: true } });
  await mock._send({ type: shared.MESSAGE_TYPES.SET_TAB_ENABLED, payload: { tabId: 2, enabled: true } });
  await mock._send({ type: shared.MESSAGE_TYPES.SET_TAB_ENABLED, payload: { tabId: 3, enabled: false } });

  assert.equal(mock._badgesByTab[1].text, 'ON');
  assert.equal(mock._badgesByTab[2].text, 'ON');
  assert.equal(mock._badgesByTab[3].text, 'OFF');

  // Changing global default to false must NOT overwrite explicit A/B/C overrides
  await mock._send({ type: shared.MESSAGE_TYPES.UPDATE_SETTINGS, payload: { enabled: false } });
  const afterGlobal = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(afterGlobal.session.tabsById['1'].enabled, true);
  assert.equal(afterGlobal.session.tabsById['2'].enabled, true);
  assert.equal(afterGlobal.session.tabsById['3'].enabled, false);

  // Closing tab 1 must NOT affect tab 2 or tab 3
  mock._triggerTabRemoved(1);
  await flushMicrotasks();
  const afterClose = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(afterClose.session.tabsById['1'], undefined);
  assert.equal(afterClose.session.tabsById['2'].enabled, true);
  assert.equal(afterClose.session.tabsById['3'].enabled, false);
});

test('recovers missing content script via scripting.executeScript on activation and handles discard/undiscard and navigation', async () => {
  const mock = createChromeMock({
    initialTabs: [
      { id: 10, windowId: 1, url: 'https://meet.google.com/abc-defg-hij', active: false, discarded: false }
    ]
  });
  let responds = false;
  mock._setTabMessageHandler((tabId, msg) => {
    if (msg.type === shared.MESSAGE_TYPES.PING_CONTENT) {
      if (!responds) return { __lastError: 'Could not establish connection. Receiving end does not exist.' };
      return { ok: true, isMeetPage: true, observerActive: true, visibilityState: 'visible', lastDomObservationAt: 1700000005000 };
    }
    return { ok: true };
  });

  bootBackground(mock);
  mock._triggerInstalled();
  await flushMicrotasks();

  // Missing receiver -> injected recovery script automatically
  assert.equal(mock._injectedScripts.length, 1);
  assert.equal(mock._injectedScripts[0].target.tabId, 10);

  // Tab gets discarded by Chrome
  mock._triggerTabUpdated(10, { discarded: true }, { id: 10, windowId: 1, url: 'https://meet.google.com/abc-defg-hij', discarded: true });
  await flushMicrotasks();
  let state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.session.tabsById['10'].discarded, true);
  assert.equal(state.session.tabsById['10'].connected, false);
  assert.equal(state.session.tabsById['10'].visibilityState, 'discarded');

  // Tab restored & script responds -> no duplicate injection needed
  responds = true;
  mock._triggerTabUpdated(10, { discarded: false }, { id: 10, windowId: 1, url: 'https://meet.google.com/abc-defg-hij', discarded: false });
  await flushMicrotasks();
  assert.equal(mock._injectedScripts.length, 1);
  state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.session.tabsById['10'].connected, true);
  assert.equal(state.session.tabsById['10'].discarded, false);

  // Window loses focus -> updates windowFocused metadata
  mock._triggerWindowFocusChanged(-1);
  await flushMicrotasks();
  state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.session.tabsById['10'].windowFocused, false);

  // Tab navigates away from Meet -> cleaned up from tabsById
  mock._triggerTabUpdated(10, { url: 'https://example.com/' }, { id: 10, windowId: 1, url: 'https://example.com/' });
  await flushMicrotasks();
  state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.session.tabsById['10'], undefined);
});

test('service worker restart preserves local totals, per-tab overrides, and diagLog', async () => {
  const mock = createChromeMock({
    initialTabs: [{ id: 55, windowId: 1, url: 'https://meet.google.com/xyz-uvwx-rst', active: true, discarded: false }]
  });
  mock._setTabMessageHandler(() => ({ ok: true, isMeetPage: true, observerActive: true, visibilityState: 'hidden' }));
  bootBackground(mock);
  mock._triggerInstalled();
  await flushMicrotasks();

  await mock._send({ type: shared.MESSAGE_TYPES.SET_TAB_ENABLED, payload: { tabId: 55, enabled: false } });
  await mock._send({
    type: shared.MESSAGE_TYPES.REPORT_ACTION,
    payload: { actionId: 'adm_restart_1', kind: 'admit', count: 2 }
  }, 55);
  await mock._send({
    type: shared.MESSAGE_TYPES.UPDATE_SETTINGS,
    payload: { theme: 'dark', enabled: false }
  });
  await mock._send({
    type: shared.MESSAGE_TYPES.REPORT_DIAG,
    payload: { event: 'waiting_detected', message: 'Waiting participant detected' }
  }, 55);

  // Simulate SW suspension & fresh restart on the same storage backing
  bootBackground(mock);
  mock._triggerStartup();
  await flushMicrotasks();

  assert.equal(mock._badge.text, 'OFF');
  const state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.stats.totalActionsPerformed, 2);
  assert.equal(state.session.sessionActions, 2);
  assert.equal(state.session.tabsById['55'].enabled, false);
  assert.equal(state.settings.theme, 'dark');
  assert.equal(state.settings.enabled, false);
  assert.ok(state.session.diagLog.some((d) => d.event === 'waiting_detected'));
});

test('rejects unauthorized sender IDs and propagates storage errors cleanly', async () => {
  const mock = createChromeMock();
  bootBackground(mock);
  await flushMicrotasks();

  const badSender = await mock._sendFromSender(
    { type: shared.MESSAGE_TYPES.GET_STATE },
    { id: 'malicious-ext-id' }
  );
  assert.equal(badSender.ok, false);

  mock._errorRef.lastErrorMessage = 'Access denied';
  const failed = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /storage/i);
});

test('supports resetting session vs total counters, clearing activity/diag log, and tab cleanup', async () => {
  const mock = createChromeMock();
  bootBackground(mock);
  mock._triggerInstalled();
  await flushMicrotasks();

  await mock._send({
    type: shared.MESSAGE_TYPES.REPORT_ACTION,
    payload: { actionId: 'adm_reset_001', kind: 'admit', count: 2 }
  }, 77);

  await mock._send({
    type: shared.MESSAGE_TYPES.RESET_COUNTERS,
    payload: { scope: 'session' }
  });
  let state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.stats.totalActionsPerformed, 2);
  assert.equal(state.session.sessionActions, 0);

  await mock._send({
    type: shared.MESSAGE_TYPES.RESET_COUNTERS,
    payload: { scope: 'total' }
  });
  state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.stats.totalActionsPerformed, 0);

  await mock._send({ type: shared.MESSAGE_TYPES.CLEAR_ACTIVITY });
  await mock._send({ type: shared.MESSAGE_TYPES.CLEAR_DIAG_LOG });
  state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.stats.recentActivity.length, 0);
  assert.equal(state.session.diagLog.length, 0);

  mock._triggerTabRemoved(77);
  await flushMicrotasks();
  state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.session.tabsById['77'], undefined);
});

test('ensureReconcileAlarm creates missing alarm once and does not reset existing alarm on SW restart', async () => {
  const mock = createChromeMock();
  bootBackground(mock);
  await flushMicrotasks();
  assert.equal(mock._alarmsCreated.length, 1);
  assert.equal(mock._alarmsCreated[0].name, 'meet-auto-admit-reconcile');
  assert.equal(mock._alarmsCreated[0].info.periodInMinutes, 1);

  // Restart service worker with alarm already registered -> must NOT recreate it
  bootBackground(mock);
  mock._triggerStartup();
  await flushMicrotasks();
  assert.equal(mock._alarmsCreated.length, 1);

  // If alarm API reports an error on get(), do not crash or recreate blindly
  mock._alarmsStore.clear();
  mock._errorRef.lastErrorMessage = 'Alarm API error';
  bootBackground(mock);
  await flushMicrotasks();
  assert.equal(mock._alarmsCreated.length, 1);
  mock._errorRef.lastErrorMessage = null;
});

test('reconcile alarm and window focus loss dispatch SCAN_NOW only to eligible enabled Meet tabs', async () => {
  const mock = createChromeMock({
    initialTabs: [
      { id: 1, windowId: 10, url: 'https://meet.google.com/aaa-bbbb-ccc', active: true, discarded: false },
      { id: 2, windowId: 10, url: 'https://meet.google.com/ddd-eeee-fff', active: false, discarded: false },
      { id: 3, windowId: 10, url: 'https://meet.google.com/ggg-hhhh-iii', active: false, discarded: true },
      { id: 4, windowId: 10, url: 'https://meet.google.com/landing', active: false, discarded: false }
    ]
  });
  mock._setTabMessageHandler((tabId, msg) => {
    if (msg.type === shared.MESSAGE_TYPES.PING_CONTENT) {
      return { ok: true, isMeetPage: true, observerActive: true, visibilityState: 'visible', windowFocused: true };
    }
    return { ok: true };
  });

  bootBackground(mock);
  mock._triggerInstalled();
  await flushMicrotasks();

  // Disable tab 2 independently
  await mock._send({ type: shared.MESSAGE_TYPES.SET_TAB_ENABLED, payload: { tabId: 2, enabled: false } });
  mock._tabMessages.length = 0;

  // Fire reconcile alarm -> only enabled non-discarded Meet room tab 1 gets SCAN_NOW
  mock._triggerAlarm({ name: 'meet-auto-admit-reconcile' });
  await flushMicrotasks();

  const alarmScans = mock._tabMessages
    .filter((m) => m.msg.type === shared.MESSAGE_TYPES.SCAN_NOW)
    .map((m) => m.tabId);
  assert.deepEqual(alarmScans, [1]);

  // Simulate Meet window losing focus -> syncs both connected tabs, sends SCAN_NOW only to enabled tab 1
  mock._tabMessages.length = 0;
  mock._triggerWindowFocusChanged(-1);
  await flushMicrotasks();

  const syncs = mock._tabMessages.filter((m) => m.msg.type === shared.MESSAGE_TYPES.SYNC_TAB_STATE);
  assert.ok(syncs.some((m) => m.tabId === 1 && m.msg.payload.windowFocused === false && m.msg.payload.enabled === true));
  assert.ok(syncs.some((m) => m.tabId === 2 && m.msg.payload.windowFocused === false && m.msg.payload.enabled === false));

  const blurScans = mock._tabMessages
    .filter((m) => m.msg.type === shared.MESSAGE_TYPES.SCAN_NOW)
    .map((m) => m.tabId);
  assert.deepEqual(blurScans, [1]);

  // Manual activation of connected enabled tab 1 dispatches SCAN_NOW; disabled tab 2 does not
  mock._tabMessages.length = 0;
  mock._triggerTabActivated({ tabId: 1 });
  mock._triggerTabActivated({ tabId: 2 });
  await flushMicrotasks();

  const actScans = mock._tabMessages
    .filter((m) => m.msg.type === shared.MESSAGE_TYPES.SCAN_NOW)
    .map((m) => m.tabId);
  assert.deepEqual(actScans, [1]);
});

test('handles SCAN_NOW delivery failures gracefully without breaking service worker', async () => {
  const mock = createChromeMock({
    initialTabs: [
      { id: 88, windowId: 1, url: 'https://meet.google.com/aaa-bbbb-ccc', active: true, discarded: false }
    ]
  });
  mock._setTabMessageHandler((tabId, msg) => {
    if (msg.type === shared.MESSAGE_TYPES.PING_CONTENT) {
      return { ok: true, isMeetPage: true, observerActive: true, visibilityState: 'visible', windowFocused: true };
    }
    if (msg.type === shared.MESSAGE_TYPES.SCAN_NOW) {
      return { __lastError: 'The message port closed before a response was received.' };
    }
    return { ok: true };
  });

  bootBackground(mock);
  mock._triggerInstalled();
  await flushMicrotasks();

  mock._triggerAlarm({ name: 'meet-auto-admit-reconcile' });
  await flushMicrotasks();

  const state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.ok, true);
  assert.equal(state.session.tabsById['88'].connected, true);
});

test('stale reconciliation cannot re-enable a tab toggled OFF or dispatch SCAN_NOW; rapid OFF -> ON and multi-tab remain consistent', async () => {
  const mock = createChromeMock({
    initialTabs: [
      { id: 11, windowId: 1, url: 'https://meet.google.com/aaa-bbbb-ccc', active: true, discarded: false },
      { id: 22, windowId: 1, url: 'https://meet.google.com/ddd-eeee-fff', active: false, discarded: false }
    ]
  });

  // Track the simulated content script's view of syncSeq & enabled per tab
  const tabView = {
    11: { syncSeq: 0, enabled: false },
    22: { syncSeq: 0, enabled: false }
  };
  let interceptTab11OffDuringAlarm = false;

  mock._setTabMessageHandler((tabId, msg) => {
    if (msg.type === shared.MESSAGE_TYPES.PING_CONTENT) {
      return { ok: true, isMeetPage: true, observerActive: true, visibilityState: 'visible', windowFocused: true };
    }
    if (msg.type === shared.MESSAGE_TYPES.SYNC_TAB_STATE) {
      const incoming = msg.payload.syncSeq;
      if (interceptTab11OffDuringAlarm && tabId === 11 && msg.payload.enabled === true) {
        // Simulate user toggling tab 11 OFF while older reconciliation sync is in flight!
        interceptTab11OffDuringAlarm = false;
        return mock._send({ type: shared.MESSAGE_TYPES.SET_TAB_ENABLED, payload: { tabId: 11, enabled: false } })
          .then(() => {
            if (incoming < tabView[11].syncSeq) {
              return { ok: true, stale: true, syncSeq: tabView[11].syncSeq };
            }
            tabView[11] = { syncSeq: incoming, enabled: msg.payload.enabled };
            return { ok: true, stale: false, syncSeq: incoming };
          });
      }
      if (Number.isInteger(incoming) && incoming < tabView[tabId].syncSeq) {
        return { ok: true, stale: true, syncSeq: tabView[tabId].syncSeq };
      }
      if (Number.isInteger(incoming)) tabView[tabId].syncSeq = incoming;
      tabView[tabId].enabled = msg.payload.enabled;
      return { ok: true, stale: false, syncSeq: tabView[tabId].syncSeq };
    }
    return { ok: true };
  });

  bootBackground(mock);
  mock._triggerInstalled();
  await flushMicrotasks();

  // Trigger stale reconciliation race: alarm reads enabled=true, user switches tab 11 OFF before alarm's SCAN_NOW
  mock._tabMessages.length = 0;
  interceptTab11OffDuringAlarm = true;
  mock._triggerAlarm({ name: 'meet-auto-admit-reconcile' });
  await flushMicrotasks(16);

  const stateAfterRace = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(stateAfterRace.session.tabsById['11'].enabled, false);
  assert.equal(tabView[11].enabled, false);
  assert.equal(stateAfterRace.session.tabsById['22'].enabled, null);
  assert.equal(tabView[22].enabled, true);
  // Tab 11 must NOT receive SCAN_NOW after being disabled; tab 22 still receives it
  const tab11Scans = mock._tabMessages.filter((m) => m.tabId === 11 && m.msg.type === shared.MESSAGE_TYPES.SCAN_NOW);
  const tab22Scans = mock._tabMessages.filter((m) => m.tabId === 22 && m.msg.type === shared.MESSAGE_TYPES.SCAN_NOW);
  assert.equal(tab11Scans.length, 0);
  assert.ok(tab22Scans.length >= 1);

  // Rapid OFF -> ON on tab 11 keeps monotonic syncSeq and leaves tab 11 ON without affecting tab 22
  const seqBefore = stateAfterRace.session.tabsById['11'].syncSeq;
  await mock._send({ type: shared.MESSAGE_TYPES.SET_TAB_ENABLED, payload: { tabId: 11, enabled: false } });
  await mock._send({ type: shared.MESSAGE_TYPES.SET_TAB_ENABLED, payload: { tabId: 11, enabled: true } });
  const finalState = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(finalState.session.tabsById['11'].enabled, true);
  assert.ok(finalState.session.tabsById['11'].syncSeq >= seqBefore + 2);
  assert.equal(tabView[11].enabled, true);
  assert.equal(tabView[22].enabled, true);
});

test('tabs.onActivated verifies live tab state and skips redundant SCAN_NOW on load_complete', async () => {
  const mock = createChromeMock({
    initialTabs: [
      { id: 31, windowId: 1, url: 'https://meet.google.com/aaa-bbbb-ccc', active: true, discarded: false }
    ]
  });
  mock._setTabMessageHandler((tabId, msg) => {
    if (msg.type === shared.MESSAGE_TYPES.PING_CONTENT) {
      return { ok: true, isMeetPage: true, observerActive: true, visibilityState: 'visible', windowFocused: true };
    }
    return { ok: true, stale: false };
  });

  bootBackground(mock);
  mock._triggerInstalled();
  await flushMicrotasks();

  // load_complete syncs via SYNC_TAB_STATE and should NOT send a redundant SCAN_NOW
  mock._tabMessages.length = 0;
  mock._triggerTabUpdated(31, { status: 'complete' }, mock._tabs[0]);
  await flushMicrotasks();
  assert.equal(
    mock._tabMessages.filter((m) => m.msg.type === shared.MESSAGE_TYPES.SYNC_TAB_STATE).length,
    1
  );
  assert.equal(
    mock._tabMessages.filter((m) => m.msg.type === shared.MESSAGE_TYPES.SCAN_NOW).length,
    0
  );

  // If live tab was discarded before onUpdated updated session, onActivated must NOT send SCAN_NOW
  mock._tabs[0].discarded = true;
  mock._tabMessages.length = 0;
  mock._triggerTabActivated({ tabId: 31 });
  await flushMicrotasks();
  assert.equal(
    mock._tabMessages.filter((m) => m.msg.type === shared.MESSAGE_TYPES.SCAN_NOW).length,
    0
  );
  const discardedState = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(discardedState.session.tabsById['31'].discarded, true);

  // If live tab navigated away from Meet, onActivated must clean up session record and NOT send SCAN_NOW
  mock._tabs[0].discarded = false;
  mock._tabs[0].url = 'https://example.com/';
  mock._tabMessages.length = 0;
  mock._triggerTabActivated({ tabId: 31 });
  await flushMicrotasks();
  assert.equal(
    mock._tabMessages.filter((m) => m.msg.type === shared.MESSAGE_TYPES.SCAN_NOW).length,
    0
  );
  const leftState = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(leftState.session.tabsById['31'], undefined);
});

test('chrome.tabs.onReplaced during tab discard preserves explicit enabled=false override, counters, and syncSeq', async () => {
  const mock = createChromeMock({
    initialTabs: [
      { id: 41, windowId: 1, url: 'https://meet.google.com/ddd-eeee-fff', active: false, discarded: false }
    ]
  });
  mock._setTabMessageHandler((tabId, msg) => {
    if (msg.type === shared.MESSAGE_TYPES.PING_CONTENT) {
      return { ok: true, isMeetPage: true, observerActive: true, visibilityState: 'hidden', windowFocused: false };
    }
    return { ok: true, stale: false };
  });

  bootBackground(mock);
  mock._triggerInstalled();
  await flushMicrotasks();

  await mock._send({ type: shared.MESSAGE_TYPES.SET_TAB_ENABLED, payload: { tabId: 41, enabled: false } });
  await mock._send({
    type: shared.MESSAGE_TYPES.REPORT_ACTION,
    payload: { actionId: 'adm_disc_001', kind: 'admit', count: 2 }
  }, 41);
  const before = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  const prevSeq = before.session.tabsById['41'].syncSeq;

  // Simulate Chrome discarding tab 41 and assigning replacement tab ID 42 (discarded: true)
  mock._tabs[0] = { id: 42, windowId: 1, url: 'https://meet.google.com/ddd-eeee-fff', active: false, discarded: true };
  mock._triggerTabReplaced(42, 41);
  await flushMicrotasks();

  const after = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(after.session.tabsById['41'], undefined);
  assert.ok(after.session.tabsById['42']);
  assert.equal(after.session.tabsById['42'].enabled, false);
  assert.equal(after.session.tabsById['42'].discarded, true);
  assert.equal(after.session.tabsById['42'].sessionActions, 2);
  assert.ok(after.session.tabsById['42'].syncSeq > prevSeq);
  assert.equal(mock._badgesByTab[42].text, 'OFF');
});

test('swallows async badge Promise rejections on replaced/closed tabs', async () => {
  const mock = createChromeMock({
    initialTabs: [
      { id: 91, windowId: 1, url: 'https://meet.google.com/aaa-bbbb-ccc', active: false, discarded: false }
    ]
  });
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    mock.chrome.action.setBadgeText = () => Promise.reject(new Error('No tab with id: 91.'));
    mock.chrome.action.setBadgeBackgroundColor = () => Promise.reject(new Error('No tab with id: 91.'));
    mock.chrome.action.setBadgeTextColor = () => Promise.reject(new Error('No tab with id: 91.'));
    mock._setTabMessageHandler((tabId, msg) => {
      if (msg.type === shared.MESSAGE_TYPES.PING_CONTENT) {
        return { ok: true, isMeetPage: true, observerActive: true, visibilityState: 'hidden' };
      }
      return { ok: true };
    });

    bootBackground(mock);
    mock._triggerInstalled();
    await flushMicrotasks();
    mock._triggerTabReplaced(92, 91);
    await flushMicrotasks(12);
    assert.equal(unhandled.length, 0);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('clears transient inject_failed lastError after reconnect while preserving runtime errors', async () => {
  const mock = createChromeMock({
    initialTabs: [
      { id: 61, windowId: 1, url: 'https://meet.google.com/aaa-bbbb-ccc', active: false, discarded: false }
    ]
  });
  let injectOk = false;
  let pingOk = false;
  mock.chrome.scripting.executeScript = (_details, cb) => {
    if (!injectOk) {
      mock.chrome.runtime.lastError = { message: 'Cannot access contents of url during reload' };
      cb();
      mock.chrome.runtime.lastError = null;
      return;
    }
    cb([]);
  };
  mock._setTabMessageHandler((tabId, msg) => {
    if (msg.type === shared.MESSAGE_TYPES.PING_CONTENT) {
      return pingOk
        ? { ok: true, isMeetPage: true, observerActive: true, visibilityState: 'visible' }
        : { __lastError: 'Could not establish connection. Receiving end does not exist.' };
    }
    return { ok: true };
  });

  bootBackground(mock);
  mock._triggerInstalled();
  await flushMicrotasks();

  let state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.session.tabsById['61'].lastError.code, 'inject_failed');

  // Recovery succeeds on reload complete -> transient inject_failed clears
  injectOk = true;
  pingOk = true;
  mock._triggerTabUpdated(61, { status: 'complete' }, mock._tabs[0]);
  await flushMicrotasks();
  state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.session.tabsById['61'].connected, true);
  assert.equal(state.session.tabsById['61'].lastError, null);

  // Runtime click_failed error must NOT be cleared on subsequent PING_CONTENT
  await mock._send(
    { type: shared.MESSAGE_TYPES.REPORT_ERROR, payload: { code: 'click_failed', message: 'Click threw error' } },
    61
  );
  mock._triggerTabUpdated(61, { status: 'complete' }, mock._tabs[0]);
  await flushMicrotasks();
  state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.session.tabsById['61'].lastError.code, 'click_failed');
});
