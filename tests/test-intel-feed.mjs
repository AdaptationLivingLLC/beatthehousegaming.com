// tests/test-intel-feed.mjs — Task 8: Intelligence feed (BTHG.IntelFeed)
//
// Covers the pure push/cap/dedup/setSignal/reset logic behind
// js/intel-feed.js using the same fake-document pattern as
// tests/test-ui-shell.mjs (makeClassList from _load.mjs) — real enough
// DOM stand-ins (innerHTML + classList) for the render() calls to run
// headlessly, without pulling in a real browser DOM.
//
// intel-feed.js is deliberately dependency-free (no utils.js/storage.js
// needed), unlike ui-shell.js, so it loads standalone here.

import assert from 'node:assert/strict';
import { loadBTHG, makeClassList } from './_load.mjs';

function makeFeedEl() {
  return { innerHTML: '', classList: makeClassList() };
}
function makeChipEl() {
  return { innerHTML: '', classList: makeClassList() };
}
function makeDoc(feedEl, chipEl) {
  return {
    getElementById(id) {
      if (id === 'intel-feed') return feedEl;
      if (id === 'ss-signal') return chipEl;
      return null;
    },
  };
}
function countCards(html) {
  return (html.match(/class="if-card"/g) || []).length;
}

// ---- Test 1: push() renders a card (icon, message, n=samples, timestamp) ----
{
  const feedEl = makeFeedEl();
  const chipEl = makeChipEl();
  const BTHG = loadBTHG(['js/intel-feed.js'], { extraGlobals: { document: makeDoc(feedEl, chipEl) } });

  assert.equal(typeof BTHG.IntelFeed, 'object', 'BTHG.IntelFeed must exist');
  assert.equal(typeof BTHG.IntelFeed.push, 'function');
  assert.equal(typeof BTHG.IntelFeed.setSignal, 'function');

  BTHG.IntelFeed.push({ kind: 'follower', message: '17 followed 5 within 3 spins in 6 of 6 times.', samples: 6 });

  assert.equal(countCards(feedEl.innerHTML), 1, 'one card rendered');
  assert.match(feedEl.innerHTML, /fa-link/, 'follower kind renders its mapped icon class');
  assert.match(feedEl.innerHTML, /17 followed 5 within 3 spins in 6 of 6 times\./, 'message text present');
  assert.match(feedEl.innerHTML, /n=6/, 'samples chip present as n=6');
  assert.match(feedEl.innerHTML, /if-card-time/, 'timestamp element present');

  console.log('push renders card (icon/message/samples/timestamp): PASS');
}

// ---- Test 2: dedup — same (kind, message) pushed twice yields one card ----
{
  const feedEl = makeFeedEl();
  const chipEl = makeChipEl();
  const BTHG = loadBTHG(['js/intel-feed.js'], { extraGlobals: { document: makeDoc(feedEl, chipEl) } });

  BTHG.IntelFeed.push({ kind: 'gap', message: '26 has been out 30 spins.', samples: 4 });
  BTHG.IntelFeed.push({ kind: 'gap', message: '26 has been out 30 spins.', samples: 4 });
  assert.equal(countCards(feedEl.innerHTML), 1, 'duplicate (kind, message) is not re-added');

  // Different message for the same kind is NOT a duplicate.
  BTHG.IntelFeed.push({ kind: 'gap', message: '9 has been out 31 spins.', samples: 2 });
  assert.equal(countCards(feedEl.innerHTML), 2, 'distinct message for same kind adds a new card');

  console.log('dedup by (kind, message): PASS');
}

