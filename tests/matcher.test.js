'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const matcher = require('../matcher.js');
const { makeElement, makeDocument } = require('./helpers/mock-dom.js');

test('single Admit dialog matches without extracting participant names', () => {
  const deny = makeElement({ tag: 'BUTTON', text: 'Deny entry' });
  const admit = makeElement({ tag: 'BUTTON', text: 'Admit' });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'DIV', text: 'Rahim Uddin wants to join this call' }), deny, admit]
  });

  const actions = matcher.findAdmitActions(makeDocument([dialog]));
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, 'admit');
  assert.equal(actions[0].button, admit);
  assert.equal(actions[0].count, 1);
  assert.equal('label' in actions[0], false);
});

test('Admit all takes priority over sibling Admit buttons and counts accurately', () => {
  const admitAll = makeElement({ tag: 'BUTTON', text: 'Admit all' });
  const denyAll = makeElement({ tag: 'BUTTON', text: 'Deny all' });
  const a1 = makeElement({ tag: 'BUTTON', text: 'Admit', attrs: { 'aria-label': 'Admit Alice' } });
  const a2 = makeElement({ tag: 'BUTTON', text: 'Admit', attrs: { 'aria-label': 'Admit Bob' } });
  const a3 = makeElement({ tag: 'BUTTON', text: 'Admit', attrs: { 'aria-label': 'Admit Carol' } });
  const panel = makeElement({
    tag: 'DIV',
    children: [
      makeElement({ tag: 'DIV', text: 'Waiting to join' }),
      denyAll,
      admitAll,
      makeElement({ tag: 'DIV', children: [a1, a2, a3] })
    ]
  });

  const actions = matcher.findAdmitActions(makeDocument([panel]));
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, 'admitAll');
  assert.equal(actions[0].button, admitAll);
  assert.equal(actions[0].count, 3);
});

test('Admit all parses "and X others want to join" and "Waiting to join (N)"', () => {
  const card1 = makeElement({
    tag: 'DIV',
    children: [
      makeElement({ tag: 'SPAN', text: 'Alice and 4 others want to join this call' }),
      makeElement({ tag: 'BUTTON', text: 'Admit all' })
    ]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([card1]))[0].count, 5);

  const card2 = makeElement({
    tag: 'DIV',
    children: [
      makeElement({ tag: 'SPAN', text: 'Waiting to join (6)' }),
      makeElement({ tag: 'BUTTON', text: 'Admit all' })
    ]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([card2]))[0].count, 6);
});

test('supports Google Material Icons and google-symbols ligature stripping', () => {
  const icon1 = makeElement({
    tag: 'I',
    text: 'check',
    attrs: { class: 'google-material-icons', 'aria-hidden': 'true' }
  });
  const btn1 = makeElement({
    tag: 'BUTTON',
    children: [icon1, makeElement({ tag: 'SPAN', text: 'Admit' })]
  });
  const icon2 = makeElement({
    tag: 'SPAN',
    text: 'person_add',
    attrs: { class: 'google-symbols' }
  });
  const btn2 = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'Admit Guest' },
    children: [icon2]
  });

  const panel = makeElement({
    tag: 'DIV',
    attrs: { role: 'complementary', 'aria-label': 'People' },
    children: [btn1, btn2]
  });
  const actions = matcher.findAdmitActions(makeDocument([panel]));
  assert.equal(actions.length, 2);
});

