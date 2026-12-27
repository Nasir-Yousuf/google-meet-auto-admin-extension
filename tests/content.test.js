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

function createContentEnv({ pathname = '/abc-defg-hij', initialLocal = {}, doc = makeDocument() } = {}) {
  const mock = createChromeMock({ initialLocal });
  const observers = [];
  const messages = [];

  const origSend = mock.chrome.runtime.sendMessage.bind(mock.chrome.runtime);
  mock.chrome.runtime.sendMessage = (msg, cb) => {
    messages.push(msg);
    origSend(msg, cb);
  };

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      observers.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
    trigger(addedNodes) {
      if (!this.disconnected) this.cb([{ target: doc.body, addedNodes }]);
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
    addEventListener() {},
    matchMedia: () => ({ matches: false })
  };

  const sandbox = {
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
    MeetAutoAdmitMatcher: matcher
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(CONTENT_CODE, sandbox, { filename: 'content.js' });

  return { mock, doc, observers, messages, location, advanceTimers, timers };
}

test('serializes multiple Admit buttons (one action at a time) and confirms detached prompt', async () => {
  const doc = makeDocument();
  const a1 = makeElement({
    tag: 'BUTTON',
    text: 'Admit',
    onClick: () => a1.remove()
  });
  const a2 = makeElement({
    tag: 'BUTTON',
    text: 'Admit',
    onClick: () => a2.remove()
  });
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

  // Scan throttle (150ms) + first action delay (400ms) -> only ONE button clicked!
  env.advanceTimers(600);
  assert.equal(a1.clickCount, 1);
  assert.equal(a2.clickCount, 0);

  // Confirm check fires at +1200ms, sees a1 removed -> confirms, then queues a2
  env.advanceTimers(1300);
  const confirms = env.messages.filter((m) => m.type === shared.MESSAGE_TYPES.CONFIRM_ACTION);
  assert.equal(confirms.length, 1);

  // Second action executes after throttle + delay
  env.advanceTimers(700);
  assert.equal(a2.clickCount, 1);
});

test('reports ACTION_STILL_VISIBLE when prompt does not clear after click', async () => {
  const doc = makeDocument();
  const sticky = makeElement({ tag: 'BUTTON', text: 'Admit' }); // stays mounted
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

  // Queue click (runs after 150 + 1000ms)
  env.advanceTimers(300);
  assert.equal(admit.clickCount, 0);

  // Disable before delay finishes
  env.mock.chrome.storage.local.set({ enabled: false });
  await flushMicrotasks();

  env.advanceTimers(3000);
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

test('shuts down gracefully on "Extension context invalidated" error', async () => {
  const doc = makeDocument();
  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 0, showToast: false },
    doc
  });
  await flushMicrotasks();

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
});

test('auto-opens collapsed People panel and clicks Admit immediately in background tab (document.hidden)', async () => {
  const doc = makeDocument();
  doc.hidden = true;
  doc.addEventListener = () => {};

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
        style: { opacity: '0' }, // frozen fade-in in hidden tab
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

  // Trigger observer while tab is hidden -> uses queueMicrotask & 0ms delay (no setTimeout wait!)
  env.observers[0].trigger([peopleBtn]);
  await flushMicrotasks();

  assert.equal(peopleClicked, 1);
  assert.ok(admitBtn);
  assert.equal(admitBtn.clickCount, 1);
});

test('keepPeoplePanelOpen opens a collapsed People button even with no waiting badge', async () => {
  const doc = makeDocument();
  doc.addEventListener = () => {};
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

  // Subsequent polls must NOT click it again now that aria-expanded="true"
  env.advanceTimers(15000);
  assert.equal(peopleBtn.clickCount, 1);
});

test('does not deadlock when confirmTimer is throttled and dispatches Wiz pointer/mouse sequence', async () => {
  const doc = makeDocument();
  doc.hidden = true;
  doc.addEventListener = () => {};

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

  // Inject fake PointerEvent/MouseEvent constructors into content.js sandbox via test helper
  const env = createContentEnv({
    initialLocal: { enabled: true, delayMs: 400, showToast: false },
    doc
  });
  await flushMicrotasks();

  // Trigger observer -> clicks a1 immediately without waiting for confirmTimer!
  env.observers[0].trigger([dialog]);
  await flushMicrotasks();
  assert.equal(a1.clickCount, 1);

  // Now Student 2 arrives BEFORE confirmTimer (1200ms) has fired (simulating minimized throttling!)
  dialog.appendChild(a2);
  env.observers[0].trigger([a2]);
  await flushMicrotasks();

  // Both a2 clicked AND a1 confirmed via non-blocking checkPendingConfirmations!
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
