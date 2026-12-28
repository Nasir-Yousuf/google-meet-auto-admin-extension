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
  const PEOPLE_BLOCKED_RE = /\b(settings|host\s+controls?|host\s+tools?|host\s+management|remove|mute|pin|chat|activities|tools|layout|effects|captions|present|share|leave|record|more options)\b/i;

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

  function isInertElement(el) {
    if (!el) return false;
    if (el.inert === true) return true;
    if (typeof el.hasAttribute === 'function' && el.hasAttribute('inert')) return true;
    return false;
  }

  function isDisabledButton(el) {
    if (!el) return true;
    if (el.disabled === true) return true;
    if (isInertElement(el)) return true;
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
    if (isInertElement(el)) return true;
    if (typeof el.hasAttribute === 'function' && el.hasAttribute('hidden')) return true;
    if (typeof el.getAttribute === 'function') {
      const ariaHidden = el.getAttribute('aria-hidden');
      if (ariaHidden && ariaHidden.toLowerCase() === 'true') return true;
    }
    if (typeof view.getComputedStyle === 'function') {
      const style = view.getComputedStyle(el);
      if (style) {
        if (style.display === 'none') return true;
        if (!allowZeroOpacity && isZeroOpacity(style.opacity)) return true;
        if (!isAncestor) {
          if (
            style.visibility === 'hidden' ||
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

    // Always reject buttons inside inert, hidden, aria-hidden, or display:none ancestors
    // (and opacity:0 ancestors in foreground mode). Ancestor pointer-events:none is allowed
    // because overlays often set pointer-events:auto on the inner dialog/button.
    let cur = el.parentElement;
    let depth = 0;
    while (cur && depth < MAX_ANCESTOR_VISIBILITY_DEPTH) {
      const tag = (cur.tagName || '').toUpperCase();
      if (isHiddenByStyleOrAttr(cur, view, allowZeroOpacity, true)) return false;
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

  const COUNT_SUFFIX_RE = /^(?:\s*\(\s*[1-9]\d{0,2}\s*\)|\s+[1-9]\d{0,2})$/;
  const SMALL_POSITIVE_INT_RE = /^[1-9]\d{0,2}$/;
  const WAITING_BADGE_CLASS_RE = /(waiting|pending|lobby|knock|request|admit|notif|unread|alert)/i;
  const PARTICIPANT_COUNT_RE =
    /\b(participants?|members?|active|total|in[\s-]?call|present|attendees?|joined|everyone|in\s+meeting)\b/i;
  const PARTICIPANT_COUNT_CLASS_RE = /(participant|member|people|everyone|total|active|in-?call|attendee)/i;
  const PEOPLE_PANEL_TITLE_RE = /\b(people|show everyone|participants?)\b/i;
  const NON_PEOPLE_PANEL_RE = /\b(chat|activities|tools|settings|host\s+controls?|effects|captions|info|details|whiteboard|polls?|q&a)\b/i;
  const PEOPLE_PANEL_HEADING_RE = /^(people|participants?|show everyone|in call|waiting to join)$/i;

  function matchesExact(signals, labelSet) {
    if (signals.cleanText && labelSet.has(signals.cleanText)) return true;
    for (let i = 0; i < signals.accessibleLabels.length; i += 1) {
      if (labelSet.has(signals.accessibleLabels[i])) return true;
    }
    return false;
  }

  function matchesCountVariant(text, labelSet, forbidSet) {
    if (!text) return false;
    if (forbidSet && forbidSet.has(text)) return false;
    for (const base of labelSet) {
      if (text.startsWith(base)) {
        const rest = text.slice(base.length);
        if (COUNT_SUFFIX_RE.test(rest)) {
          return true;
        }
      }
    }
    return false;
  }

  function matchesExactOrCount(signals, labelSet, forbidSet) {
    if (matchesExact(signals, labelSet)) return true;
    if (signals.cleanText && matchesCountVariant(signals.cleanText, labelSet, forbidSet)) {
      return true;
    }
    for (let i = 0; i < signals.accessibleLabels.length; i += 1) {
      if (matchesCountVariant(signals.accessibleLabels[i], labelSet, forbidSet)) {
        return true;
      }
    }
    return false;
  }

  function matchesPrefixLabel(signals, labelSet, forbidSet) {
    for (let i = 0; i < signals.accessibleLabels.length; i += 1) {
      const lbl = signals.accessibleLabels[i];
      if (forbidSet && forbidSet.has(lbl)) continue;
      for (const prefix of labelSet) {
        if (lbl.startsWith(prefix + ' ')) {
          if (
            signals.cleanText.length === 0 ||
            labelSet.has(signals.cleanText) ||
            matchesCountVariant(signals.cleanText, labelSet, forbidSet)
          ) {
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
      matchesExactOrCount(signals, labels.admitAll, null) ||
      matchesPrefixLabel(signals, labels.admitAll, null)
    ) {
      if (hasAdmissionInterfaceContext(el, labels, 'admitAll', signals)) {
        return { kind: 'admitAll' };
      }
      return null;
    }

    if (
      matchesExactOrCount(signals, labels.admit, labels.admitAll) ||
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

  function estimateAdmitAllCount(admitAllButton, individualMatches, labels) {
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

    const buttonLabels = [
      normalizeText(collectVisibleText(admitAllButton)),
      normalizeText(typeof admitAllButton.getAttribute === 'function' ? admitAllButton.getAttribute('aria-label') || '' : ''),
      normalizeText(typeof admitAllButton.getAttribute === 'function' ? admitAllButton.getAttribute('title') || '' : ''),
      normalizeText(typeof admitAllButton.getAttribute === 'function' ? admitAllButton.getAttribute('data-tooltip') || '' : '')
    ].filter(Boolean);

    const admitAllBases = labels && labels.admitAll ? labels.admitAll : BUILTIN_LABELS.admitAll;
    for (let i = 0; i < buttonLabels.length; i += 1) {
      const candidate = buttonLabels[i];
      for (const base of admitAllBases) {
        if (candidate.startsWith(base)) {
          const restMatch = candidate.slice(base.length).match(/^(?:\s*\(\s*(\d{1,3})\s*\)|\s+(\d{1,3}))$/);
          if (restMatch) {
            const parsed = parseInt(restMatch[1] || restMatch[2], 10);
            if (parsed > 0 && parsed <= 1000) return parsed;
          }
        }
      }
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
      /admit\s+all\s*\((\d+)\)/i,
      /admit\s+all\s+(\d+)\b/i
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
      count: estimateAdmitAllCount(match.button, admitMatches, labels),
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

  function isLeafElement(node) {
    if (!node || !node.childNodes) return true;
    for (let i = 0; i < node.childNodes.length; i += 1) {
      if (node.childNodes[i].nodeType === 1) return false;
    }
    return true;
  }

  function hasWaitingBadgeAncestor(node, stopAt) {
    let cur = node ? node.parentElement : null;
    let depth = 0;
    while (cur && cur !== stopAt && depth < 6) {
      if (typeof cur.getAttribute === 'function') {
        const cls = cur.getAttribute('class') || '';
        if (WAITING_BADGE_CLASS_RE.test(cls)) return true;
        if (
          cur.hasAttribute('data-waiting-badge') ||
          cur.hasAttribute('data-waiting-count') ||
          cur.hasAttribute('data-pending-count') ||
          cur.hasAttribute('data-lobby-count')
        ) {
          return true;
        }
        const aria = normalizeText(cur.getAttribute('aria-label') || '');
        if (aria && PEOPLE_WAITING_RE.test(aria)) return true;
      }
      cur = cur.parentElement;
      depth += 1;
    }
    return false;
  }

  function isPositiveBadgeAttr(value) {
    const norm = normalizeText(value);
    if (!norm || norm === '0' || norm === 'false' || norm === 'none' || norm === 'null' || norm === 'undefined') {
      return false;
    }
    return SMALL_POSITIVE_INT_RE.test(norm) || norm === 'true' || PEOPLE_WAITING_RE.test(norm);
  }

  function hasChildWaitingBadge(el, view) {
    if (!el || typeof el.querySelectorAll !== 'function') return false;
    const candidates = el.querySelectorAll(
      '[data-badge], [data-waiting-count], [data-pending-count], [data-lobby-count], [data-count], [aria-label], [role="status"], [aria-live], span, sup, div, b, strong, em'
    );
    for (let i = 0; i < candidates.length; i += 1) {
      const node = candidates[i];
      if (!node || isIconNode(node)) continue;
      if (isHiddenByStyleOrAttr(node, view || global, true, false)) continue;

      const hasGetAttr = typeof node.getAttribute === 'function';
      const cls = hasGetAttr ? node.getAttribute('class') || '' : '';
      const role = hasGetAttr ? (node.getAttribute('role') || '').toLowerCase() : '';
      const hasLiveAttr =
        hasGetAttr &&
        typeof node.hasAttribute === 'function' &&
        node.hasAttribute('aria-live') &&
        (node.getAttribute('aria-live') || '').toLowerCase() !== 'off';
      const aria = hasGetAttr ? normalizeText(node.getAttribute('aria-label') || '') : '';
      const title = hasGetAttr ? normalizeText(node.getAttribute('title') || '') : '';
      const tooltip = hasGetAttr ? normalizeText(node.getAttribute('data-tooltip') || '') : '';
      const metaText = [aria, title, tooltip].filter(Boolean).join(' ');

      const hasWaitingMeta = Boolean(metaText && PEOPLE_WAITING_RE.test(metaText));
      const hasWaitingClass = WAITING_BADGE_CLASS_RE.test(cls) || hasWaitingBadgeAncestor(node, el);

      // Explicitly ignore generic in-call participant counts unless paired with waiting evidence.
      if (
        !hasWaitingMeta &&
        !hasWaitingClass &&
        ((metaText && PARTICIPANT_COUNT_RE.test(metaText)) || PARTICIPANT_COUNT_CLASS_RE.test(cls))
      ) {
        continue;
      }

      if (hasGetAttr) {
        // Explicit waiting-related accessible label.
        if (hasWaitingMeta) return true;

        // Explicit waiting-specific badge count attributes.
        for (const attrName of ['data-waiting-count', 'data-pending-count', 'data-lobby-count']) {
          const val = normalizeText(node.getAttribute(attrName) || '');
          if (val && SMALL_POSITIVE_INT_RE.test(val)) return true;
        }

        // Recognized generic badge attribute (rejects "false", "0", "none", etc.).
        const badgeVal = node.getAttribute('data-badge');
        if (badgeVal !== null && isPositiveBadgeAttr(badgeVal)) return true;

        // Generic data-count requires supporting waiting evidence or status role.
        const countVal = normalizeText(node.getAttribute('data-count') || '');
        if (countVal && SMALL_POSITIVE_INT_RE.test(countVal) && (hasWaitingClass || role === 'status' || hasLiveAttr)) {
          return true;
        }
      }

      if (!isLeafElement(node)) continue;
      const text = normalizeText(node.textContent || '');
      if (!text || !SMALL_POSITIVE_INT_RE.test(text)) continue;

      // Require strong waiting-indicator evidence before treating a numeric leaf as waiting.
      if (hasWaitingClass || role === 'status' || hasLiveAttr) {
        return true;
      }
    }
    return false;
  }

  function hasOpenPeoplePanel(rootDoc, options) {
    const doc = rootDoc || global.document;
    if (!doc || typeof doc.querySelectorAll !== 'function') return false;
    const opts = options || {};
    const view = opts.window || doc.defaultView || global;
    const visOpts = { allowZeroOpacity: Boolean(opts.allowZeroOpacity) };

    const panels = doc.querySelectorAll(
      '[role="complementary"], aside, [role="region"], [role="dialog"], [role="alertdialog"]'
    );
    for (let i = 0; i < panels.length; i += 1) {
      const panel = panels[i];
      if (!panel || isInsideIgnoredContainer(panel)) continue;
      if (!isVisibleElement(panel, view, visOpts)) continue;

      const ariaLabel = normalizeText(
        typeof panel.getAttribute === 'function' ? panel.getAttribute('aria-label') || '' : ''
      );
      const labelledBy = getLabelledByText(panel, doc);
      const panelLabel = [ariaLabel, labelledBy].filter(Boolean).join(' ');

      if (panelLabel) {
        if (NON_PEOPLE_PANEL_RE.test(panelLabel) && !PEOPLE_PANEL_TITLE_RE.test(panelLabel)) {
          continue;
        }
        if (PEOPLE_PANEL_TITLE_RE.test(panelLabel)) {
          return true;
        }
      }

      // Only inspect headings on drawer-like containers to avoid matching floating join toasts.
      const tag = (panel.tagName || '').toUpperCase();
      const role = typeof panel.getAttribute === 'function'
        ? (panel.getAttribute('role') || '').toLowerCase()
        : '';
      const isDrawerRole =
        tag === 'ASIDE' || role === 'complementary' || role === 'region';
      if (!isDrawerRole || typeof panel.querySelectorAll !== 'function') continue;

      if (panelLabel && NON_PEOPLE_PANEL_RE.test(panelLabel)) continue;
      const headings = panel.querySelectorAll('h1, h2, h3, [role="heading"]');
      for (let j = 0; j < headings.length; j += 1) {
        const heading = headings[j];
        if (!heading || !isVisibleElement(heading, view, visOpts)) continue;
        const hText = normalizeText(collectVisibleText(heading));
        if (hText && PEOPLE_PANEL_HEADING_RE.test(hText)) {
          return true;
        }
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
    const allowZeroOpacity = Boolean(opts.allowZeroOpacity);
    const buttons = doc.querySelectorAll('button, [role="button"]');
    const panelOpenInDom = hasOpenPeoplePanel(doc, { window: view, allowZeroOpacity });

    for (let i = 0; i < buttons.length; i += 1) {
      const button = buttons[i];
      if (isDisabledButton(button) || isInsideIgnoredContainer(button) || isInsideDialogOrMenu(button)) {
        continue;
      }
      if (!isVisibleElement(button, view, { allowZeroOpacity })) {
        continue;
      }
      const signals = getButtonSignals(button, doc);
      if (signals.allNonEmpty.length === 0) continue;

      const combined = signals.allNonEmpty.join(' ');
      if (!PEOPLE_BUTTON_RE.test(combined)) continue;
      if (PEOPLE_BLOCKED_RE.test(combined)) continue;

      const hasGetAttr = typeof button.getAttribute === 'function';
      const expanded = hasGetAttr ? button.getAttribute('aria-expanded') : null;
      const pressed = hasGetAttr ? button.getAttribute('aria-pressed') : null;
      const panelOpenAttr = hasGetAttr ? button.getAttribute('data-panel-open') : null;
      const selectedAttr = hasGetAttr ? button.getAttribute('aria-selected') : null;
      const controlsId = hasGetAttr ? (button.getAttribute('aria-controls') || '').trim() : '';

      let controlledPanelOpen = false;
      let hasControlsTarget = false;
      if (controlsId && typeof doc.getElementById === 'function') {
        const target = doc.getElementById(controlsId);
        if (target) {
          hasControlsTarget = true;
          controlledPanelOpen = isVisibleElement(target, view, { allowZeroOpacity });
        }
      }

      if (
        panelOpenInDom ||
        controlledPanelOpen ||
        (expanded && expanded.toLowerCase() === 'true') ||
        (pressed && pressed.toLowerCase() === 'true') ||
        (panelOpenAttr && panelOpenAttr.toLowerCase() === 'true') ||
        (selectedAttr && selectedAttr.toLowerCase() === 'true')
      ) {
        return { button, isExpanded: true, stateKnown: true, hasWaitingBadge: false };
      }

      const stateKnown = Boolean(
        (expanded !== null && expanded !== '') ||
        (pressed !== null && pressed !== '') ||
        (panelOpenAttr !== null && panelOpenAttr !== '') ||
        (selectedAttr !== null && selectedAttr !== '') ||
        hasControlsTarget
      );

      const rawFullText = normalizeText(button.innerText || button.textContent || '');
      const hasWaitingBadge =
        PEOPLE_WAITING_RE.test(combined) ||
        PEOPLE_WAITING_RE.test(rawFullText) ||
        hasChildWaitingBadge(button, view);

      return { button, isExpanded: false, stateKnown, hasWaitingBadge };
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
    hasOpenPeoplePanel,
    findPeoplePanelButton,
    detectUnrecognizedJoinPrompt,
    isMeetingPath: shared.isMeetingPath
  };

  global.MeetAutoAdmitMatcher = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
