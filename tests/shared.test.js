'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const shared = require('../shared.js');

test('sanitizeSettings applies defaults for invalid inputs', () => {
  const s = shared.sanitizeSettings({
    enabled: 'yes',
    delayMs: -50,
    showToast: 123,
    autoOpenViewAll: null,
    theme: 'neon',
    customLabels: { admit: ['  Admitir ', 'admitir', 'x', 'স্বীকার', ''] }
  });

  assert.equal(s.enabled, true);
  assert.equal(s.delayMs, 400);
  assert.equal(s.showToast, true);
  assert.equal(s.autoOpenViewAll, true);
  assert.equal(s.keepPeoplePanelOpen, true);
  assert.equal(s.theme, 'system');
  assert.deepEqual(s.customLabels.admit, ['admitir', 'স্বীকার']);

  const explicitOff = shared.sanitizeSettings({ keepPeoplePanelOpen: false });
  assert.equal(explicitOff.keepPeoplePanelOpen, false);
});

test('sanitizeCustomLabelsWithFeedback reports warnings clearly', () => {
  const tooLong = 'a'.repeat(shared.MAX_LABEL_LENGTH + 5);
  const { customLabels, warnings } = shared.sanitizeCustomLabelsWithFeedback({
    admit: ['a', 'Admitir', 'admitir', tooLong, 'বাংলা'],
    admitAll: Array.from({ length: 25 }, (_, i) => `label${i}`),
    viewAll: []
  });

  assert.deepEqual(customLabels.admit, ['admitir', 'বাংলা']);
  assert.equal(customLabels.admitAll.length, shared.MAX_CUSTOM_LABELS);
  assert.ok(warnings.some((w) => w.includes('single-character')));
  assert.ok(warnings.some((w) => w.includes('duplicate')));
  assert.ok(warnings.some((w) => w.includes('longer than')));
  assert.ok(warnings.some((w) => w.includes('Limited custom labels')));
});

test('sanitizeStats migrates v1.0.0 admittedCount and strips participant names', () => {
  const stats = shared.sanitizeStats({
    admittedCount: 7,
    recentActivity: [
      {
        id: 'act_1234',
        type: 'action_performed',
        count: 1,
        status: 'action_performed',
        message: 'Admit action performed (1 participant)',
        timestamp: 1700000000000,
        name: 'Alice Secret',
        label: 'Alice Secret'
      },
      { type: 'invalid_type', message: 'drop me' }
    ]
  });

  assert.equal(stats.totalActionsPerformed, 7);
  assert.equal(stats.totalConfirmed, 0);
  assert.equal(stats.recentActivity.length, 1);
  assert.equal('name' in stats.recentActivity[0], false);
  assert.equal('label' in stats.recentActivity[0], false);
});

test('sanitizeStats clamps totalConfirmed to totalActionsPerformed', () => {
  const stats = shared.sanitizeStats({
    totalActionsPerformed: 3,
    totalConfirmed: 99
  });
  assert.equal(stats.totalConfirmed, 3);
});

test('validateMessagePayload validates allowed types and rejects malformed payloads', () => {
  assert.equal(shared.validateMessagePayload(null).ok, false);
  assert.equal(shared.validateMessagePayload({ type: 'DELETE_ALL' }).ok, false);
  assert.equal(
    shared.validateMessagePayload({ type: 'REPORT_ACTION', payload: { actionId: 'bad', kind: 'admit' } }).ok,
    false
  );
  assert.equal(
    shared.validateMessagePayload({ type: 'REPORT_ACTION', payload: { actionId: 'adm_12345', kind: 'deny' } }).ok,
    false
  );

  const okAction = shared.validateMessagePayload({
    type: 'REPORT_ACTION',
    payload: { actionId: 'adm_12345', kind: 'admitAll', count: 4 }
  });
  assert.equal(okAction.ok, true);
  assert.equal(okAction.payload.count, 4);

  const okPatch = shared.validateMessagePayload({
    type: 'UPDATE_SETTINGS',
    payload: { enabled: false, theme: 'dark', injected: 'nope' }
  });
  assert.equal(okPatch.ok, true);
  assert.deepEqual(okPatch.payload, { enabled: false, theme: 'dark' });
});