// ---- Test 3: cap at 50 entries, newest-first ----
{
  const feedEl = makeFeedEl();
  const chipEl = makeChipEl();
  const BTHG = loadBTHG(['js/intel-feed.js'], { extraGlobals: { document: makeDoc(feedEl, chipEl) } });

  for (let i = 0; i < 60; i++) {
    BTHG.IntelFeed.push({ kind: 'cycle', message: `cycle alert #${i}`, samples: i });
  }
  assert.equal(countCards(feedEl.innerHTML), 50, 'feed caps at 50 entries');
  // Newest-first: alert #59 (pushed last) should render before (i.e. appear
  // earlier in the HTML string than) alert #10, and the oldest 10 (#0-#9)
  // must have been evicted.
  const idx59 = feedEl.innerHTML.indexOf('cycle alert #59');
  const idx10 = feedEl.innerHTML.indexOf('cycle alert #10');
  assert.ok(idx59 >= 0 && idx10 >= 0 && idx59 < idx10, 'newest entry (#59) renders before older entry (#10)');
  assert.ok(!feedEl.innerHTML.includes('cycle alert #9"') && !feedEl.innerHTML.includes('>cycle alert #9<'), 'oldest entries evicted past the 50 cap');

  console.log('cap at 50 entries, newest-first: PASS');
}

// ---- Test 4: setSignal() renders pinned banner + status-strip badge ----
{
  const feedEl = makeFeedEl();
  const chipEl = makeChipEl();
  const BTHG = loadBTHG(['js/intel-feed.js'], { extraGlobals: { document: makeDoc(feedEl, chipEl) } });

  BTHG.IntelFeed.setSignal({ state: 'BET', reason: 'Inside the historical entry window.' });
  assert.match(feedEl.innerHTML, /if-signal-banner/, 'pinned signal banner rendered in the feed');
  assert.match(feedEl.innerHTML, />BET</, 'banner shows BET state');
  assert.match(feedEl.innerHTML, /Inside the historical entry window\./, 'banner shows reason text');
  assert.match(chipEl.innerHTML, /BET/, 'status-strip badge mirrors the signal state');
  assert.ok(chipEl.classList.contains('ss-signal-bet'), 'status-strip badge gets a state-specific class');

  BTHG.IntelFeed.setSignal({ state: 'STOP', reason: 'Closing window is likely spent.' });
  assert.match(chipEl.innerHTML, /STOP/, 'status-strip badge updates to STOP');
  assert.ok(chipEl.classList.contains('ss-signal-stop'), 'stale ss-signal-bet class is replaced by ss-signal-stop');
  assert.ok(!chipEl.classList.contains('ss-signal-bet'), 'old state class removed');

  console.log('setSignal renders banner + status-strip badge: PASS');
}

// ---- Test 5: reset() clears entries + dedup memory + signal ----
{
  const feedEl = makeFeedEl();
  const chipEl = makeChipEl();
  const BTHG = loadBTHG(['js/intel-feed.js'], { extraGlobals: { document: makeDoc(feedEl, chipEl) } });

  BTHG.IntelFeed.push({ kind: 'follower', message: 'dup message', samples: 5 });
  BTHG.IntelFeed.setSignal({ state: 'HOLD', reason: 'No closing phase yet.' });
  assert.equal(countCards(feedEl.innerHTML), 1);

  BTHG.IntelFeed.reset();
  assert.equal(countCards(feedEl.innerHTML), 0, 'reset clears rendered cards');
  assert.match(feedEl.innerHTML, /intel-feed-empty/, 'reset restores the empty-state placeholder');

  // Dedup memory must also be cleared by reset() — the same (kind,
  // message) that was suppressed as a duplicate pre-reset must be
  // accepted as a fresh card post-reset (this is the "within the
  // current series" scoping the brief calls for).
  BTHG.IntelFeed.push({ kind: 'follower', message: 'dup message', samples: 5 });
  assert.equal(countCards(feedEl.innerHTML), 1, 'post-reset, a previously-seen (kind, message) is accepted again');

  console.log('reset clears entries, dedup memory, and signal: PASS');
}

