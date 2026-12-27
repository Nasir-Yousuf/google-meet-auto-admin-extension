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
