'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const shared = require('../shared.js');
const matcher = require('../matcher.js');
const { makeElement, makeDocument, createChromeMock, flushMicrotasks } = require('./helpers/mock-dom.js');

const CONTENT_CODE = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');

function createContentEnv({
  pathname = '/abc-defg-hij',
  initialLocal = {},
  doc = makeDocument(),
  existingMock = null,
  existingSandbox = null
} = {}) {
  const mock = existingMock || createChromeMock({ initialLocal });
  const observers = existingSandbox ? existingSandbox._observers : [];
  const messages = existingSandbox ? existingSandbox._messages : [];
  const windowListeners = existingSandbox ? existingSandbox._windowListeners : new Map();

  if (!existingSandbox) {
    const origSend = mock.chrome.runtime.sendMessage.bind(mock.chrome.runtime);
    mock.chrome.runtime.sendMessage = (msg, cb) => {
      messages.push(msg);
      origSend(msg, cb);
    };
  }

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      this.observeTarget = null;
      this.observeOptions = null;
      observers.push(this);
    }
    observe(target, options) {
      this.observeTarget = target;
      this.observeOptions = options;
    }
    disconnect() {
      this.disconnected = true;
    }
    trigger(addedNodes, extra = {}) {
      if (!this.disconnected) {
        this.cb([{
          target: extra.target || doc.body,
          type: extra.type || 'childList',
          addedNodes,
          removedNodes: extra.removedNodes || [],
          attributeName: extra.attributeName
        }]);
      }
    }
  }

  let nowMs = 1_000_000;
  let nextTimerId = 1;
  const timers = new Map();
  const fakeSetTimeout = (fn, delay) => {
    const id = nextTimerId++;
    timers.set(id, { id, fn, runAt: nowMs + (delay || 0), interval: null });
    return id;
  };
  const fakeClearTimeout = (id) => timers.delete(id);
  const fakeSetInterval = (fn, delay) => {
    const id = nextTimerId++;
    timers.set(id, { id, fn, runAt: nowMs + (delay || 0), interval: delay });
    return id;
  };
  const fakeClearInterval = (id) => timers.delete(id);

  function advanceTimers(ms) {
    const target = nowMs + ms;
    while (true) {
      let earliest = null;
      for (const t of timers.values()) {
        if (t.runAt <= target && (!earliest || t.runAt < earliest.runAt)) {
          earliest = t;
        }
      }
      if (!earliest) break;
      nowMs = earliest.runAt;
      if (earliest.interval !== null) {
        earliest.runAt = nowMs + earliest.interval;
      } else {
        timers.delete(earliest.id);
      }
      earliest.fn();
    }
    nowMs = target;
  }

  const location = { pathname };
  const fakeWindow = {
    getComputedStyle: (el) => doc.defaultView.getComputedStyle(el),
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (windowListeners.has(type)) windowListeners.get(type).delete(fn);
    },
    dispatchEvent(type, ev = {}) {
      if (!windowListeners.has(type)) return;
      for (const fn of [...windowListeners.get(type)]) fn(ev);
    },
    matchMedia: () => ({ matches: false })
  };

  const sandbox = existingSandbox || {
    globalThis: null,
    console,
    Date: { now: () => nowMs },
    Math,
    Promise,
    Set,
    Map,
    WeakMap,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    PointerEvent: class FakePointerEvent { constructor(type, opts) { this.type = type; this.opts = opts; } },
    MouseEvent: class FakeMouseEvent { constructor(type, opts) { this.type = type; this.opts = opts; } },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    requestAnimationFrame: (fn) => fn(),
    queueMicrotask,
    MutationObserver: FakeMutationObserver,
    document: doc,
    window: fakeWindow,
    location,
    chrome: mock.chrome,
    MeetAutoAdmitShared: shared,
    MeetAutoAdmitMatcher: matcher,
    _observers: observers,
    _messages: messages,
    _windowListeners: windowListeners
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(CONTENT_CODE, sandbox, { filename: 'content.js' });

  return { mock, doc, observers, messages, location, fakeWindow, windowListeners, sandbox, advanceTimers, timers };
}

