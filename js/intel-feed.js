// ============================================================
// intel-feed.js — Live intelligence feed (BTHG.IntelFeed)
// BTHG Roulette Breaker Web App
// Renders PatternEngine / CycleWatch / TimingEngine / CycleLock / Trinity
// alerts into #intel-feed (container markup lives in
// js/roulette-table.js), plus a pinned BET/HOLD/STOP signal banner and
// a compact mirror of that signal as a chip in #status-strip
// (#ss-signal, see app.html).
//
// 2026-12-26 readability rework (Brandon: "the messages from the brain
// of the app need to be easier to see, read, manage"):
//   - ONE CARD PER TOPIC. Engines re-phrase the same finding every spin
//     ("This wheel so far ... (47 re-hit gaps)", then 48, 49 ...). Each
//     of those used to be a brand-new card, so one finding buried the
//     feed under dozens of near-identical lines. A card with a topic now
//     UPDATES IN PLACE and moves to the top, with an "updated xN" count.
//   - Every card carries a plain-word label (CYCLE, OVERDUE, FOLLOWS,
//     TIMING, BETTING, LOCK) and the spin number it fired on.
//   - The user can filter by label, dismiss a card (a dismissed topic
//     stays quiet until the next series), clear everything, and switch
//     text size. Filter and text size persist per device.
//   - On phones the feed used to be unreachable (only the one-word
//     SIGNAL chip showed). Tapping that chip now opens the feed as a
//     full panel (body.feed-drawer-open, styled in css/polish.css).
//
// Public API (unchanged for existing callers):
//   BTHG.IntelFeed.push({kind, message, samples, topic?})
//   BTHG.IntelFeed.setSignal({state, reason})
//   BTHG.IntelFeed.reset()   — clears feed, dedup memory, muted topics
// Added:
//   BTHG.IntelFeed.setSpin(n)      — stamps later cards with a spin number
//   BTHG.IntelFeed.dismiss(id) / clear() / setFilter(kind) / setTextSize(s)
//   BTHG.IntelFeed.openDrawer() / closeDrawer() / toggleDrawer()
//   BTHG.IntelFeed.getState()      — read-only snapshot, used by tests
//
// Kept deliberately independent of any real `document` so the pure
// push/cap/dedup/topic/dismiss logic is testable headlessly via
// tests/_load.mjs.
// ============================================================

