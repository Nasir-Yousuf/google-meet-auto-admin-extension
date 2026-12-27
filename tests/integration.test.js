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
  const sandbox = {
    globalThis: null,
    chrome: mock.chrome,
    MeetAutoAdmitShared: shared,
    importScripts: () => {},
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
    Error
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(BG_CODE, sandbox, { filename: 'background.js' });
}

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

  // Fire 2 simultaneous tabs admitting at the exact same moment + duplicate retry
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

  // Confirm both (plus duplicate confirm)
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

test('service worker restart preserves local totals and session counts', async () => {
  const mock = createChromeMock();
  bootBackground(mock);
  mock._triggerInstalled();
  await flushMicrotasks();

  await mock._send({
    type: shared.MESSAGE_TYPES.REPORT_ACTION,
    payload: { actionId: 'adm_restart_1', kind: 'admit', count: 2 }
  }, 55);
  await mock._send({
    type: shared.MESSAGE_TYPES.UPDATE_SETTINGS,
    payload: { theme: 'dark', enabled: false }
  });

  // Simulate SW suspension & fresh restart on the same storage backing
  bootBackground(mock);
  mock._triggerStartup();
  await flushMicrotasks();

  assert.equal(mock._badge.text, 'OFF');
  const state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.stats.totalActionsPerformed, 2);
  assert.equal(state.session.sessionActions, 2);
  assert.equal(state.settings.theme, 'dark');
  assert.equal(state.settings.enabled, false);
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

test('supports resetting session vs total counters, clearing activity, and tab cleanup', async () => {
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
  state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.stats.recentActivity.length, 0);

  mock._triggerTabRemoved(77);
  await flushMicrotasks();
  state = await mock._send({ type: shared.MESSAGE_TYPES.GET_STATE });
  assert.equal(state.session.tabsById['77'], undefined);
});