test('serializes multiple Admit buttons (one action at a time) and confirms detached prompt', async () => {
  const doc = makeDocument();
  const a1 = makeElement({ tag: 'BUTTON', text: 'Admit', onClick: () => a1.remove() });
  const a2 = makeElement({ tag: 'BUTTON', text: 'Admit', onClick: () => a2.remove() });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Two people want to join' }), a1, a2]
  });
  doc.body.appendChild(dialog);

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 400, showToast: true, autoOpenViewAll: true },
    doc
  });
  await flushMicrotasks();

  env.advanceTimers(600);
  assert.equal(a1.clickCount, 1);
  assert.equal(a2.clickCount, 0);

  env.advanceTimers(1300);
  const confirms = env.messages.filter((m) => m.type === shared.MESSAGE_TYPES.CONFIRM_ACTION);
  assert.equal(confirms.length, 1);

  env.advanceTimers(700);
  assert.equal(a2.clickCount, 1);
});

test('reports ACTION_STILL_VISIBLE when prompt does not clear after click', async () => {
  const doc = makeDocument();
  const sticky = makeElement({ tag: 'BUTTON', text: 'Admit' });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), sticky]
  });
  doc.body.appendChild(dialog);

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 0, showToast: false },
    doc
  });
  await flushMicrotasks();

  env.advanceTimers(200);
  assert.equal(sticky.clickCount, 1);

  env.advanceTimers(1300);
  assert.equal(
    env.messages.filter((m) => m.type === shared.MESSAGE_TYPES.ACTION_STILL_VISIBLE).length,
    1
  );
  assert.equal(
    env.messages.filter((m) => m.type === shared.MESSAGE_TYPES.CONFIRM_ACTION).length,
    0
  );
});

test('disabling automation cancels queued click immediately', async () => {
  const doc = makeDocument();
  const admit = makeElement({ tag: 'BUTTON', text: 'Admit' });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), admit]
  });
  doc.body.appendChild(dialog);

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 1000, showToast: false },
    doc
  });
  await flushMicrotasks();

  env.advanceTimers(300);
  assert.equal(admit.clickCount, 0);

  env.mock.chrome.storage.local.set({ enabled: false });
  await flushMicrotasks();

  env.advanceTimers(3000);
  assert.equal(admit.clickCount, 0);
});

test('starts disabled before storage resolves so OFF tabs never click on load', async () => {
  const doc = makeDocument();
  const admit = makeElement({ tag: 'BUTTON', text: 'Admit' });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), admit]
  });
  doc.body.appendChild(dialog);

  const env = createContentEnv({
    initialLocal: { enabled: false, delayMs: 0, showToast: false },
    doc
  });
  env.observers[0].trigger([dialog]);
  await flushMicrotasks();
  env.advanceTimers(2000);
  assert.equal(admit.clickCount, 0);
});

test('detects dynamic DOM insertion via MutationObserver and warns on unrecognized UI', async () => {
  const doc = makeDocument();
  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 400, showToast: false },
    doc
  });
  await flushMicrotasks();

  const prompt = makeElement({
    tag: 'DIV',
    attrs: { role: 'alertdialog' },
    children: [
      makeElement({ tag: 'SPAN', text: 'Someone wants to join this call' }),
      makeElement({ tag: 'BUTTON', text: 'Weird Label' })
    ]
  });
  doc.body.appendChild(prompt);
  env.observers[0].trigger([prompt]);

  env.advanceTimers(3000);
  const warnings = env.messages.filter(
    (m) =>
      m.type === shared.MESSAGE_TYPES.REPORT_TAB_STATUS &&
      m.payload.state === shared.TAB_STATES.UI_WARNING
  );
  assert.equal(warnings.length, 1);
});