test('isMeetingPath identifies rooms vs non-meeting routes', () => {
  assert.equal(shared.isMeetingPath('/abc-defg-hij'), true);
  assert.equal(shared.isMeetingPath('/lookup/myclass'), true);
  assert.equal(shared.isMeetingPath('/'), false);
  assert.equal(shared.isMeetingPath('/landing'), false);
  assert.equal(shared.isMeetingPath('/calling'), false);
  assert.equal(shared.isMeetingPath('/about'), false);
  assert.equal(shared.isMeetingPath('/new'), false);
});

test('formatFriendlyError maps technical errors to clear copy', () => {
  assert.equal(
    shared.formatFriendlyError('Extension context invalidated.').code,
    'context_invalidated'
  );
  assert.equal(
    shared.formatFriendlyError('QUOTA_BYTES quota exceeded').code,
    'storage_quota'
  );
  assert.equal(
    shared.formatFriendlyError('storage unavailable').code,
    'storage_error'
  );
});

test('validates new v1.3.0 messages and strips private fields from diagLog and tab records', () => {
  assert.equal(
    shared.validateMessagePayload({ type: 'SET_TAB_ENABLED', payload: { tabId: -1, enabled: true } }).ok,
    false
  );
  assert.equal(
    shared.validateMessagePayload({ type: 'SET_TAB_ENABLED', payload: { tabId: 42, enabled: 'yes' } }).ok,
    false
  );
  assert.deepEqual(
    shared.validateMessagePayload({ type: 'SET_TAB_ENABLED', payload: { tabId: 42, enabled: false } }),
    { ok: true, type: 'SET_TAB_ENABLED', payload: { tabId: 42, enabled: false } }
  );
  assert.equal(
    shared.validateMessagePayload({ type: 'REPORT_DIAG', payload: { event: 'unknown', message: 'hi' } }).ok,
    false
  );
  assert.equal(
    shared.validateMessagePayload({
      type: 'REGISTER_TAB',
      payload: {
        isMeetPage: true,
        observerActive: true,
        visibilityState: 'hidden',
        windowFocused: false,
        reason: 'resume'
      }
    }).ok,
    true
  );

  const rawDiag = Array.from({ length: 80 }, (_, i) => ({
    id: `dg_test_${i}`,
    event: 'observer_initialized',
    message: `Event ${i}`,
    timestamp: 1700000000000 + i,
    tabId: 12,
    participantName: 'SECRET NAME',
    url: 'https://meet.google.com/secret-code'
  }));
  const session = shared.sanitizeSessionState({
    tabsById: {
      12: {
        enabled: false,
        isMeetPage: true,
        connected: true,
        observerActive: true,
        visibilityState: 'hidden',
        sessionActions: 5,
        sessionConfirmed: 99
      }
    },
    diagLog: rawDiag
  });

  assert.equal(session.diagLog.length, shared.MAX_DIAG_ENTRIES);
  assert.equal('participantName' in session.diagLog[0], false);
  assert.equal('url' in session.diagLog[0], false);
  assert.equal(session.tabsById['12'].enabled, false);
  assert.equal(session.tabsById['12'].sessionConfirmed, 5);
  assert.equal(session.tabsById['12'].visibilityState, 'hidden');
  assert.match(shared.formatClockTime(1700000000000), /^\d{2}:\d{2}:\d{2}$/);
  assert.equal(shared.formatClockTime(null), 'Never');
  assert.equal(shared.isMeetRoomUrl('https://meet.google.com/abc-defg-hij'), true);
  assert.equal(shared.isMeetRoomUrl('https://meet.google.com/landing'), false);
  assert.equal(shared.isMeetRoomUrl('https://example.com/abc-defg-hij'), false);
  assert.deepEqual(
    shared.validateMessagePayload({ type: 'SYNC_TAB_STATE', payload: { tabId: 12, enabled: false, syncSeq: 7 } }),
    { ok: true, type: 'SYNC_TAB_STATE', payload: { tabId: 12, enabled: false, syncSeq: 7 } }
  );
  assert.equal(
    shared.validateMessagePayload({ type: 'SYNC_TAB_STATE', payload: { tabId: 12, enabled: false, syncSeq: -3 } }).payload.syncSeq,
    undefined
  );
  assert.equal(session.tabsById['12'].syncSeq, 0);
});