// ---- Test 6: undo re-analyzes intel feed (Task 8 review fix) ----
//
// _updateIntelFeed() was only ever called from the spin path
// (_onNumberTap), so the pinned signal/badge kept showing the pre-undo
// call indefinitely after an undo. This drives the REAL _onUndo() method
// on RouletteTableUI (js/roulette-table.js), not a re-implementation of
// it, so it actually exercises the fix rather than just asserting intent.
//
// update()/_saveState() are stubbed at the instance level (a normal JS
// pattern: instance properties shadow prototype methods) because they
// walk a real DOM tree this harness doesn't provide; BTHG.Storage.SpinDB
// is stubbed for the same reason. _updateIntelFeed() itself is left as
// the real prototype method but spied via a wrapper, so we're asserting
// the actual call site added to _onUndo, not a mock standing in for it.
{
  const BTHG = loadBTHG(['js/utils.js', 'js/roulette-table.js']);
  BTHG.Storage = { SpinDB: { deleteLastSpin() {} } };
  const RT = BTHG.RouletteTableUI;

  function makeRT(engineOverrides) {
    const engine = Object.assign({ frozen: false, undoLastSpin: () => true }, engineOverrides);
    const container = { querySelector() { return null; } };
    const rt = new RT(container, engine, {}, {}, {});
    rt.update = () => {};
    rt._saveState = () => {};
    let calls = 0;
    const realUpdateIntelFeed = rt._updateIntelFeed.bind(rt);
    rt._updateIntelFeed = () => { calls++; realUpdateIntelFeed(); };
    return { rt, getCalls: () => calls };
  }

  // Case 1: normal undo re-analyzes the intel feed.
  {
    const { rt, getCalls } = makeRT({ undoLastSpin: () => true });
    rt._onUndo();
    assert.equal(getCalls(), 1, '_onUndo must call _updateIntelFeed() after a successful undo');
  }

  // Case 2: frozen board — _onUndo bails out before touching anything.
  {
    const { rt, getCalls } = makeRT({ frozen: true, undoLastSpin: () => true });
    rt._onUndo();
    assert.equal(getCalls(), 0, 'frozen board must not re-analyze on undo (no-op path)');
  }

  // Case 3: undoLastSpin() returns false (nothing to undo) — no re-analysis.
  {
    const { rt, getCalls } = makeRT({ undoLastSpin: () => false });
    rt._onUndo();
    assert.equal(getCalls(), 0, 'a no-op undo (empty history) must not re-analyze the feed');
  }

  console.log('_onUndo() re-analyzes intel feed (signal no longer stale post-undo): PASS');
}

// ---- Test 7: one card per topic — a re-phrased finding updates in place ----
{
  const feedEl = makeFeedEl();
  const BTHG = loadBTHG(['js/intel-feed.js'], { extraGlobals: { document: makeDoc(feedEl, makeChipEl()) } });
  const F = BTHG.IntelFeed;

  F.setSpin(10);
  F.push({ kind: 'cycle', message: 'This wheel so far: half of re-hits come within 24 spins, three quarters within 30, nine in ten within 41 (47 re-hit gaps).', samples: 47 });
  F.push({ kind: 'follower', message: '17 followed 5 within 3 spins in 6 of 6 times.', samples: 6 });
  F.setSpin(11);
  F.push({ kind: 'cycle', message: 'This wheel so far: half of re-hits come within 24 spins, three quarters within 30, nine in ten within 41 (48 re-hit gaps).', samples: 48 });
  F.setSpin(12);
  F.push({ kind: 'cycle', message: 'This wheel so far: half of re-hits come within 25 spins, three quarters within 30, nine in ten within 41 (49 re-hit gaps).', samples: 49 });

  assert.equal(countCards(feedEl.innerHTML), 2, 'three phrasings of one finding are ONE card, plus the follower card');
  assert.match(feedEl.innerHTML, /49 re-hit gaps/, 'the card shows the latest phrasing');
  assert.doesNotMatch(feedEl.innerHTML, /47 re-hit gaps/, 'the stale phrasing is gone');
  assert.match(feedEl.innerHTML, /updated x2/, 'the card reports how many times it refreshed');
  assert.match(feedEl.innerHTML, /Spin 12/, 'the card is stamped with the spin it last fired on');
  assert.ok(feedEl.innerHTML.indexOf('49 re-hit gaps') < feedEl.innerHTML.indexOf('17 followed 5'), 'an updated card moves to the top');

  // Different numbers in drought are different topics, not one card.
  F.push({ kind: 'gap', message: '26 has been out 30 spins with no hit.', samples: 4 });
  F.push({ kind: 'gap', message: '9 has been out 31 spins with no hit.', samples: 2 });
  F.push({ kind: 'gap', message: '26 has been out 31 spins with no hit.', samples: 4 });
  assert.equal(countCards(feedEl.innerHTML), 4, 'one overdue card per number (26 updated in place, 9 separate)');

  console.log('one card per topic, updated in place: PASS');
}