test('shuts down gracefully and detaches listeners on "Extension context invalidated"', async () => {
  const doc = makeDocument();
  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 0, showToast: false },
    doc
  });
  await flushMicrotasks();

  assert.ok(env.doc._listenerCount('visibilitychange') > 0);
  env.mock.chrome.runtime.sendMessage = () => {
    throw new Error('Extension context invalidated.');
  };

  const admit = makeElement({ tag: 'BUTTON', text: 'Admit' });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), admit]
  });
  doc.body.appendChild(dialog);
  env.observers[0].trigger([dialog]);

  env.advanceTimers(200);
  assert.equal(env.observers[0].disconnected, true);
  assert.equal(env.doc._listenerCount('visibilitychange'), 0);
});

test('MutationObserver watches characterData and visibility attributes and reacts to pre-mounted dialog reveal', async () => {
  const doc = makeDocument();
  const admit = makeElement({ tag: 'BUTTON', text: 'Admit' });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog', hidden: 'true' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), admit]
  });
  doc.body.appendChild(dialog);
  doc.hidden = true;
  doc.visibilityState = 'hidden';

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 400, showToast: false },
    doc
  });
  await flushMicrotasks();

  const opts = env.observers[0].observeOptions;
  assert.equal(opts.characterData, true);
  assert.ok(opts.attributeFilter.includes('hidden'));
  assert.ok(opts.attributeFilter.includes('aria-hidden'));
  assert.ok(opts.attributeFilter.includes('class'));
  assert.ok(opts.attributeFilter.includes('style'));
  assert.equal(admit.clickCount, 0);

  // Reveal pre-mounted dialog by removing hidden attribute
  dialog.removeAttribute('hidden');
  env.observers[0].trigger([], { type: 'attributes', target: dialog, attributeName: 'hidden' });
  await flushMicrotasks();
  assert.equal(admit.clickCount, 1);
});

test('eliminates queuedAction deadlock when transitioning from foreground to background tab', async () => {
  const doc = makeDocument();
  const admit = makeElement({ tag: 'BUTTON', text: 'Admit' });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), admit]
  });
  doc.body.appendChild(dialog);

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 2000, showToast: false },
    doc
  });
  await flushMicrotasks();

  // Trigger scan in foreground -> queues action with 2000ms timer
  env.observers[0].trigger([dialog]);
  env.advanceTimers(200);
  assert.equal(admit.clickCount, 0);

  // User switches tab before 2000ms timer fires -> visibilitychange flushes immediately!
  doc.hidden = true;
  doc.visibilityState = 'hidden';
  doc._dispatch('visibilitychange');
  await flushMicrotasks();
  assert.equal(admit.clickCount, 1);
});

test('falls back to individual Admit button when Admit all is cooling down', async () => {
  const doc = makeDocument();
  const admitAll = makeElement({ tag: 'BUTTON', text: 'Admit all' }); // stays mounted
  const a1 = makeElement({ tag: 'BUTTON', text: 'Admit', attrs: { 'aria-label': 'Admit One' } });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Waiting to join' }), admitAll, a1]
  });
  doc.body.appendChild(dialog);
  doc.hidden = true;
  doc.visibilityState = 'hidden';

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 0, showToast: false },
    doc
  });
  await flushMicrotasks();

  assert.equal(admitAll.clickCount, 1);
  // Trigger next mutation while Admit all is cooling down -> falls back to individual Admit
  env.observers[0].trigger([a1]);
  await flushMicrotasks();
  assert.equal(a1.clickCount, 1);
});

test('idempotent injection guard prevents duplicate MutationObservers', async () => {
  const doc = makeDocument();
  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 0, showToast: false },
    doc
  });
  await flushMicrotasks();
  assert.equal(env.observers.length, 1);

  // Simulate re-injection while controller is still alive
  createContentEnv({
    initialLocal: { enabled: true, delayMs: 0, showToast: false },
    doc,
    existingMock: env.mock,
    existingSandbox: env.sandbox
  });
  await flushMicrotasks();
  assert.equal(env.observers.length, 1);
});

