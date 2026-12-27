'use strict';

function collectAllText(node) {
  let out = '';
  for (const ch of node.childNodes) {
    if (ch.nodeType === 3) out += ch.nodeValue;
    else out += collectAllText(ch);
  }
  return out;
}

function makeElement({
  tag = 'DIV',
  text = '',
  attrs = {},
  children = [],
  visible = true,
  style = {},
  onClick = null,
  ownerDocument = null
} = {}) {
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    _attrs: { ...attrs },
    _style: {
      display: 'inline-flex',
      visibility: 'visible',
      opacity: '1',
      pointerEvents: 'auto',
      ...style
    },
    childNodes: [],
    parentElement: null,
    ownerDocument,
    disabled: Boolean(attrs.disabled),
    isConnected: true,
    clickCount: 0,
    style: {},
    shadowRoot: null,
    get innerText() {
      return this.childNodes.length ? collectAllText(this) : text;
    },
    get textContent() {
      return this.childNodes.length ? collectAllText(this) : text;
    },
    set textContent(val) {
      this.childNodes = [];
      if (val !== '' && val !== null && val !== undefined) {
        this.childNodes.push({ nodeType: 3, nodeValue: String(val), parentElement: this });
      }
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this._attrs, name)
        ? String(this._attrs[name])
        : null;
    },
    setAttribute(name, val) {
      this._attrs[name] = String(val);
      if (name === 'disabled') this.disabled = true;
    },
    removeAttribute(name) {
      delete this._attrs[name];
      if (name === 'disabled') this.disabled = false;
    },
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this._attrs, name);
    },
    getClientRects() {
      return visible && this.isConnected ? [{ width: 80, height: 32 }] : [];
    },
    setVisible(flag) {
      visible = Boolean(flag);
    },
    appendChild(child) {
      if (typeof child === 'string') {
        const tn = { nodeType: 3, nodeValue: child, parentElement: this };
        this.childNodes.push(tn);
        return tn;
      }
      child.parentElement = this;
      child.isConnected = this.isConnected;
      if (this.ownerDocument) propagateOwner(child, this.ownerDocument);
      this.childNodes.push(child);
      return child;
    },
    remove() {
      this.isConnected = false;
      markDisconnected(this);
      if (this.parentElement) {
        const idx = this.parentElement.childNodes.indexOf(this);
        if (idx >= 0) this.parentElement.childNodes.splice(idx, 1);
        this.parentElement = null;
      }
    },
    attachShadow() {
      const sr = makeElement({ tag: 'SHADOW-ROOT', ownerDocument: this.ownerDocument });
      this.shadowRoot = sr;
      return sr;
    },
    contains(target) {
      if (target === this) return true;
      for (const ch of this.childNodes) {
        if (ch.nodeType === 1 && ch.contains(target)) return true;
      }
      return false;
    },
    querySelectorAll(selector) {
      return queryBySelector(this, selector);
    },
    click() {
      this.clickCount += 1;
      if (typeof onClick === 'function') onClick(this);
    }
  };

  if (children.length === 0 && text) {
    node.childNodes.push({ nodeType: 3, nodeValue: text, parentElement: node });
  } else {
    for (const child of children) {
      node.appendChild(child);
    }
  }
  return node;
}

function markDisconnected(node) {
  node.isConnected = false;
  for (const ch of node.childNodes) {
    if (ch.nodeType === 1) markDisconnected(ch);
  }
}

function propagateOwner(node, doc) {
  node.ownerDocument = doc;
  for (const ch of node.childNodes) {
    if (ch.nodeType === 1) propagateOwner(ch, doc);
  }
}

function matchesSimpleToken(el, token) {
  const t = token.trim();
  if (!t) return false;
  if (t === 'button') return el.tagName === 'BUTTON';
  const attrEq = t.match(/^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/);
  if (attrEq) {
    return (el.getAttribute(attrEq[1]) || '').toLowerCase() === attrEq[2].toLowerCase();
  }
  const attrHas = t.match(/^\[([a-zA-Z0-9_-]+)\]$/);
  if (attrHas) {
    return el.hasAttribute(attrHas[1]);
  }
  return el.tagName === t.toUpperCase();
}

function queryBySelector(root, selector) {
  const tokens = selector.split(',').map((s) => s.trim()).filter(Boolean);
  const out = [];
  function walk(node) {
    for (const ch of node.childNodes) {
      if (ch.nodeType !== 1) continue;
      if (tokens.some((tok) => matchesSimpleToken(ch, tok))) {
        out.push(ch);
      }
      walk(ch);
    }
  }
  walk(root);
  return out;
}

function findById(root, id) {
  for (const ch of root.childNodes) {
    if (ch.nodeType !== 1) continue;
    if (ch.getAttribute('id') === id) return ch;
    const found = findById(ch, id);
    if (found) return found;
  }
  return null;
}