test('supports title, data-tooltip, and aria-labelledby accessible names', () => {
  const labelEl = makeElement({ tag: 'SPAN', text: 'Admit all', attrs: { id: 'lbl-admit-all' } });
  const btnLabelled = makeElement({ tag: 'BUTTON', attrs: { 'aria-labelledby': 'lbl-admit-all' } });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [labelEl, btnLabelled]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([dialog]))[0].kind, 'admitAll');

  const btnTooltip = makeElement({
    tag: 'BUTTON',
    attrs: { 'data-tooltip': 'Admit Student' },
    children: [makeElement({ tag: 'SPAN', text: 'done', attrs: { class: 'material-symbols-outlined' } })]
  });
  const rowTooltip = makeElement({
    tag: 'DIV',
    children: [btnTooltip, makeElement({ tag: 'BUTTON', text: 'Deny' })]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([rowTooltip]))[0].kind, 'admit');

  const btnTitle = makeElement({ tag: 'BUTTON', attrs: { title: 'Admit all waiting' } });
  const cardTitle = makeElement({
    tag: 'DIV',
    children: [makeElement({ tag: 'SPAN', text: 'Waiting to join' }), btnTitle]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([cardTitle]))[0].kind, 'admitAll');
});

test('contextual View all opens waiting list only when enabled and collapsed', () => {
  const viewAll = makeElement({ tag: 'BUTTON', text: 'View all' });
  const toast = makeElement({
    tag: 'DIV',
    children: [makeElement({ tag: 'SPAN', text: '3 people want to join' }), viewAll]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([toast]), { autoOpenViewAll: true })[0].kind, 'viewAll');
  assert.equal(matcher.findAdmitActions(makeDocument([toast]), { autoOpenViewAll: false }).length, 0);

  const expanded = makeElement({
    tag: 'DIV',
    children: [
      makeElement({ tag: 'SPAN', text: '3 people want to join' }),
      makeElement({ tag: 'BUTTON', text: 'View all', attrs: { 'aria-expanded': 'true' } })
    ]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([expanded])).length, 0);

  const unrelated = makeElement({
    tag: 'DIV',
    children: [
      makeElement({ tag: 'SPAN', text: 'Background effects' }),
      makeElement({ tag: 'BUTTON', text: 'View all' })
    ]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([unrelated])).length, 0);
});

test('rejects stray Admit button outside any admission interface context', () => {
  const stray = makeElement({ tag: 'BUTTON', text: 'Admit' });
  const wrapper = makeElement({
    tag: 'DIV',
    children: [makeElement({ tag: 'SPAN', text: 'Some unrelated widget' }), stray]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([wrapper])).length, 0);
});

test('rejects disabled, hidden, false-positive, and ignored-container buttons', () => {
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [
      makeElement({ tag: 'SPAN', text: 'Someone wants to join' }),
      makeElement({ tag: 'BUTTON', text: 'Deny' }),
      makeElement({ tag: 'BUTTON', text: 'Deny all' }),
      makeElement({ tag: 'BUTTON', text: 'Admitted' }),
      makeElement({ tag: 'BUTTON', text: 'Cancel admit' }),
      makeElement({ tag: 'BUTTON', text: 'Join now' }),
      makeElement({ tag: 'BUTTON', text: 'Ask to join' }),
      makeElement({ tag: 'BUTTON', text: 'Accept all' }),
      makeElement({ tag: 'BUTTON', text: 'Admit', attrs: { disabled: true } }),
      makeElement({ tag: 'BUTTON', text: 'Admit', attrs: { 'aria-disabled': 'true' } }),
      makeElement({ tag: 'BUTTON', text: 'Admit', visible: false }),
      makeElement({ tag: 'BUTTON', text: 'Admit', style: { display: 'none' } }),
      makeElement({ tag: 'BUTTON', text: 'Admit', style: { opacity: '0' } }),
      makeElement({ tag: 'DIV', attrs: { role: 'log' }, children: [makeElement({ tag: 'BUTTON', text: 'Admit' })] }),
      makeElement({ tag: 'DIV', attrs: { 'data-message-text': 'true' }, children: [makeElement({ tag: 'BUTTON', text: 'Admit' })] }),
      makeElement({ tag: 'DIV', attrs: { contenteditable: 'true' }, children: [makeElement({ tag: 'BUTTON', text: 'Admit' })] }),
      makeElement({ tag: 'DIV', attrs: { 'data-meet-auto-admit-ui': 'true' }, children: [makeElement({ tag: 'BUTTON', text: 'Admit' })] })
    ]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([dialog])).length, 0);
});