test('handles freeze -> resume, SYNC_TAB_STATE pause, and PING_CONTENT live diagnostics snapshot', async () => {
  const doc = makeDocument();
  const admit = makeElement({ tag: 'BUTTON', text: 'Admit' });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), admit]
  });

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 1000, showToast: false },
    doc
  });
  await flushMicrotasks();

  // Freeze -> resume re-registers tab
  doc._dispatch('freeze');
  doc._dispatch('resume');
  await flushMicrotasks();
  const registers = env.messages.filter((m) => m.type === shared.MESSAGE_TYPES.REGISTER_TAB);
  assert.ok(registers.length >= 2);

  // Queue an action, then pause via SYNC_TAB_STATE -> cancels immediately
  doc.body.appendChild(dialog);
  env.observers[0].trigger([dialog]);
  env.advanceTimers(200);
  const syncResp = await env.mock._send({
    type: shared.MESSAGE_TYPES.SYNC_TAB_STATE,
    payload: { tabId: 101, enabled: false }
  });
  assert.equal(syncResp.ok, true);
  env.advanceTimers(2500);
  assert.equal(admit.clickCount, 0);

  // PING_CONTENT reports accurate live diagnostics
  const ping = await env.mock._send({ type: shared.MESSAGE_TYPES.PING_CONTENT, payload: {} });
  assert.equal(ping.ok, true);
  assert.equal(ping.tabId, 101);
  assert.equal(ping.tabEnabled, false);
  assert.equal(ping.observerActive, true);
});

test('auto-opens collapsed People panel and clicks Admit immediately in background tab (document.hidden)', async () => {
  const doc = makeDocument();
  doc.hidden = true;
  doc.visibilityState = 'hidden';

  let peopleClicked = 0;
  let admitBtn = null;
  const peopleBtn = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People (1 waiting)', 'aria-expanded': 'false' },
    onClick: () => {
      peopleClicked += 1;
      peopleBtn.setAttribute('aria-expanded', 'true');
      admitBtn = makeElement({
        tag: 'BUTTON',
        text: 'Admit',
        style: { opacity: '0' },
        onClick: () => admitBtn.remove()
      });
      const panel = makeElement({
        tag: 'DIV',
        attrs: { role: 'complementary', 'aria-label': 'People' },
        children: [makeElement({ tag: 'SPAN', text: 'Waiting to join' }), admitBtn]
      });
      doc.body.appendChild(panel);
    }
  });
  doc.body.appendChild(peopleBtn);

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 2000, showToast: false, autoOpenViewAll: true },
    doc
  });
  await flushMicrotasks();

  env.observers[0].trigger([peopleBtn]);
  await flushMicrotasks();

  assert.equal(peopleClicked, 1);
  assert.ok(admitBtn);
  assert.equal(admitBtn.clickCount, 1);
});

test('keepPeoplePanelOpen opens a collapsed People button even with no waiting badge', async () => {
  const doc = makeDocument();
  const peopleBtn = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People', 'aria-expanded': 'false' },
    onClick: () => peopleBtn.setAttribute('aria-expanded', 'true')
  });
  doc.body.appendChild(peopleBtn);

  const env = createContentEnv({
    initialLocal: {
      enabled: true,
      delayMs: 400,
      showToast: false,
      autoOpenViewAll: true,
      keepPeoplePanelOpen: true
    },
    doc
  });
  await flushMicrotasks();

  env.advanceTimers(300);
  assert.equal(peopleBtn.clickCount, 1);

  env.advanceTimers(15000);
  assert.equal(peopleBtn.clickCount, 1);
});