(function() {
  const BTHG = window.BTHG || (window.BTHG = {});

  const MAX_ENTRIES = 50;
  const PREFS_KEY = 'bthg_feed_prefs';

  const KIND_ICONS = {
    follower: 'fa-link',
    gap: 'fa-hourglass-half',
    cycle: 'fa-sync-alt',
    timing: 'fa-stopwatch',
    trinity: 'fa-coins',
    'cycle-lock': 'fa-lock',
  };
  const DEFAULT_ICON = 'fa-circle-info';

  // Plain-word label shown on every card and used for the filter chips.
  const KIND_LABELS = {
    follower: 'Follows',
    gap: 'Overdue',
    cycle: 'Cycle',
    timing: 'Timing',
    trinity: 'Betting',
    'cycle-lock': 'Lock',
  };
  // One sentence per label, shown under the filter row when a label is
  // selected, so a user never has to guess what a category means.
  const KIND_HELP = {
    follower: 'Numbers that have tended to land soon after another number on this wheel.',
    gap: 'Numbers that have gone a long time without hitting, compared with their own history.',
    cycle: 'How long this wheel usually takes to repeat numbers and close out a series.',
    timing: 'How many seconds this machine takes between drops, learned from your live taps.',
    trinity: 'Notes about your bet sizing and table limits.',
    'cycle-lock': 'A repeating jump pattern between consecutive winners.',
  };

  const SIGNAL_LABELS = { BET: 'BET', HOLD: 'HOLD', STOP: 'STOP' };
  // What the call means in practice, shown large next to the state.
  const SIGNAL_ACTIONS = {
    BET: 'Entry window is open',
    HOLD: 'Keep tracking, no entry yet',
    STOP: 'Entry window has passed',
  };

  let entries = [];        // newest-first, capped at MAX_ENTRIES
  let seen = new Set();    // dedup keys "kind|message", cleared by reset()
  let muted = new Set();   // "kind|topic" keys the user dismissed this series
  let signal = null;       // { state, reason }
  let currentSpin = null;  // stamped onto cards as they arrive
  let nextId = 1;
  let unread = 0;          // cards added/updated while the drawer is closed (phones)
  function feedOnScreen() {
    if (drawerOpen()) return true;
    if (typeof document === 'undefined' || !document.body || !document.body.classList) return false;
    const c = document.body.classList;
    if (c.contains('feed-hidden')) return false;
    return c.contains('layout-tablet') || c.contains('layout-desktop');
  }

  const prefs = loadPrefs();

  function loadPrefs() {
    const base = { filter: 'all', size: 'm' };
    try {
      if (typeof localStorage === 'undefined') return base;
      const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
      if (raw && typeof raw === 'object') {
        if (typeof raw.filter === 'string') base.filter = raw.filter;
        if (raw.size === 'm' || raw.size === 'l') base.size = raw.size;
      }
    } catch (e) { /* unreadable prefs fall back to defaults */ }
    return base;
  }
  function savePrefs() {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch (e) { /* private mode etc. — prefs just do not persist */ }
  }

  // Which running finding a card belongs to. A producer may pass an
  // explicit `topic`; otherwise the known engine phrasings are mapped
  // here so the engines themselves stay untouched. Anything unrecognized
  // returns null and behaves exactly as before (one card per distinct
  // message).
  function topicOf(alert) {
    if (alert.topic) return String(alert.topic);
    const m = String(alert.message);
    switch (alert.kind) {
      case 'timing': return 'cadence';
      case 'cycle-lock': return 'lock';
      case 'gap': {
        const first = m.match(/^(\S+) has been out /);
        return first ? 'gap-' + first[1] : null;
      }
      case 'trinity':
        return m.indexOf('Trinity needs ') === 0 ? 'cap' : null;
      case 'cycle':
        if (m.indexOf('This wheel so far') === 0 || m.indexOf('Not enough re-hit history') === 0) return 'wheel-stats';
        if (m.indexOf('Rhythm:') === 0) return 'rhythm';
        if (m.indexOf('Dragging:') === 0) return 'dragging';
        if (m.indexOf('Deep drag:') === 0) return 'deep-drag';
        if (m.indexOf('The close is ') === 0) return 'close-position';
        if (m.indexOf('Across ') === 0) return 'close-window';
        return null;
      default: return null;
    }
  }

  // Adds an alert card unless its (kind, message) pair has already been
  // shown since the last reset(). A card with a topic replaces the
  // previous card for that topic instead of stacking under it. Silently
  // ignores malformed input (missing kind/message) rather than throwing —
  // callers pass engine alert objects straight through.
  function push(alert) {
    if (!alert || !alert.kind || !alert.message) return;
    const key = alert.kind + '|' + alert.message;
    if (seen.has(key)) return;
    seen.add(key);

    const topic = topicOf(alert);
    const topicKey = topic ? alert.kind + '|' + topic : null;
    if (topicKey && muted.has(topicKey)) return;

    let updates = 0;
    if (topicKey) {
      const at = entries.findIndex(e => e.topicKey === topicKey);
      if (at !== -1) {
        updates = entries[at].updates + 1;
        entries.splice(at, 1);
      }
    }
    entries.unshift({
      id: nextId++,
      kind: alert.kind,
      message: alert.message,
      samples: alert.samples,
      topicKey,
      updates,
      spin: currentSpin,
      ts: Date.now(),
    });
    if (entries.length > MAX_ENTRIES) entries.length = MAX_ENTRIES;
    // Count only what the user cannot currently see: the feed is on
    // screen all the time on tablet/desktop unless it has been hidden.
    if (!feedOnScreen()) unread++; else unread = 0;
    render();
  }

  // Replaces the pinned BET/HOLD/STOP signal. Defensive defaults (state
  // falls back to HOLD, reason to '') so a malformed entry object still
  // renders something sane instead of "undefined".
  function setSignal(next) {
    signal = { state: (next && next.state) || 'HOLD', reason: (next && next.reason) || '' };
    render();
  }

  function setSpin(n) {
    currentSpin = (typeof n === 'number' && isFinite(n)) ? n : null;
  }

  function reset() {
    entries = [];
    seen = new Set();
    muted = new Set();
    signal = null;
    currentSpin = null;
    unread = 0;
    render();
  }

  // Remove one card. A topic card is also muted until the next reset()
  // so the engine re-phrasing it next spin does not bring it straight
  // back; a one-off card stays gone because its message is still in the
  // dedup memory.
  function dismiss(id) {
    const at = entries.findIndex(e => e.id === id);
    if (at === -1) return;
    if (entries[at].topicKey) muted.add(entries[at].topicKey);
    entries.splice(at, 1);
    render();
  }

  // Clear every card but keep the dedup memory and the signal: the same
  // findings do not immediately refill the feed, new ones still arrive.
  function clear() {
    entries = [];
    unread = 0;
    render();
  }

  function setFilter(kind) {
    prefs.filter = kind || 'all';
    savePrefs();
    render();
  }

  function setTextSize(size) {
    prefs.size = size === 'l' ? 'l' : 'm';
    savePrefs();
    render();
  }

  function getState() {
    return {
      entries: entries.map(e => Object.assign({}, e)),
      signal: signal ? Object.assign({}, signal) : null,
      filter: prefs.filter,
      size: prefs.size,
      unread,
      muted: Array.from(muted),
    };
  }

  // ---- Phone drawer -------------------------------------------------
  function hasDom() {
    return typeof document !== 'undefined' && typeof document.getElementById === 'function';
  }
  function drawerOpen() {
    return hasDom() && document.body && document.body.classList
      && document.body.classList.contains('feed-drawer-open');
  }
  function openDrawer() {
    if (!hasDom() || !document.body) return;
    document.body.classList.add('feed-drawer-open');
    unread = 0;
    render();
  }
  function closeDrawer() {
    if (!hasDom() || !document.body) return;
    document.body.classList.remove('feed-drawer-open');
    render();
  }
  function toggleDrawer() { if (drawerOpen()) closeDrawer(); else openDrawer(); }

  // ---- Render ------------------------------------------------------
  // No-ops headlessly (Node test sandbox, or any context with no real
  // `document`).
  function render() {
    if (!hasDom()) return;
    bindEvents();
    renderFeed();
    renderStatusChip();
  }

  function visibleEntries() {
    if (prefs.filter === 'all') return entries;
    const filtered = entries.filter(e => e.kind === prefs.filter);
    // A saved filter for a label that has no cards right now must never
    // make the feed look empty when it is not.
    return filtered.length || !entries.length ? filtered : entries;
  }

  function renderFeed() {
    const el = document.getElementById('intel-feed');
    if (!el) return;
    if (el.dataset) el.dataset.size = prefs.size;
    const banner = signal ? signalBannerHtml(signal) : '';
    const shown = visibleEntries();
    const newestTs = entries.length ? entries[0].ts : 0;
    const body = shown.length
      ? shown.map(e => cardHtml(e, e.ts === newestTs)).join('')
      : '<div class="intel-feed-empty"><i class="fas fa-satellite-dish"></i><p>' +
        (entries.length
          ? 'No messages under this filter.'
          : 'Insights appear here as you tap in spins. The app reports what it sees on this wheel in plain words.') +
        '</p></div>';
    el.innerHTML = drawerHeaderHtml() + banner + toolbarHtml() + body;
  }

  function renderStatusChip() {
    const chip = document.getElementById('ss-signal');
    if (!chip) return;
    chip.classList.remove('ss-signal-bet', 'ss-signal-hold', 'ss-signal-stop');
    const badge = unread > 0 ? `<span class="ss-chip-badge">${unread > 99 ? '99+' : unread}</span>` : '';
    if (!signal) {
      chip.innerHTML = '<span class="ss-chip-label">SIGNAL</span><span class="ss-chip-value">--</span>' + badge;
      return;
    }
    const label = SIGNAL_LABELS[signal.state] || signal.state;
    chip.innerHTML = `<span class="ss-chip-label">SIGNAL</span><span class="ss-chip-value">${escapeHtml(label)}</span>` + badge;
    chip.classList.add('ss-signal-' + signal.state.toLowerCase());
    chip.title = signal.reason || '';
  }

  // Only visible inside the phone drawer (css/polish.css).
  function drawerHeaderHtml() {
    return '<div class="if-drawer-head">' +
      '<span class="if-drawer-title">Insights</span>' +
      '<button class="if-drawer-close" type="button" data-feed-act="close-drawer" aria-label="Close insights">Close</button>' +
      '</div>';
  }

  function signalBannerHtml(sig) {
    const label = SIGNAL_LABELS[sig.state] || sig.state;
    const action = SIGNAL_ACTIONS[sig.state] || '';
    return `<div class="if-signal-banner if-signal-${sig.state.toLowerCase()}">` +
      `<span class="if-signal-state">${escapeHtml(label)}</span>` +
      '<span class="if-signal-text">' +
        (action ? `<span class="if-signal-action">${escapeHtml(action)}</span>` : '') +
        `<span class="if-signal-reason">${escapeHtml(sig.reason)}</span>` +
      '</span>' +
      // Minimize control ON the banner itself (Brandon, from the floor:
      // the feed block was eating half his iPad screen and the status
      // strip button alone was not discoverable). Click is delegated in
      // bindEvents() so it survives every innerHTML re-render; #ss-signal
      // keeps mirroring the call while hidden; #btn-feed restores.
      `<button class="if-collapse" type="button" title="Hide insights">HIDE</button>` +
      `</div>`;
  }

  function toolbarHtml() {
    if (!entries.length) return '';
    const counts = {};
    entries.forEach(e => { counts[e.kind] = (counts[e.kind] || 0) + 1; });
    const kinds = Object.keys(counts);
    const active = kinds.indexOf(prefs.filter) !== -1 ? prefs.filter : 'all';
    const chip = (kind, text, n) =>
      `<button class="if-filter${active === kind ? ' if-filter-on' : ''}" type="button" data-feed-act="filter" data-kind="${escapeHtml(kind)}" aria-pressed="${active === kind}">` +
      `${escapeHtml(text)}<span class="if-filter-n">${n}</span></button>`;
    const help = active !== 'all' && KIND_HELP[active]
      ? `<p class="if-filter-help">${escapeHtml(KIND_HELP[active])}</p>` : '';
    return '<div class="if-toolbar">' +
      '<div class="if-filters" role="group" aria-label="Filter messages">' +
        chip('all', 'All', entries.length) +
        (kinds.length > 1 ? kinds.map(k => chip(k, KIND_LABELS[k] || k, counts[k])).join('') : '') +
      '</div>' +
      '<div class="if-tools">' +
        `<button class="if-tool" type="button" data-feed-act="size" title="Switch message text size" aria-label="Switch message text size">${prefs.size === 'l' ? 'A-' : 'A+'}</button>` +
        '<button class="if-tool" type="button" data-feed-act="clear" title="Clear all messages">Clear</button>' +
      '</div>' +
      help +
      '</div>';
  }

  function cardHtml(entry, isNewest) {
    const icon = KIND_ICONS[entry.kind] || DEFAULT_ICON;
    const label = KIND_LABELS[entry.kind] || entry.kind;
    const samples = entry.samples != null ? `<span class="if-card-samples" title="Sample size behind this message">n=${escapeHtml(entry.samples)}</span>` : '';
    const spin = entry.spin != null ? `<span class="if-card-spin">Spin ${escapeHtml(entry.spin)}</span>` : '';
    const updates = entry.updates > 0 ? `<span class="if-card-updates" title="This message has refreshed as new spins came in">updated x${entry.updates}</span>` : '';
    return `<div class="if-card" data-kind="${escapeHtml(entry.kind)}"${isNewest ? ' data-new="1"' : ''}>` +
      '<div class="if-card-head">' +
        `<span class="if-card-tag"><i class="fas ${icon} if-card-icon"></i>${escapeHtml(label)}</span>` +
        spin + updates + samples +
        `<span class="if-card-time">${formatTime(entry.ts)}</span>` +
        `<button class="if-card-x" type="button" data-feed-act="dismiss" data-id="${entry.id}" title="Dismiss this message" aria-label="Dismiss this message">&times;</button>` +
      '</div>' +
      `<span class="if-card-message">${escapeHtml(entry.message)}</span>` +
      `</div>`;
  }

  // One-time delegated handlers, bound on the container (and the status
  // chip) so innerHTML re-renders never orphan them.
  let eventsBound = false;
  function bindEvents() {
    if (eventsBound || !hasDom()) return;
    const el = document.getElementById('intel-feed');
    if (!el || typeof el.addEventListener !== 'function') return;
    el.addEventListener('click', e => {
      let t = e.target;
      while (t && t !== el && !(t.dataset && t.dataset.feedAct) && !(t.classList && t.classList.contains('if-collapse'))) t = t.parentNode;
      if (!t || t === el) return;
      if (t.classList && t.classList.contains('if-collapse')) {
        if (drawerOpen()) { closeDrawer(); return; }
        if (BTHG.UI && BTHG.UI.toggleFeed) BTHG.UI.toggleFeed();
        else document.body.classList.add('feed-hidden');
        return;
      }
      const act = t.dataset.feedAct;
      if (act === 'dismiss') dismiss(parseInt(t.dataset.id, 10));
      else if (act === 'clear') clear();
      else if (act === 'filter') setFilter(t.dataset.kind);
      else if (act === 'size') setTextSize(prefs.size === 'l' ? 'm' : 'l');
      else if (act === 'close-drawer') closeDrawer();
    });
    // Phone: the SIGNAL chip is the only piece of the feed on screen, so
    // tapping it opens the full feed. On tablet/desktop the feed is
    // already on screen; tapping the chip re-shows it if it was hidden.
    const chip = document.getElementById('ss-signal');
    if (chip && typeof chip.addEventListener === 'function') {
      chip.setAttribute('role', 'button');
      chip.setAttribute('tabindex', '0');
      const activate = () => {
        const cl = document.body.classList;
        if (cl.contains('layout-phone-land') || cl.contains('layout-phone-port')) toggleDrawer();
        else if (cl.contains('feed-hidden') && BTHG.UI && BTHG.UI.toggleFeed) BTHG.UI.toggleFeed();
      };
      chip.addEventListener('click', activate);
      chip.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); } });
    }
    eventsBound = true;
  }

  function formatTime(ts) {
    try { return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
    catch (e) { return ''; }
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  BTHG.IntelFeed = {
    push, setSignal, reset,
    setSpin, dismiss, clear, setFilter, setTextSize,
    openDrawer, closeDrawer, toggleDrawer, getState,
    KIND_LABELS,
  };

  window.BTHG = BTHG;
})();