test('supports large waiting list with sibling Deny button even when panel text is long', () => {
  const longText = 'Participant '.repeat(90);
  const admitBtn = makeElement({ tag: 'BUTTON', attrs: { 'aria-label': 'Admit Student 42' } });
  const denyBtn = makeElement({ tag: 'BUTTON', attrs: { 'aria-label': 'Deny Student 42' } });
  const row = makeElement({ tag: 'DIV', children: [denyBtn, admitBtn] });
  const panel = makeElement({
    tag: 'DIV',
    children: [makeElement({ tag: 'DIV', text: longText }), row]
  });
  const actions = matcher.findAdmitActions(makeDocument([panel]));
  assert.equal(actions.length, 1);
  assert.equal(actions[0].button, admitBtn);
});

test('supports custom non-English labels inside dialog/context', () => {
  const bnDialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'BUTTON', text: 'স্বীকার করুন' })]
  });
  const resBn = matcher.findAdmitActions(makeDocument([bnDialog]), {
    customLabels: { admit: ['স্বীকার করুন'] }
  });
  assert.equal(resBn.length, 1);
  assert.equal(resBn[0].kind, 'admit');

  const esToast = makeElement({
    tag: 'DIV',
    children: [
      makeElement({ tag: 'SPAN', text: 'Admitir a todos' }),
      makeElement({ tag: 'BUTTON', text: 'Ver todos' })
    ]
  });
  const resEs = matcher.findAdmitActions(makeDocument([esToast]), {
    customLabels: { admitAll: ['Admitir a todos'], viewAll: ['Ver todos'] }
  });
  assert.equal(resEs.length, 1);
  assert.equal(resEs[0].kind, 'viewAll');
});

test('detectUnrecognizedJoinPrompt spots join text without recognized buttons', () => {
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'alertdialog' },
    children: [
      makeElement({ tag: 'SPAN', text: 'Someone wants to join this call' }),
      makeElement({ tag: 'BUTTON', text: 'Unknown Button Label' })
    ]
  });
  const doc = makeDocument([dialog]);
  assert.equal(matcher.findAdmitActions(doc).length, 0);
  assert.equal(matcher.detectUnrecognizedJoinPrompt(doc), true);

  const unrelated = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Audio settings' })]
  });
  assert.equal(matcher.detectUnrecognizedJoinPrompt(makeDocument([unrelated])), false);
});

test('findPeoplePanelButton detects collapsed People button, waiting badge, and ignores expanded/unrelated', () => {
  const peopleClosed = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People (2 waiting)', 'aria-expanded': 'false' }
  });
  const chatBtn = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'Chat with everyone', 'aria-expanded': 'false' }
  });
  const res1 = matcher.findPeoplePanelButton(makeDocument([chatBtn, peopleClosed]));
  assert.ok(res1);
  assert.equal(res1.button, peopleClosed);
  assert.equal(res1.isExpanded, false);
  assert.equal(res1.hasWaitingBadge, true);

  const peopleOpen = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'Show everyone', 'aria-expanded': 'true' }
  });
  const res2 = matcher.findPeoplePanelButton(makeDocument([peopleOpen]));
  assert.ok(res2);
  assert.equal(res2.isExpanded, true);

  const hostSettings = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People settings', 'aria-expanded': 'false' }
  });
  assert.equal(matcher.findPeoplePanelButton(makeDocument([hostSettings])), null);
});

test('allowZeroOpacity allows background-tab fade-in Admit buttons without allowing display:none', () => {
  const fadeBtn = makeElement({
    tag: 'BUTTON',
    text: 'Admit',
    style: { opacity: '0' }
  });
  const hiddenBtn = makeElement({
    tag: 'BUTTON',
    text: 'Admit',
    style: { display: 'none' }
  });
  const dialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), fadeBtn, hiddenBtn]
  });
  const doc = makeDocument([dialog]);

  assert.equal(matcher.findAdmitActions(doc, { allowZeroOpacity: false }).length, 0);
  const bgActions = matcher.findAdmitActions(doc, { allowZeroOpacity: true });
  assert.equal(bgActions.length, 1);
  assert.equal(bgActions[0].button, fadeBtn);
});

