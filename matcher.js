(function (global) {
  'use strict';

  const shared =
    global.MeetAutoAdmitShared ||
    (typeof require === 'function' ? require('./shared.js') : null);

  if (!shared) {
    throw new Error('MeetAutoAdmitShared must be loaded before matcher.js');
  }

  const BUILTIN_LABELS = Object.freeze({
    admit: Object.freeze(['admit']),
    admitAll: Object.freeze(['admit all']),
    viewAll: Object.freeze(['view all', 'show all'])
  });

  const BLOCKED_WORDS_RE =
    /\b(deny|denied|decline|declined|reject|rejected|block|blocked|remove|removed|dismiss|dismissed|cancel|cancelled|canceled|admitted|mute|muted|kick|report|settings|history|log|help)\b/i;

  const JOIN_CONTEXT_RE =
    /\b(wants?\s+to\s+join|want\s+to\s+join|asking\s+to\s+join|asked\s+to\s+join|request(?:s|ed|ing)?\s+to\s+join|waiting\s+to\s+join|waiting\s+to\s+be\s+admitted|waiting\s+in\s+(?:the\s+)?lobby|people\s+want\s+to\s+join|someone\s+wants?\s+to\s+join|knocking|admit\s+all|deny\s+all|deny\s+entry|let\s+in)\b/i;

  const UNRECOGNIZED_PROMPT_RE =
    /\b(wants?\s+to\s+join|want\s+to\s+join|asking\s+to\s+join|asked\s+to\s+join|request(?:s|ed|ing)?\s+to\s+join|waiting\s+to\s+join|waiting\s+to\s+be\s+admitted|waiting\s+in\s+(?:the\s+)?lobby|someone\s+wants?\s+to\s+join|knocking)\b/i;

  const PEOPLE_BUTTON_RE = /\b(people|show everyone|participants?)\b/i;
  const PEOPLE_WAITING_RE =
    /\b(waiting|asking|knock(?:ing)?|requests?|admit|wants?\s+to\s+join|join\s+requests?|in\s+(?:the\s+)?lobby|lobby|people\s+waiting)\b/i;
  const PEOPLE_BLOCKED_RE = /\b(settings|host|remove|mute|pin|chat|activities|tools|layout|effects|captions|present|share|leave|record|more options)\b/i;

  const DENY_SIBLING_RE = /\b(deny|decline|reject|dismiss|ignore)\b/i;
  const PANEL_ROLE_RE = /^(dialog|alertdialog|alert|complementary|aside|region)$/i;
  const PANEL_LABEL_RE = /\b(people|show everyone|waiting|join|participants?|admit|requests?|lobby)\b/i;
  const ICON_CLASS_RE =
    /(google-material-icons|google-symbols|material-icons|material-symbols|mat-icon)/i;

  const MAX_ANCESTOR_VISIBILITY_DEPTH = 40;

  function normalizeText(value) {
    return shared.normalizeText(value);
  }

  function buildLabelSets(customLabels) {
    const custom = shared.sanitizeCustomLabelsWithFeedback(customLabels).customLabels;
    return {
      admit: new Set([...BUILTIN_LABELS.admit, ...custom.admit]),
      admitAll: new Set([...BUILTIN_LABELS.admitAll, ...custom.admitAll]),
      viewAll: new Set([...BUILTIN_LABELS.viewAll, ...custom.viewAll])
    };
  }

  function isZeroOpacity(opacityValue) {
    if (opacityValue === undefined || opacityValue === null || opacityValue === '') return false;
    const parsed = parseFloat(String(opacityValue));
    return Number.isFinite(parsed) && parsed === 0;
  }

  function isDisabledButton(el) {
    if (!el) return true;
    if (el.disabled === true) return true;
    if (typeof el.hasAttribute === 'function') {
      if (el.hasAttribute('disabled') || el.hasAttribute('hidden')) return true;
    }
    if (typeof el.getAttribute === 'function') {
      const ariaDisabled = el.getAttribute('aria-disabled');
      if (ariaDisabled && ariaDisabled.toLowerCase() === 'true') return true;
      const ariaHidden = el.getAttribute('aria-hidden');
      if (ariaHidden && ariaHidden.toLowerCase() === 'true') return true;
    }
    return false;
  }

  function isHiddenByStyleOrAttr(el, view, allowZeroOpacity, isAncestor) {
    if (!el) return true;
    if (typeof el.hasAttribute === 'function' && el.hasAttribute('hidden')) return true;
    if (typeof el.getAttribute === 'function') {
      const ariaHidden = el.getAttribute('aria-hidden');
      if (ariaHidden && ariaHidden.toLowerCase() === 'true') return true;
    }
    if (typeof view.getComputedStyle === 'function') {
      const style = view.getComputedStyle(el);
      if (style) {
        if (style.display === 'none') return true;
        if (!isAncestor) {
          if (
            style.visibility === 'hidden' ||
            (!allowZeroOpacity && isZeroOpacity(style.opacity)) ||
            style.pointerEvents === 'none'
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  function isVisibleElement(el, win, options) {
    if (!el) return false;
    if (el.isConnected === false) return false;
    const opts = options || {};
    const allowZeroOpacity = Boolean(opts.allowZeroOpacity);
    const view = win || global;

    if (isHiddenByStyleOrAttr(el, view, allowZeroOpacity, false)) {
      return false;
    }

    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0 && !allowZeroOpacity) {
      return false;
    }

    // Always reject buttons inside hidden, aria-hidden, or display:none ancestors
    // (even when getClientRects() is non-empty, as with aria-hidden="true", or empty
    // in minimized windows). Ancestor pointer-events:none is allowed because overlays
    // often set pointer-events:auto on the inner dialog/button.
    let cur = el.parentElement;
    let depth = 0;
    while (cur && depth < MAX_ANCESTOR_VISIBILITY_DEPTH) {
      const tag = (cur.tagName || '').toUpperCase();
      if (isHiddenByStyleOrAttr(cur, view, true, true)) return false;
      if (tag === 'BODY' || tag === 'HTML') break;
      cur = cur.parentElement;
      depth += 1;
    }

    return true;
  }

  function isInsideIgnoredContainer(el) {
    let cur = el;
    let depth = 0;
    while (cur && depth < 14) {
      if (typeof cur.getAttribute === 'function') {
        const tag = (cur.tagName || '').toUpperCase();
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
        const ce = cur.getAttribute('contenteditable');
        if (ce !== null && ce.toLowerCase() !== 'false') return true;
        const role = (cur.getAttribute('role') || '').toLowerCase();
        if (role === 'log') return true;
        if (
          typeof cur.hasAttribute === 'function' &&
          (cur.hasAttribute('data-message-text') || cur.hasAttribute('data-sender-id'))
        ) {
          return true;
        }
        if (cur.getAttribute('data-meet-auto-admit-ui') === 'true') return true;
      }
      cur = cur.parentElement;
      depth += 1;
    }
    return false;
  }

  function isIconNode(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = (node.tagName || '').toUpperCase();
    if (tag === 'SVG' || tag === 'PATH' || tag === 'MAT-ICON') return true;
    if (typeof node.getAttribute === 'function') {
      const ariaHidden = node.getAttribute('aria-hidden');
      if (ariaHidden && ariaHidden.toLowerCase() === 'true') return true;
      const cls = node.getAttribute('class') || '';
      if (ICON_CLASS_RE.test(cls)) return true;
      if (typeof node.hasAttribute === 'function' && node.hasAttribute('data-icon')) return true;
    }
    return false;
  }

  function collectVisibleText(node) {
    if (!node) return '';
    if (node.nodeType === 3) {
      return node.nodeValue || '';
    }
    if (node.nodeType !== 1) {
      return '';
    }
    if (isIconNode(node)) {
      return '';
    }
    const children = node.childNodes;
    if (!children || children.length === 0) {
      return typeof node.textContent === 'string' ? node.textContent : '';
    }
    let out = '';
    for (let i = 0; i < children.length; i += 1) {
      out += ' ' + collectVisibleText(children[i]);
    }
    return out;
  }

  function getLabelledByText(el, doc) {
    if (!el || typeof el.getAttribute !== 'function') return '';
    const ref = el.getAttribute('aria-labelledby');
    if (!ref) return '';
    const rootDoc = doc || el.ownerDocument || global.document;
    if (!rootDoc || typeof rootDoc.getElementById !== 'function') return '';

    const parts = ref.trim().split(/\s+/);
    const out = [];
    for (let i = 0; i < parts.length; i += 1) {
      const target = rootDoc.getElementById(parts[i]);
      if (target) {
        const text = collectVisibleText(target);
        if (text) out.push(text);
      }
    }
    return normalizeText(out.join(' '));
  }

  function getButtonSignals(el, doc) {
    const cleanText = normalizeText(collectVisibleText(el));
    const ariaLabel = normalizeText(
      typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') || '' : ''
    );
    const labelledBy = getLabelledByText(el, doc);
    const title = normalizeText(
      typeof el.getAttribute === 'function' ? el.getAttribute('title') || '' : ''
    );
    const tooltip = normalizeText(
      typeof el.getAttribute === 'function' ? el.getAttribute('data-tooltip') || '' : ''
    );

    const accessibleLabels = [];
    for (const candidate of [ariaLabel, labelledBy, title, tooltip]) {
      if (candidate && !accessibleLabels.includes(candidate)) {
        accessibleLabels.push(candidate);
      }
    }

    return {
      cleanText,
      accessibleLabels,
      allNonEmpty: [cleanText, ...accessibleLabels].filter(Boolean)
    };
  }

  function matchesExact(signals, labelSet) {
    if (signals.cleanText && labelSet.has(signals.cleanText)) return true;
    for (let i = 0; i < signals.accessibleLabels.length; i += 1) {
      if (labelSet.has(signals.accessibleLabels[i])) return true;
    }
    return false;
  }

  function matchesPrefixLabel(signals, labelSet, forbidSet) {
    for (let i = 0; i < signals.accessibleLabels.length; i += 1) {
      const lbl = signals.accessibleLabels[i];
      if (forbidSet && forbidSet.has(lbl)) continue;
      for (const prefix of labelSet) {
        if (lbl.startsWith(prefix + ' ')) {
          if (signals.cleanText.length === 0 || labelSet.has(signals.cleanText)) {
            return true;
          }
        }
      }
    }
    return false;
  }

  function hasDenySibling(el) {
    let cur = el.parentElement;
    let depth = 0;
    while (cur && depth < 4) {
      const tag = (cur.tagName || '').toUpperCase();
      if (tag === 'BODY' || tag === 'HTML') break;
      if (typeof cur.querySelectorAll === 'function') {
        const buttons = cur.querySelectorAll('button, [role="button"]');
        if (buttons.length > 16) break;
        for (let i = 0; i < buttons.length; i += 1) {
          const sibling = buttons[i];
          if (sibling === el) continue;
          const text = normalizeText(collectVisibleText(sibling));
          const aria = normalizeText(
            typeof sibling.getAttribute === 'function' ? sibling.getAttribute('aria-label') || '' : ''
          );
          const title = normalizeText(
            typeof sibling.getAttribute === 'function' ? sibling.getAttribute('title') || '' : ''
          );
          const tooltip = normalizeText(
            typeof sibling.getAttribute === 'function' ? sibling.getAttribute('data-tooltip') || '' : ''
          );
          if (
            DENY_SIBLING_RE.test(text) ||
            DENY_SIBLING_RE.test(aria) ||
            DENY_SIBLING_RE.test(title) ||
            DENY_SIBLING_RE.test(tooltip)
          ) {
            return true;
          }
        }
      }
      cur = cur.parentElement;
      depth += 1;
    }
    return false;
  }

  function hasJoinRequestContext(el, labels, maxTextLen) {
    const customPhrases = [];
    if (labels) {
      for (const lbl of labels.admitAll) {
        if (!BUILTIN_LABELS.admitAll.includes(lbl)) customPhrases.push(lbl);
      }
      for (const lbl of labels.viewAll) {
        if (!BUILTIN_LABELS.viewAll.includes(lbl)) customPhrases.push(lbl);
      }
    }

    const limit = typeof maxTextLen === 'number' ? maxTextLen : 700;
    let cur = el.parentElement;
    let depth = 0;
    while (cur && depth < 6) {
      const tag = (cur.tagName || '').toUpperCase();
      if (tag === 'BODY' || tag === 'HTML') break;
      const txt = normalizeText(collectVisibleText(cur));
      if (txt.length <= limit) {
        if (JOIN_CONTEXT_RE.test(txt)) return true;
        for (let i = 0; i < customPhrases.length; i += 1) {
          if (txt.includes(customPhrases[i])) return true;
        }
      }
      cur = cur.parentElement;
      depth += 1;
    }
    return false;
  }

  function hasLabeledAdmissionPanel(el) {
    let cur = el.parentElement;
    let depth = 0;
    while (cur && depth < 12) {
      const tag = (cur.tagName || '').toUpperCase();
      if (tag === 'BODY' || tag === 'HTML') break;
      if (typeof cur.getAttribute === 'function') {
        const role = (cur.getAttribute('role') || '').toLowerCase();
        const effectiveRole = role || (tag === 'ASIDE' ? 'complementary' : '');
        if (PANEL_ROLE_RE.test(effectiveRole)) {
          const panelLabel = normalizeText(cur.getAttribute('aria-label') || '');
          if (
            effectiveRole === 'dialog' ||
            effectiveRole === 'alertdialog' ||
            effectiveRole === 'alert' ||
            PANEL_LABEL_RE.test(panelLabel)
          ) {
            return true;
          }
        }
      }
      cur = cur.parentElement;
      depth += 1;
    }
    return false;
  }

  function findAdmissionContainer(el) {
    let best = el.parentElement || el;
    let cur = el.parentElement;
    let depth = 0;
    while (cur && depth < 6) {
      const tag = (cur.tagName || '').toUpperCase();
      if (tag === 'BODY' || tag === 'HTML') break;
      const role = typeof cur.getAttribute === 'function'
        ? (cur.getAttribute('role') || '').toLowerCase()
        : '';
      const txt = normalizeText(collectVisibleText(cur));
      if (role === 'dialog' || role === 'alertdialog' || role === 'alert') {
        return cur;
      }
      if (txt.length <= 700) {
        best = cur;
      } else {
        break;
      }
      cur = cur.parentElement;
      depth += 1;
    }
    return best;
  }

  function hasAdmissionInterfaceContext(el, labels, kind, signals) {
    if (hasJoinRequestContext(el, labels, 700)) return true;
    if (hasDenySibling(el)) return true;
    if (hasLabeledAdmissionPanel(el)) return true;

    // Allow explicit accessible prefix labels (e.g. aria-label="Admit <name>" or "Admit all waiting")
    if (kind === 'admitAll' && matchesPrefixLabel(signals, labels.admitAll, null)) {
      return true;
    }
    if (kind === 'admit' && matchesPrefixLabel(signals, labels.admit, labels.admitAll)) {
      return true;
    }

    return false;
  }

  function classifyButton(el, labels, options) {
    if (!el || isDisabledButton(el) || isInsideIgnoredContainer(el)) {
      return null;
    }
    const opts = options || {};
    const doc = opts.document || el.ownerDocument || global.document;
    const signals = getButtonSignals(el, doc);
    if (signals.allNonEmpty.length === 0) return null;

    for (let i = 0; i < signals.allNonEmpty.length; i += 1) {
      if (BLOCKED_WORDS_RE.test(signals.allNonEmpty[i])) {
        return null;
      }
    }

    if (
      matchesExact(signals, labels.admitAll) ||
      matchesPrefixLabel(signals, labels.admitAll, null)
    ) {
      if (hasAdmissionInterfaceContext(el, labels, 'admitAll', signals)) {
        return { kind: 'admitAll' };
      }
      return null;
    }

    if (
      matchesExact(signals, labels.admit) ||
      matchesPrefixLabel(signals, labels.admit, labels.admitAll)
    ) {
      if (hasAdmissionInterfaceContext(el, labels, 'admit', signals)) {
        return { kind: 'admit' };
      }
      return null;
    }

    if (opts.autoOpenViewAll !== false && matchesExact(signals, labels.viewAll)) {
      const expanded =
        typeof el.getAttribute === 'function' ? el.getAttribute('aria-expanded') : null;
      if (expanded && expanded.toLowerCase() === 'true') {
        return null;
      }
      if (hasJoinRequestContext(el, labels, 500)) {
        return { kind: 'viewAll' };
      }
    }

    return null;
  }

  function findNearbyContextText(el, maxLength, maxDepth) {
    let best = '';
    let cur = el.parentElement;
    let depth = 0;
    while (cur && depth < maxDepth) {
      const tag = (cur.tagName || '').toUpperCase();
      if (tag === 'BODY' || tag === 'HTML') break;
      const txt = collectVisibleText(cur).replace(/\s+/g, ' ').trim();
      if (txt.length > maxLength) break;
      best = txt;
      cur = cur.parentElement;
      depth += 1;
    }
    return best;
  }

  function estimateAdmitAllCount(admitAllButton, individualMatches) {
    let container = admitAllButton.parentElement;
    let depth = 0;
    while (container && depth < 5) {
      const tag = (container.tagName || '').toUpperCase();
      if (tag === 'BODY' || tag === 'HTML') break;
      const insideCount = individualMatches.filter(
        (m) => typeof container.contains === 'function' && container.contains(m.button)
      ).length;
      if (insideCount > 0) {
        return insideCount;
      }
      container = container.parentElement;
      depth += 1;
    }

    const context = findNearbyContextText(admitAllButton, 600, 5);
    const othersMatch = context.match(
      /\band\s+(\d+)\s+others?\s+(?:want|asking|waiting)\s+to\s+join/i
    );
    if (othersMatch) {
      const others = parseInt(othersMatch[1], 10);
      if (others > 0 && others < 1000) return others + 1;
    }

    const patterns = [
      /(\d+)\s+(?:people|participants?|guests?|users?|requests?)\s+(?:want|asking|waiting|requested?)\s+to\s+join/i,
      /waiting\s+to\s+(?:join|be\s+admitted)\s*\((\d+)\)/i,
      /(\d+)\s+waiting\s+to\s+(?:join|be\s+admitted)/i,
      /admit\s+all\s*\((\d+)\)/i
    ];
    for (let i = 0; i < patterns.length; i += 1) {
      const match = context.match(patterns[i]);
      if (match) {
        const parsed = parseInt(match[1], 10);
        if (parsed > 0 && parsed <= 1000) return parsed;
      }
    }

    return 1;
  }

  function findAdmitActions(rootDoc, options) {
    const doc = rootDoc || global.document;
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];

    const opts = options || {};
    const labels = buildLabelSets(opts.customLabels);
    const view = opts.window || doc.defaultView || global;
    const buttons = doc.querySelectorAll('button, [role="button"]');

    const admitAllMatches = [];
    const admitMatches = [];
    const viewAllMatches = [];

    for (let i = 0; i < buttons.length; i += 1) {
      const button = buttons[i];
      if (!isVisibleElement(button, view, { allowZeroOpacity: Boolean(opts.allowZeroOpacity) })) continue;
      const result = classifyButton(button, labels, {
        document: doc,
        autoOpenViewAll: opts.autoOpenViewAll
      });
      if (!result) continue;

      if (result.kind === 'admitAll') {
        admitAllMatches.push({ button });
      } else if (result.kind === 'admit') {
        admitMatches.push({ button });
      } else if (result.kind === 'viewAll') {
        viewAllMatches.push({ button });
      }
    }

    const mappedAdmitAll = admitAllMatches.map((match) => ({
      kind: 'admitAll',
      button: match.button,
      count: estimateAdmitAllCount(match.button, admitMatches),
      container: findAdmissionContainer(match.button)
    }));

    const mappedAdmit = admitMatches.map((match) => ({
      kind: 'admit',
      button: match.button,
      count: 1,
      container: findAdmissionContainer(match.button)
    }));

    const mappedViewAll = viewAllMatches.length > 0
      ? [
          {
            kind: 'viewAll',
            button: viewAllMatches[0].button,
            count: 0,
            container: findAdmissionContainer(viewAllMatches[0].button)
          }
        ]
      : [];

    if (opts.includeFallback) {
      return [...mappedAdmitAll, ...mappedAdmit, ...mappedViewAll];
    }

    if (mappedAdmitAll.length > 0) return mappedAdmitAll;
    if (mappedAdmit.length > 0) return mappedAdmit;
    return mappedViewAll;
  }

  function hasWaitingAnnouncement(rootDoc, options) {
    const doc = rootDoc || global.document;
    if (!doc || typeof doc.querySelectorAll !== 'function') return false;
    const opts = options || {};
    const view = opts.window || doc.defaultView || global;
    const visOpts = { allowZeroOpacity: true };

    const containers = doc.querySelectorAll(
      '[role="dialog"], [role="alertdialog"], [role="alert"], [role="status"], [aria-live], [role="complementary"], aside, [role="region"]'
    );

    for (let i = 0; i < containers.length; i += 1) {
      const node = containers[i];
      if (isInsideIgnoredContainer(node)) continue;
      // aria-live regions in Google Meet are often visually offscreen or 1x1 sr-only nodes.
      const isLive = typeof node.hasAttribute === 'function' && node.hasAttribute('aria-live');
      if (!isLive && !isVisibleElement(node, view, visOpts)) continue;
      const txt = normalizeText(collectVisibleText(node));
      if (txt.length > 0 && txt.length <= 500 && UNRECOGNIZED_PROMPT_RE.test(txt)) {
        return true;
      }
    }
    return false;
  }

  function hasChildWaitingBadge(el) {
    if (!el || typeof el.querySelectorAll !== 'function') return false;
    const candidates = el.querySelectorAll('[data-badge], [aria-label]');
    for (let i = 0; i < candidates.length; i += 1) {
      const node = candidates[i];
      if (typeof node.getAttribute === 'function') {
        const badgeVal = normalizeText(node.getAttribute('data-badge') || '');
        if (badgeVal && badgeVal !== '0') return true;
        const aria = normalizeText(node.getAttribute('aria-label') || '');
        if (PEOPLE_WAITING_RE.test(aria)) return true;
      }
    }
    return false;
  }

  function isInsideDialogOrMenu(el) {
    let cur = el.parentElement;
    let depth = 0;
    while (cur && depth < 8) {
      if (typeof cur.getAttribute === 'function') {
        const role = (cur.getAttribute('role') || '').toLowerCase();
        if (role === 'dialog' || role === 'alertdialog' || role === 'menu' || role === 'listbox') {
          return true;
        }
      }
      cur = cur.parentElement;
      depth += 1;
    }
    return false;
  }

  function findPeoplePanelButton(rootDoc, options) {
    const doc = rootDoc || global.document;
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    const opts = options || {};
    const view = opts.window || doc.defaultView || global;
    const buttons = doc.querySelectorAll('button, [role="button"]');

    for (let i = 0; i < buttons.length; i += 1) {
      const button = buttons[i];
      if (isDisabledButton(button) || isInsideIgnoredContainer(button) || isInsideDialogOrMenu(button)) {
        continue;
      }
      if (!isVisibleElement(button, view, { allowZeroOpacity: Boolean(opts.allowZeroOpacity) })) {
        continue;
      }
      const signals = getButtonSignals(button, doc);
      if (signals.allNonEmpty.length === 0) continue;

      const combined = signals.allNonEmpty.join(' ');
      if (!PEOPLE_BUTTON_RE.test(combined)) continue;
      if (PEOPLE_BLOCKED_RE.test(combined)) continue;

      const expanded =
        typeof button.getAttribute === 'function' ? button.getAttribute('aria-expanded') : null;
      if (expanded && expanded.toLowerCase() === 'true') {
        return { button, isExpanded: true, hasWaitingBadge: false };
      }

      const rawFullText = normalizeText(button.innerText || button.textContent || '');
      const hasWaitingBadge =
        PEOPLE_WAITING_RE.test(combined) ||
        PEOPLE_WAITING_RE.test(rawFullText) ||
        hasChildWaitingBadge(button);

      return { button, isExpanded: false, hasWaitingBadge };
    }

    return null;
  }

  function detectUnrecognizedJoinPrompt(rootDoc, options) {
    return hasWaitingAnnouncement(rootDoc, options);
  }

  const api = {
    BUILTIN_LABELS,
    normalizeText,
    buildLabelSets,
    isDisabledButton,
    isVisibleElement,
    classifyButton,
    findAdmitActions,
    hasWaitingAnnouncement,
    findPeoplePanelButton,
    detectUnrecognizedJoinPrompt,
    isMeetingPath: shared.isMeetingPath
  };

  global.MeetAutoAdmitMatcher = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