function makeDocument(rootChildren = []) {
  const body = makeElement({ tag: 'BODY' });
  const doc = {
    body,
    documentElement: makeElement({ tag: 'HTML' }),
    defaultView: {
      getComputedStyle(el) {
        return el._style || { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' };
      }
    },
    createElement(tag) {
      return makeElement({ tag, ownerDocument: doc });
    },
    querySelectorAll(selector) {
      return queryBySelector(body, selector);
    },
    getElementById(id) {
      return findById(body, id);
    }
  };
  body.ownerDocument = doc;
  for (const ch of rootChildren) body.appendChild(ch);
  return doc;
}

function createStorageArea(initial = {}, areaName, changeListeners, errorRef) {
  const data = structuredClone(initial);

  function snapshot(keys) {
    if (keys === null || keys === undefined) return structuredClone(data);
    if (typeof keys === 'string') {
      const out = {};
      if (Object.prototype.hasOwnProperty.call(data, keys)) out[keys] = structuredClone(data[keys]);
      return out;
    }
    if (Array.isArray(keys)) {
      const out = {};
      for (const k of keys) {
        if (Object.prototype.hasOwnProperty.call(data, k)) out[k] = structuredClone(data[k]);
      }
      return out;
    }
    const out = {};
    for (const [k, def] of Object.entries(keys)) {
      out[k] = Object.prototype.hasOwnProperty.call(data, k) ? structuredClone(data[k]) : structuredClone(def);
    }
    return out;
  }

  function emit(changes) {
    if (Object.keys(changes).length === 0) return;
    for (const fn of [...changeListeners]) {
      fn(changes, areaName);
    }
  }

  return {
    _data: data,
    get(keys, cb) {
      if (errorRef.lastErrorMessage) {
        errorRef.runtime.lastError = { message: errorRef.lastErrorMessage };
        cb({});
        errorRef.runtime.lastError = null;
        return;
      }
      const res = snapshot(keys);
      queueMicrotask(() => cb(res));
    },
    set(obj, cb) {
      if (errorRef.lastErrorMessage) {
        errorRef.runtime.lastError = { message: errorRef.lastErrorMessage };
        if (cb) cb();
        errorRef.runtime.lastError = null;
        return;
      }
      const changes = {};
      for (const [k, v] of Object.entries(obj)) {
        changes[k] = { oldValue: structuredClone(data[k]), newValue: structuredClone(v) };
        data[k] = structuredClone(v);
      }
      queueMicrotask(() => {
        if (cb) cb();
        emit(changes);
      });
    },
    remove(keys, cb) {
      const list = Array.isArray(keys) ? keys : [keys];
      const changes = {};
      for (const k of list) {
        if (Object.prototype.hasOwnProperty.call(data, k)) {
          changes[k] = { oldValue: structuredClone(data[k]) };
          delete data[k];
        }
      }
      queueMicrotask(() => {
        if (cb) cb();
        emit(changes);
      });
    }
  };
}

function createChromeMock({ initialLocal = {}, initialSession = {}, extensionId = 'ext-test-id' } = {}) {
  const changeListeners = [];
  const messageListeners = [];
  const installedListeners = [];
  const startupListeners = [];
  const tabRemovedListeners = [];

  const badge = { text: '', color: '', textColor: '' };
  const runtime = {
    id: extensionId,
    lastError: null,
    getManifest: () => ({ version: '1.1.0' }),
    getURL: (p) => `chrome-extension://${extensionId}/${p}`,
    onInstalled: { addListener: (fn) => installedListeners.push(fn) },
    onStartup: { addListener: (fn) => startupListeners.push(fn) },
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
    sendMessage(msg, cb, customSender) {
      const sender = customSender || { id: extensionId };
      let responded = false;
      const sendResponse = (res) => {
        if (responded) return;
        responded = true;
        if (cb) cb(res);
      };
      for (const fn of messageListeners) {
        const asyncResp = fn(msg, sender, sendResponse);
        if (!asyncResp && !responded && cb) {
          cb(undefined);
        }
      }
    }
  };

  const errorRef = { lastErrorMessage: null, runtime };
  const local = createStorageArea(initialLocal, 'local', changeListeners, errorRef);
  const session = createStorageArea(initialSession, 'session', changeListeners, errorRef);

  return {
    chrome: {
      runtime,
      storage: {
        local,
        session,
        onChanged: { addListener: (fn) => changeListeners.push(fn) }
      },
      action: {
        setBadgeText: ({ text }) => { badge.text = text; },
        setBadgeBackgroundColor: ({ color }) => { badge.color = color; },
        setBadgeTextColor: ({ color }) => { badge.textColor = color; }
      },
      tabs: {
        onRemoved: { addListener: (fn) => tabRemovedListeners.push(fn) }
      }
    },
    _badge: badge,
    _errorRef: errorRef,
    _local: local,
    _session: session,
    _triggerInstalled: () => installedListeners.forEach((fn) => fn({ reason: 'install' })),
    _triggerStartup: () => startupListeners.forEach((fn) => fn()),
    _triggerTabRemoved: (tabId) => tabRemovedListeners.forEach((fn) => fn(tabId)),
    _sendFromSender(msg, sender) {
      return new Promise((resolve) => {
        runtime.sendMessage(msg, (res) => resolve(res), sender);
      });
    },
    _send(msg, tabId) {
      const sender = tabId === undefined ? { id: extensionId } : { id: extensionId, tab: { id: tabId } };
      return new Promise((resolve) => {
        runtime.sendMessage(msg, (res) => resolve(res), sender);
      });
    }
  };
}

function flushMicrotasks(ticks = 6) {
  let p = Promise.resolve();
  for (let i = 0; i < ticks; i += 1) {
    p = p.then(() => new Promise((r) => setImmediate(r)));
  }
  return p;
}

module.exports = {
  makeElement,
  makeDocument,
  createChromeMock,
  flushMicrotasks
};