test('minimized-tab empty rects still match unless hidden by ancestor style', () => {
  const unPaintedBtn = makeElement({ tag: 'BUTTON', text: 'Admit', visible: false });
  const visibleDialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), unPaintedBtn]
  });

  const hiddenAncestorBtn = makeElement({ tag: 'BUTTON', text: 'Admit', visible: false });
  const hiddenAncestor = makeElement({
    tag: 'DIV',
    style: { display: 'none' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), hiddenAncestorBtn]
  });

  const doc = makeDocument([visibleDialog, hiddenAncestor]);
  assert.equal(matcher.findAdmitActions(doc, { allowZeroOpacity: false }).length, 0);
  const bg = matcher.findAdmitActions(doc, { allowZeroOpacity: true });
  assert.equal(bg.length, 1);
  assert.equal(bg[0].button, unPaintedBtn);
});

test('handles expanded waiting phrases, opacity 0.0, deep hidden ancestors, complementary announcement, and includeFallback', () => {
  const peopleJoinLabel = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People — 2 people want to join', 'aria-expanded': 'false' }
  });
  const peopleRes = matcher.findPeoplePanelButton(makeDocument([peopleJoinLabel]));
  assert.ok(peopleRes);
  assert.equal(peopleRes.hasWaitingBadge, true);

  const zeroFloatBtn = makeElement({
    tag: 'BUTTON',
    text: 'Admit',
    style: { opacity: '0.0' }
  });
  const dlg = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), zeroFloatBtn]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([dlg]), { allowZeroOpacity: false }).length, 0);
  assert.equal(matcher.findAdmitActions(makeDocument([dlg]), { allowZeroOpacity: true }).length, 1);

  // Build > 14 nested ancestors with hidden root
  let deepest = makeElement({ tag: 'BUTTON', text: 'Admit', visible: false });
  const innerDialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), deepest]
  });
  let cur = innerDialog;
  for (let i = 0; i < 18; i += 1) {
    const wrap = makeElement({ tag: 'DIV', children: [cur] });
    cur = wrap;
  }
  const rootHidden = makeElement({ tag: 'DIV', style: { display: 'none' }, children: [cur] });
  assert.equal(matcher.findAdmitActions(makeDocument([rootHidden]), { allowZeroOpacity: true }).length, 0);

  // Announcement inside complementary aside panel
  const aside = makeElement({
    tag: 'ASIDE',
    children: [makeElement({ tag: 'SPAN', text: 'Someone is knocking to join this call' })]
  });
  assert.equal(matcher.hasWaitingAnnouncement(makeDocument([aside])), true);

  // includeFallback returns Admit all first, followed by individual Admit buttons
  const admitAll = makeElement({ tag: 'BUTTON', text: 'Admit all' });
  const a1 = makeElement({ tag: 'BUTTON', text: 'Admit', attrs: { 'aria-label': 'Admit One' } });
  const panel = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Waiting to join' }), admitAll, a1]
  });
  const defaultRes = matcher.findAdmitActions(makeDocument([panel]));
  assert.equal(defaultRes.length, 1);
  assert.equal(defaultRes[0].kind, 'admitAll');

  const fallbackRes = matcher.findAdmitActions(makeDocument([panel]), { includeFallback: true });
  assert.equal(fallbackRes.length, 2);
  assert.equal(fallbackRes[0].kind, 'admitAll');
  assert.equal(fallbackRes[1].kind, 'admit');

  // Ancestor pointer-events:none overlay with inner clickable button must still match
  const innerBtn = makeElement({ tag: 'BUTTON', text: 'Admit', style: { pointerEvents: 'auto' } });
  const overlay = makeElement({
    tag: 'DIV',
    style: { pointerEvents: 'none' },
    children: [
      makeElement({
        tag: 'DIV',
        attrs: { role: 'dialog' },
        style: { pointerEvents: 'auto' },
        children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), innerBtn]
      })
    ]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([overlay])).length, 1);

  // Ancestor aria-hidden="true" must reject even when button has non-empty rects
  const hiddenWrap = makeElement({
    tag: 'DIV',
    attrs: { 'aria-hidden': 'true' },
    children: [
      makeElement({
        tag: 'DIV',
        attrs: { role: 'dialog' },
        children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), makeElement({ tag: 'BUTTON', text: 'Admit' })]
      })
    ]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([hiddenWrap])).length, 0);
});