test('does not deadlock when confirmTimer is throttled and dispatches Wiz pointer/mouse sequence', async () => {
  const doc = makeDocument();
  doc.hidden = true;
  doc.visibilityState = 'hidden';

  const events = [];
  function attachEventLog(el, label) {
    el.dispatchEvent = (ev) => {
      events.push(`${label}:${ev.type}`);
      return true;
    };
  }

  const a1 = makeElement({ tag: 'BUTTON', text: 'Admit', onClick: () => { events.push('a1:click'); a1.remove(); } });
  const a2 = makeElement({ tag: 'BUTTON', text: 'Admit', onClick: () => { events.push('a2:click'); a2.remove(); } });
  attachEventLog(a1, 'a1');
  attachEventLog(a2, 'a2');

  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Two people want to join' }), a1]
  });
  doc.body.appendChild(dialog);

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 400, showToast: false },
    doc
  });
  await flushMicrotasks();

  env.observers[0].trigger([dialog]);
  await flushMicrotasks();
  assert.equal(a1.clickCount, 1);

  dialog.appendChild(a2);
  env.observers[0].trigger([a2]);
  await flushMicrotasks();

  assert.equal(a2.clickCount, 1);
  assert.deepEqual(events.slice(0, 5), [
    'a1:pointerdown',
    'a1:mousedown',
    'a1:pointerup',
    'a1:mouseup',
    'a1:click'
  ]);
  env.observers[0].trigger([dialog]);
  await flushMicrotasks();
  const confirms = env.messages.filter((m) => m.type === shared.MESSAGE_TYPES.CONFIRM_ACTION);
  assert.equal(confirms.length, 2);
});

test('visible but unfocused window uses background execution path while rejecting unsafe candidates', async () => {
  const doc = makeDocument();
  doc.hidden = false;
  doc.visibilityState = 'visible';
  doc._setFocused(false);

  const strayBtn = makeElement({ tag: 'BUTTON', text: 'Admit' });
  const hiddenBtn = makeElement({ tag: 'BUTTON', text: 'Admit', style: { display: 'none' } });
  const ariaHiddenWrap = makeElement({
    tag: 'DIV',
    attrs: { 'aria-hidden': 'true' },
    children: [makeElement({ tag: 'BUTTON', text: 'Admit' })]
  });
  const fadeBtn = makeElement({
    tag: 'BUTTON',
    text: 'Admit',
    style: { opacity: '0' },
    onClick: () => fadeBtn.remove()
  });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), hiddenBtn, ariaHiddenWrap, fadeBtn]
  });
  doc.body.appendChild(strayBtn);
  doc.body.appendChild(dialog);

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 2000, showToast: false },
    doc
  });
  await flushMicrotasks();

  // Executes immediately (0ms) despite delayMs=2000 and document.hidden=false
  assert.equal(fadeBtn.clickCount, 1);
  assert.equal(strayBtn.clickCount, 0);
  assert.equal(hiddenBtn.clickCount, 0);
  assert.equal(ariaHiddenWrap.childNodes[0].clickCount, 0);
  assert.ok(env.observers[0].observeOptions.attributeFilter.includes('aria-pressed'));
});

test('window blur flushes eligible queued action immediately and rejects stale queued actions', async () => {
  const doc = makeDocument();
  const admit = makeElement({ tag: 'BUTTON', text: 'Admit' });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), admit]
  });
  doc.body.appendChild(dialog);

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 2000, showToast: false },
    doc
  });
  await flushMicrotasks();

  // Queue in focused foreground window (past 150ms scan throttle, well before 2000ms action delay)
  env.observers[0].trigger([dialog]);
  env.advanceTimers(200);
  assert.equal(admit.clickCount, 0);

  // User switches to another desktop app -> blur flushes queued action immediately
  doc._setFocused(false);
  env.fakeWindow.dispatchEvent('blur');
  assert.equal(admit.clickCount, 1);

  // Queue a second action, then detach button before blur -> stale action must NOT click
  doc._setFocused(true);
  const stale = makeElement({ tag: 'BUTTON', text: 'Admit' });
  dialog.appendChild(stale);
  env.observers[0].trigger([stale]);
  env.advanceTimers(200);
  assert.equal(stale.clickCount, 0);

  stale.remove();
  doc._setFocused(false);
  env.fakeWindow.dispatchEvent('blur');
  await flushMicrotasks();
  assert.equal(stale.clickCount, 0);
});