// ---- Test 8: dismiss / clear / filter / text size ----
{
  const feedEl = makeFeedEl();
  feedEl.dataset = {};
  const BTHG = loadBTHG(['js/intel-feed.js'], { extraGlobals: { document: makeDoc(feedEl, makeChipEl()) } });
  const F = BTHG.IntelFeed;

  F.push({ kind: 'timing', message: 'This machine is cycling about every 50 seconds (good, n=8).', samples: 8 });
  F.push({ kind: 'follower', message: 'one-off follower note', samples: 3 });
  const timingId = F.getState().entries.find(e => e.kind === 'timing').id;

  // Dismissing a topic card mutes that topic for the rest of the series.
  F.dismiss(timingId);
  assert.equal(countCards(feedEl.innerHTML), 1, 'dismissed card is removed');
  F.push({ kind: 'timing', message: 'This machine is cycling about every 51 seconds (good, n=9).', samples: 9 });
  assert.equal(countCards(feedEl.innerHTML), 1, 'a dismissed topic stays quiet when the engine re-phrases it');

  // Filter shows only the chosen label and explains it in plain words.
  F.push({ kind: 'gap', message: '4 has been out 40 spins with no hit.', samples: 5 });
  F.setFilter('gap');
  assert.equal(countCards(feedEl.innerHTML), 1, 'filter narrows the visible cards');
  assert.match(feedEl.innerHTML, /gone a long time without hitting/, 'selected filter shows its plain-word explanation');
  F.setFilter('all');
  assert.equal(countCards(feedEl.innerHTML), 2);

  // A saved filter with no matching cards must not blank a non-empty feed.
  F.setFilter('trinity');
  assert.equal(countCards(feedEl.innerHTML), 2, 'filter with no matches falls back to showing everything');
  F.setFilter('all');

  F.setTextSize('l');
  assert.equal(feedEl.dataset.size, 'l', 'text size is applied to the feed container');

  // Clear empties the list but keeps dedup memory and the signal.
  F.setSignal({ state: 'BET', reason: 'Inside the historical entry window.' });
  F.clear();
  assert.equal(countCards(feedEl.innerHTML), 0, 'clear removes every card');
  assert.match(feedEl.innerHTML, /if-signal-banner/, 'clear keeps the pinned signal');
  F.push({ kind: 'follower', message: 'one-off follower note', samples: 3 });
  assert.equal(countCards(feedEl.innerHTML), 0, 'cleared messages do not immediately refill the feed');

  // A new series un-mutes everything.
  F.reset();
  F.push({ kind: 'timing', message: 'This machine is cycling about every 50 seconds (good, n=8).', samples: 8 });
  assert.equal(countCards(feedEl.innerHTML), 1, 'reset() un-mutes dismissed topics');

  console.log('dismiss / clear / filter / text size: PASS');
}

console.log('intel-feed: ALL PASS');