test('recognizes aria-pressed=true, strict waiting badges, and host-labeled People buttons safely', () => {
  const pressedOpen = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People', 'aria-pressed': 'true' }
  });
  const pressedRes = matcher.findPeoplePanelButton(makeDocument([pressedOpen]));
  assert.ok(pressedRes);
  assert.equal(pressedRes.isExpanded, true);
  assert.equal(pressedRes.hasWaitingBadge, false);

  // Plain numeric span without waiting evidence (likely active participant count) -> false
  const plainCountBtn = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'Show everyone', 'aria-expanded': 'false' },
    children: [
      makeElement({ tag: 'I', text: 'people', attrs: { class: 'google-material-icons', 'aria-hidden': 'true' } }),
      makeElement({ tag: 'SPAN', text: '2' })
    ]
  });
  const plainCountRes = matcher.findPeoplePanelButton(makeDocument([plainCountBtn]));
  assert.ok(plainCountRes);
  assert.equal(plainCountRes.isExpanded, false);
  assert.equal(plainCountRes.hasWaitingBadge, false);

  // Bare unrelated numeric aria-label without waiting/badge context -> false
  const unrelatedNumericAriaBtn = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People', 'aria-expanded': 'false' },
    children: [makeElement({ tag: 'DIV', attrs: { 'aria-label': '3' } })]
  });
  assert.equal(matcher.findPeoplePanelButton(makeDocument([unrelatedNumericAriaBtn])).hasWaitingBadge, false);

  // data-badge="false" / "0" / "none" -> false
  for (const val of ['false', '0', 'none']) {
    const btn = makeElement({
      tag: 'BUTTON',
      attrs: { 'aria-label': 'People', 'aria-expanded': 'false' },
      children: [makeElement({ tag: 'SPAN', text: '1', attrs: { 'data-badge': val } })]
    });
    assert.equal(matcher.findPeoplePanelButton(makeDocument([btn])).hasWaitingBadge, false);
  }

  // Generic participant-count class or aria-label -> false
  const activeParticipantBtn = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People', 'aria-expanded': 'false' },
    children: [
      makeElement({ tag: 'SPAN', text: '5', attrs: { class: 'participant-count', 'data-count': '5' } }),
      makeElement({ tag: 'SPAN', text: '5', attrs: { 'aria-label': '5 participants' } })
    ]
  });
  assert.equal(matcher.findPeoplePanelButton(makeDocument([activeParticipantBtn])).hasWaitingBadge, false);

  // Legitimate numeric waiting badges (single & multiple waiting participants) -> true
  const waitingClassBtn = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'Show everyone', 'aria-expanded': 'false' },
    children: [makeElement({ tag: 'SPAN', text: '2', attrs: { class: 'waiting-badge' } })]
  });
  assert.equal(matcher.findPeoplePanelButton(makeDocument([waitingClassBtn])).hasWaitingBadge, true);

  const waitingDataAttrBtn = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People', 'aria-expanded': 'false' },
    children: [makeElement({ tag: 'SPAN', text: '4', attrs: { 'data-waiting-count': '4' } })]
  });
  assert.equal(matcher.findPeoplePanelButton(makeDocument([waitingDataAttrBtn])).hasWaitingBadge, true);

  const positiveDataBadgeBtn = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People', 'aria-expanded': 'false' },
    children: [makeElement({ tag: 'SPAN', text: '5', attrs: { 'data-badge': '5' } })]
  });
  assert.equal(matcher.findPeoplePanelButton(makeDocument([positiveDataBadgeBtn])).hasWaitingBadge, true);

  const pendingContainerBtn = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People', 'aria-expanded': 'false' },
    children: [
      makeElement({
        tag: 'DIV',
        attrs: { class: 'pending-indicator' },
        children: [makeElement({ tag: 'SPAN', text: '7' })]
      })
    ]
  });
  assert.equal(matcher.findPeoplePanelButton(makeDocument([pendingContainerBtn])).hasWaitingBadge, true);

  // Number outside People button must NOT mark it as having a waiting badge
  const plainPeopleBtn = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People', 'aria-expanded': 'false' },
    children: [makeElement({ tag: 'I', text: 'people', attrs: { class: 'google-material-icons', 'aria-hidden': 'true' } })]
  });
  const clockDiv = makeElement({ tag: 'SPAN', text: '5' });
  const plainRes = matcher.findPeoplePanelButton(makeDocument([clockDiv, plainPeopleBtn]));
  assert.ok(plainRes);
  assert.equal(plainRes.hasWaitingBadge, false);

  // People button mentioning "host" is allowed; "host controls" remains blocked
  const hostPeopleBtn = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People (host)', 'aria-expanded': 'false' }
  });
  const hostRes = matcher.findPeoplePanelButton(makeDocument([hostPeopleBtn]));
  assert.ok(hostRes);
  assert.equal(hostRes.button, hostPeopleBtn);

  const hostControlsBtn = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People — host controls', 'aria-expanded': 'false' }
  });
  assert.equal(matcher.findPeoplePanelButton(makeDocument([hostControlsBtn])), null);
});