test('replaced document.body triggers observer recovery on SYNC_TAB_STATE and scans new body', async () => {
  const doc = makeDocument();
  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 0, showToast: false },
    doc
  });
  await flushMicrotasks();
  assert.equal(env.observers.length, 1);
  assert.equal(env.observers[0].observeTarget, doc.body);

  // Replace document.body (old body may even remain connected in synthetic edge case)
  const oldBody = doc.body;
  const newBody = makeElement({ tag: 'BODY', ownerDocument: doc });
  const admit = makeElement({ tag: 'BUTTON', text: 'Admit', onClick: () => admit.remove() });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), admit]
  });
  newBody.appendChild(dialog);
  doc.body = newBody;

  const pingBefore = await env.mock._send({ type: shared.MESSAGE_TYPES.PING_CONTENT, payload: {} });
  assert.equal(pingBefore.ok, true);
  // PING_CONTENT already reattached to the new body
  assert.equal(env.observers.length, 2);
  assert.equal(env.observers[0].disconnected, true);
  assert.equal(env.observers[1].observeTarget, newBody);
  assert.notEqual(env.observers[1].observeTarget, oldBody);

  // Replace body again and verify SYNC_TAB_STATE on an already-enabled tab recovers and clicks
  const thirdBody = makeElement({ tag: 'BODY', ownerDocument: doc });
  const admit2 = makeElement({ tag: 'BUTTON', text: 'Admit', onClick: () => admit2.remove() });
  thirdBody.appendChild(
    makeElement({
      tag: 'DIV',
      attrs: { role: 'dialog' },
      children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), admit2]
    })
  );
  doc.body = thirdBody;

  const syncRes = await env.mock._send({
    type: shared.MESSAGE_TYPES.SYNC_TAB_STATE,
    payload: { tabId: 42, enabled: true }
  });
  assert.equal(syncRes.ok, true);
  await flushMicrotasks();

  assert.equal(env.observers.length, 3);
  assert.equal(env.observers[1].disconnected, true);
  assert.equal(env.observers[2].observeTarget, thirdBody);
  assert.equal(admit2.clickCount, 1);
});

test('removedNodes-only mutation resolves pending confirmation without waiting for confirm timer', async () => {
  const doc = makeDocument();
  const admit = makeElement({ tag: 'BUTTON', text: 'Admit', onClick: () => admit.remove() });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), admit]
  });
  doc.body.appendChild(dialog);
  doc._setFocused(false);

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 400, showToast: false },
    doc
  });
  await flushMicrotasks();
  assert.equal(admit.clickCount, 1);
  assert.equal(env.messages.filter((m) => m.type === shared.MESSAGE_TYPES.CONFIRM_ACTION).length, 0);

  // Only removedNodes mutation fires (no addedNodes, no attribute change, no timer advance)
  env.observers[0].trigger([], { type: 'childList', removedNodes: [admit] });
  await flushMicrotasks();

  assert.equal(env.messages.filter((m) => m.type === shared.MESSAGE_TYPES.CONFIRM_ACTION).length, 1);
});

test('repeated scans never close an already-open People panel and avoid toggling ambiguous buttons', async () => {
  const doc = makeDocument();
  const peopleBtn = makeElement({ tag: 'BUTTON', attrs: { 'aria-label': 'People' } });
  const openDrawer = makeElement({
    tag: 'DIV',
    attrs: { role: 'complementary', 'aria-label': 'People' },
    children: [makeElement({ tag: 'SPAN', text: 'In call' })]
  });
  doc.body.appendChild(peopleBtn);
  doc.body.appendChild(openDrawer);

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 0, showToast: false, keepPeoplePanelOpen: true },
    doc
  });
  await flushMicrotasks();

  // Repeated scans and timer advances must never click the People toggle
  env.observers[0].trigger([openDrawer]);
  env.advanceTimers(35000);
  assert.equal(peopleBtn.clickCount, 0);

  // Ambiguous button with no state attr and no visible drawer: click at most once (no toggle loop)
  openDrawer.remove();
  env.observers[0].trigger([peopleBtn]);
  env.advanceTimers(35000);
  assert.equal(peopleBtn.clickCount, 1);
});