test('detects mounted open People panel even without aria-expanded or aria-pressed', () => {
  // Open panel via aria-expanded="true"
  const expandedBtn = makeElement({
    tag: 'BUTTON',
    attrs: { 'aria-label': 'People', 'aria-expanded': 'true' }
  });
  assert.equal(matcher.findPeoplePanelButton(makeDocument([expandedBtn])).isExpanded, true);

  // Open panel via mounted complementary drawer with NO state attrs on button
  const plainBtn = makeElement({ tag: 'BUTTON', attrs: { 'aria-label': 'People' } });
  const openDrawer = makeElement({
    tag: 'DIV',
    attrs: { role: 'complementary', 'aria-label': 'People' },
    children: [makeElement({ tag: 'SPAN', text: 'In call' })]
  });
  const drawerRes = matcher.findPeoplePanelButton(makeDocument([plainBtn, openDrawer]));
  assert.equal(drawerRes.isExpanded, true);
  assert.equal(drawerRes.stateKnown, true);

  // Open panel via <aside> heading with NO aria-label
  const asideDrawer = makeElement({
    tag: 'ASIDE',
    children: [makeElement({ tag: 'H2', text: 'People' })]
  });
  assert.equal(matcher.hasOpenPeoplePanel(makeDocument([asideDrawer])), true);

  // Hidden panel must NOT be treated as open
  const hiddenDrawer = makeElement({
    tag: 'DIV',
    attrs: { role: 'complementary', 'aria-label': 'People', 'aria-hidden': 'true' }
  });
  const hiddenRes = matcher.findPeoplePanelButton(makeDocument([plainBtn, hiddenDrawer]));
  assert.equal(hiddenRes.isExpanded, false);
  assert.equal(hiddenRes.stateKnown, false);

  // Detached panel must NOT be treated as open
  const detachedDrawer = makeElement({
    tag: 'DIV',
    attrs: { role: 'complementary', 'aria-label': 'People' }
  });
  const docWithDetached = makeDocument([detachedDrawer]);
  detachedDrawer.remove();
  assert.equal(detachedDrawer.isConnected, false);
  assert.equal(matcher.hasOpenPeoplePanel(docWithDetached), false);

  // Floating join toast dialog must NOT be treated as an open People drawer
  const joinToast = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' })]
  });
  assert.equal(matcher.hasOpenPeoplePanel(makeDocument([joinToast])), false);
});