test('content script rejects stale out-of-order SYNC_TAB_STATE and honors rapid OFF -> ON sequence', async () => {
  const doc = makeDocument();
  const admit = makeElement({ tag: 'BUTTON', text: 'Admit', onClick: () => admit.remove() });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), admit]
  });

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 0, showToast: false },
    doc
  });
  await flushMicrotasks();

  // Newer OFF (syncSeq: 2) arrives first
  const offRes = await env.mock._send({
    type: shared.MESSAGE_TYPES.SYNC_TAB_STATE,
    payload: { tabId: 9, enabled: false, syncSeq: 2 }
  });
  assert.equal(offRes.stale, false);
  assert.equal(offRes.syncSeq, 2);

  // Older ON (syncSeq: 1) arrives late -> MUST be rejected
  doc.body.appendChild(dialog);
  const staleRes = await env.mock._send({
    type: shared.MESSAGE_TYPES.SYNC_TAB_STATE,
    payload: { tabId: 9, enabled: true, syncSeq: 1 }
  });
  assert.equal(staleRes.stale, true);
  assert.equal(staleRes.syncSeq, 2);
  await flushMicrotasks();
  assert.equal(admit.clickCount, 0);

  // Newer ON (syncSeq: 3) arrives -> accepted and admits
  const onRes = await env.mock._send({
    type: shared.MESSAGE_TYPES.SYNC_TAB_STATE,
    payload: { tabId: 9, enabled: true, syncSeq: 3 }
  });
  assert.equal(onRes.stale, false);
  assert.equal(onRes.syncSeq, 3);
  env.advanceTimers(200);
  await flushMicrotasks();
  assert.equal(admit.clickCount, 1);
});

test('observes inert attribute and clicks only after inert is removed', async () => {
  const doc = makeDocument();
  const admit = makeElement({ tag: 'BUTTON', text: 'Admit' });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog', inert: '' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), admit]
  });
  doc.body.appendChild(dialog);
  doc.hidden = true;
  doc.visibilityState = 'hidden';

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 0, showToast: false },
    doc
  });
  await flushMicrotasks();

  assert.ok(env.observers[0].observeOptions.attributeFilter.includes('inert'));
  assert.equal(admit.clickCount, 0);

  dialog.removeAttribute('inert');
  env.observers[0].trigger([], { type: 'attributes', target: dialog, attributeName: 'inert' });
  await flushMicrotasks();
  assert.equal(admit.clickCount, 1);
});

test('ambiguous People panel with waiting announcement does not toggle-loop', async () => {
  const doc = makeDocument();
  const peopleBtn = makeElement({ tag: 'BUTTON', attrs: { 'aria-label': 'People' } });
  const customDrawer = makeElement({
    tag: 'DIV',
    attrs: { role: 'region' },
    children: [
      makeElement({ tag: 'H2', text: 'Attendees' }),
      makeElement({ tag: 'DIV', attrs: { 'aria-live': 'polite' }, text: 'Someone wants to join this call' })
    ]
  });
  doc.body.appendChild(peopleBtn);
  doc.body.appendChild(customDrawer);

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 0, showToast: false, autoOpenViewAll: true, keepPeoplePanelOpen: true },
    doc
  });
  await flushMicrotasks();
  env.advanceTimers(35000);
  assert.equal(peopleBtn.clickCount, 1);
});

test('separate keep_open and waiting cooldowns allow prompt opening after min gap', async () => {
  const doc = makeDocument();
  const peopleBtn = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People', 'aria-expanded': 'false' },
    onClick: () => peopleBtn.setAttribute('aria-expanded', 'true')
  });
  doc.body.appendChild(peopleBtn);

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 0, showToast: false, autoOpenViewAll: true, keepPeoplePanelOpen: true },
    doc
  });
  await flushMicrotasks();
  env.advanceTimers(200);
  assert.equal(peopleBtn.clickCount, 1);

  // User closes panel right after boot, then a participant knocks 2s later (well under old 8s shared cooldown)
  peopleBtn.setAttribute('aria-expanded', 'false');
  peopleBtn.setAttribute('aria-label', 'People (1 waiting)');
  env.advanceTimers(2000);
  env.observers[0].trigger([peopleBtn]);
  await flushMicrotasks();
  env.advanceTimers(200);
  assert.equal(peopleBtn.clickCount, 2);
});