test('matches count-suffixed Admit and Admit all variants conservatively while keeping multilingual support', () => {
  const admitAllParen = makeElement({ tag: 'BUTTON', text: 'Admit all (3)' });
  const panel1 = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Waiting to join' }), admitAllParen]
  });
  const res1 = matcher.findAdmitActions(makeDocument([panel1]));
  assert.equal(res1.length, 1);
  assert.equal(res1[0].kind, 'admitAll');
  assert.equal(res1[0].count, 3);

  const admitAllSpace = makeElement({ tag: 'BUTTON', text: 'Admit all 4' });
  const panel2 = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Waiting to join' }), admitAllSpace]
  });
  const res2 = matcher.findAdmitActions(makeDocument([panel2]));
  assert.equal(res2.length, 1);
  assert.equal(res2[0].kind, 'admitAll');
  assert.equal(res2[0].count, 4);

  const admitOne = makeElement({ tag: 'BUTTON', text: 'Admit (1)' });
  const panel3 = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), admitOne]
  });
  const res3 = matcher.findAdmitActions(makeDocument([panel3]));
  assert.equal(res3.length, 1);
  assert.equal(res3[0].kind, 'admit');
  assert.equal(res3[0].count, 1);

  // Stray / invalid variants must be rejected
  const strayCount = makeElement({ tag: 'BUTTON', text: 'Admit (1)' });
  const unrelated = makeElement({
    tag: 'DIV',
    children: [makeElement({ tag: 'SPAN', text: 'Unrelated widget' }), strayCount]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([unrelated])).length, 0);

  const zeroCount = makeElement({ tag: 'BUTTON', text: 'Admit all (0)' });
  const zeroDialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Waiting to join' }), zeroCount]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([zeroDialog])).length, 0);

  const nonDigit = makeElement({ tag: 'BUTTON', text: 'Admit notes' });
  const notesDialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), nonDigit]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([notesDialog])).length, 0);

  // Custom non-English label with count suffix still works
  const esPanel = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'BUTTON', text: 'Admitir todos (2)' })]
  });
  const esRes = matcher.findAdmitActions(makeDocument([esPanel]), {
    customLabels: { admitAll: ['Admitir todos'] }
  });
  assert.equal(esRes.length, 1);
  assert.equal(esRes[0].kind, 'admitAll');
  assert.equal(esRes[0].count, 2);
});

test('rejects inert buttons/ancestors and foreground opacity:0 ancestors while allowing background fade-ins', () => {
  const inertBtn = makeElement({ tag: 'BUTTON', text: 'Admit', attrs: { inert: '' } });
  const inertDialog = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    children: [makeElement({ tag: 'SPAN', text: 'Someone wants to join' }), inertBtn]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([inertDialog]), { allowZeroOpacity: true }).length, 0);

  const insideInertAncestor = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog', inert: '' },
    children: [
      makeElement({ tag: 'SPAN', text: 'Someone wants to join' }),
      makeElement({ tag: 'BUTTON', text: 'Admit' })
    ]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([insideInertAncestor]), { allowZeroOpacity: true }).length, 0);

  const opacityAncestor = makeElement({
    tag: 'DIV',
    attrs: { role: 'dialog' },
    style: { opacity: '0' },
    children: [
      makeElement({ tag: 'SPAN', text: 'Someone wants to join' }),
      makeElement({ tag: 'BUTTON', text: 'Admit' })
    ]
  });
  assert.equal(matcher.findAdmitActions(makeDocument([opacityAncestor]), { allowZeroOpacity: false }).length, 0);
  assert.equal(matcher.findAdmitActions(makeDocument([opacityAncestor]), { allowZeroOpacity: true }).length, 1);
});