test('SYNC_TAB_STATE route change with enabled=false emits paused without transient waiting', async () => {
  const doc = makeDocument();
  const env = createContentEnv({
    pathname: '/room-a',
    initialLocal: { enabled: true, delayMs: 0, showToast: false },
    doc
  });
  await flushMicrotasks();

  env.messages.length = 0;
  env.location.pathname = '/room-b';
  await env.mock._send({
    type: shared.MESSAGE_TYPES.SYNC_TAB_STATE,
    payload: { tabId: 101, enabled: false, syncSeq: 2 }
  });
  await flushMicrotasks();

  const statuses = env.messages
    .filter((m) => m.type === shared.MESSAGE_TYPES.REPORT_TAB_STATUS)
    .map((m) => m.payload.state);
  assert.deepEqual(statuses, [shared.TAB_STATES.PAUSED]);
});

test('observes Document Picture-in-Picture window, admits inside PiP, and detaches on pagehide', async () => {
  const doc = makeDocument();
  doc.hidden = true;
  doc.visibilityState = 'hidden';

  const pipListeners = new Map();
  const pipApiListeners = new Map();
  const pipDoc = makeDocument();
  const pipWin = {
    closed: false,
    document: pipDoc,
    getComputedStyle: (el) => pipDoc.defaultView.getComputedStyle(el),
    addEventListener(type, fn) {
      if (!pipListeners.has(type)) pipListeners.set(type, new Set());
      pipListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (pipListeners.has(type)) pipListeners.get(type).delete(fn);
    },
    dispatch(type) {
      for (const fn of [...(pipListeners.get(type) || [])]) fn({});
    }
  };
  pipDoc.defaultView.PointerEvent = class { constructor(type, opts) { this.type = type; this.opts = opts; } };
  pipDoc.defaultView.MouseEvent = class { constructor(type, opts) { this.type = type; this.opts = opts; } };

  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 0, showToast: false },
    doc
  });
  env.fakeWindow.documentPictureInPicture = {
    window: null,
    addEventListener(type, fn) {
      if (!pipApiListeners.has(type)) pipApiListeners.set(type, new Set());
      pipApiListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (pipApiListeners.has(type)) pipApiListeners.get(type).delete(fn);
    }
  };
  await flushMicrotasks();

  // Re-check healthy observer with PiP already open
  env.fakeWindow.documentPictureInPicture.window = pipWin;
  await env.mock._send({ type: shared.MESSAGE_TYPES.PING_CONTENT, payload: {} });
  assert.equal(env.observers.length, 2);
  assert.equal(env.observers[1].observeTarget, pipDoc.body);

  const pipAdmit = makeElement({ tag: 'BUTTON', text: 'Admit', onClick: () => pipAdmit.remove() });
  const pipDlg = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), pipAdmit]
  });
  pipDoc.body.appendChild(pipDlg);
  env.observers[1].trigger([pipDlg]);
  await flushMicrotasks();

  assert.equal(pipAdmit.clickCount, 1);
  assert.equal(env.messages.filter((m) => m.type === shared.MESSAGE_TYPES.REPORT_ACTION).length, 1);

  env.observers[1].trigger([], { type: 'childList', removedNodes: [pipAdmit] });
  await flushMicrotasks();
  assert.equal(env.messages.filter((m) => m.type === shared.MESSAGE_TYPES.CONFIRM_ACTION).length, 1);

  pipWin.closed = true;
  pipWin.dispatch('pagehide');
  assert.equal(env.observers[1].disconnected, true);
});
