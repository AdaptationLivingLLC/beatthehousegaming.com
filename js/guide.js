// ============================================================
// guide.js — Menu sheet + Help guide + first-run walkthrough (BTHG.Guide)
// BTHG Roulette Breaker Web App
//
// 2026-12-26 (Brandon: "things are hidden, functions are hidden, they
// need to be visible and the app's purpose needs to be clear and there
// needs to be instructions for the user").
//
//   BTHG.Guide.openMenu()  — every function in the app, by name, with a
//     one-line description. Opened from the MENU button in the top
//     strip, which is on screen in every layout (including phone
//     landscape, where the tool bar under the table needs a scroll).
//   BTHG.Guide.openHelp()  — what the app is for, how to use it step by
//     step, what every color and badge on the table means, what the
//     BET / HOLD / STOP call means, and what each tool does.
//   BTHG.Guide.firstRun()  — shows the Help guide once per device, the
//     first time the app opens. Reopen any time from HELP.
//
// Every statement in the guide describes behavior that exists in the
// code (thresholds from js/roulette-table.js _updateNumbers, signal
// wording from js/pattern-engine.js entrySignal). If a rule changes
// there, change the sentence here.
//
// Loaded as part of the member-only app bundle (api/app-code.js), after
// roulette-table.js and before app.js.
// ============================================================

(function() {
  const BTHG = window.BTHG || (window.BTHG = {});
  const SEEN_KEY = 'bthg_help_seen_v1';

  function table() {
    return BTHG.App && BTHG.App.getTable ? BTHG.App.getTable() : null;
  }

  // ---- Overlay shell --------------------------------------------
  let openOverlay = null;
  function close() {
    if (openOverlay && openOverlay.parentNode) openOverlay.parentNode.removeChild(openOverlay);
    openOverlay = null;
    document.removeEventListener('keydown', onKey);
  }
  function onKey(e) { if (e.key === 'Escape') close(); }
  function show(className, innerHtml) {
    close();
    const overlay = document.createElement('div');
    overlay.className = 'rt-overlay rt-overlay-visible guide-overlay';
    overlay.innerHTML = `<div class="rt-overlay-content ${className}" role="dialog" aria-modal="true">${innerHtml}</div>`;
    overlay.addEventListener('click', e => {
      if (e.target === overlay) return close();
      let t = e.target;
      while (t && t !== overlay && !(t.dataset && t.dataset.guideAct)) t = t.parentNode;
      if (t && t !== overlay) onAction(t.dataset.guideAct, t.dataset.arg);
    });
    document.body.appendChild(overlay);
    document.addEventListener('keydown', onKey);
    openOverlay = overlay;
    const first = overlay.querySelector('[data-autofocus]');
    if (first && first.focus) first.focus();
    return overlay;
  }

  // ---- Menu -----------------------------------------------------
  // needsTable: only usable once a table is on screen.
  const TOOLS = [
    { group: 'At the table', items: [
      { act: 'tool', arg: 'undo', icon: 'fa-undo', name: 'Undo last spin', text: 'Remove the last number you tapped. Bets and bankroll roll back with it.', needsTable: true },
      { act: 'tool', arg: 'end', icon: 'fa-flag-checkered', name: 'End series', text: 'Finish the current series now and save it to this table\'s history.', needsTable: true },
      { act: 'tool', arg: 'bankroll', icon: 'fa-wallet', name: 'Bankroll and bets', text: 'Set your bankroll, table minimum and maximum, and bet size. See the Trinity betting path.', needsTable: true },
      { act: 'tool', arg: 'insights', icon: 'fa-satellite-dish', name: 'Insights', text: 'Plain-word messages from the analysis engines, with the BET / HOLD / STOP call.', needsTable: true },
    ] },
    { group: 'Read the wheel', items: [
      { act: 'tool', arg: 'calibrate', icon: 'fa-crosshairs', name: 'Calibrate wheel', text: 'Measure ball speed (RPM) and pocket-to-pocket timing for this wheel.', needsTable: true },
      { act: 'tool', arg: 'sector', icon: 'fa-bullseye', name: 'Sector predictor', text: 'Log where the ball is released against the winner to call the landing arc.', needsTable: true },
      { act: 'tool', arg: 'data', icon: 'fa-chart-bar', name: 'Data inspector', text: 'Hot and cold numbers, side bets, session statistics, and every completed series.', needsTable: true },
    ] },
    { group: 'App', items: [
      { act: 'tool', arg: 'settings', icon: 'fa-cog', name: 'Settings', text: 'Casino and table names, bet settings, export or import your data.', needsTable: true },
      { act: 'realtime', icon: 'fa-bolt', name: 'Live / History mode', text: 'LIVE: each tap is a real drop and is timed. HIST: you are entering old numbers, so timing is ignored.' },
      { act: 'theme', icon: 'fa-palette', name: 'Switch theme', text: 'Casino (black and gold), Midnight, or Paper.' },
      { act: 'tables', icon: 'fa-table-cells', name: 'Change table', text: 'Go back to your list of tables to open another one or start a new one.' },
      { act: 'help', icon: 'fa-circle-question', name: 'How to use Roulette Breaker', text: 'What the app does, step by step, and what everything on screen means.' },
      { act: 'link', arg: '/billing.html#manage', icon: 'fa-credit-card', name: 'Membership and billing', text: 'Update your card, see invoices, or cancel.' },
      { act: 'signout', icon: 'fa-right-from-bracket', name: 'Sign out', text: 'Sign out on this device. Your saved tables stay with your account.' },
    ] },
  ];

  // Who is signed in and whether this device's tables are saved to the account.
  function accountLine() {
    const user = BTHG.Account && BTHG.Account.user;
    if (!user) return '';
    const sync = (BTHG.Sync && BTHG.Sync.status) || { state: 'off' };
    const when = sync.lastSync ? new Date(sync.lastSync).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
    const text = {
      ok: 'Tables saved to your account' + (when ? ' at ' + when : ''),
      syncing: 'Saving tables to your account…',
      error: 'Could not reach your account. Tables are safe on this device and will be saved when the connection returns.',
      'other-account': 'This device holds tables from a different account, so they are not being mixed into this one.',
      off: 'Tables are kept on this device.',
    }[sync.state] || '';
    const safe = String(user.email).replace(/[&<>"']/g, '');
    return '<p class="guide-account"><strong>' + safe + '</strong><span>' + text + '</span></p>';
  }

  function openMenu() {
    const hasTable = !!table();
    const html = TOOLS.map(g =>
      `<div class="guide-menu-group"><div class="guide-menu-label">${g.group}</div>` +
      g.items.map(it => {
        const off = it.needsTable && !hasTable;
        return `<button class="guide-menu-item" type="button" data-guide-act="${it.act}"${it.arg ? ` data-arg="${it.arg}"` : ''}${off ? ' disabled' : ''}>` +
          `<i class="fas ${it.icon}"></i>` +
          `<span class="guide-menu-text"><strong>${it.name}</strong><span>${off ? 'Open a table first.' : it.text}</span></span>` +
          '</button>';
      }).join('') + '</div>'
    ).join('');
    show('guide-menu',
      '<div class="guide-head"><h2>Menu</h2>' +
      '<button class="guide-x" type="button" data-guide-act="close" aria-label="Close menu" data-autofocus>Close</button></div>' +
      accountLine() +
      html);
  }

  // ---- Help -----------------------------------------------------
  function openHelp(firstTime) {
    show('guide-help',
      '<div class="guide-head"><h2>How to use Roulette Breaker</h2>' +
      '<button class="guide-x" type="button" data-guide-act="close" aria-label="Close help" data-autofocus>Close</button></div>' +

      '<p class="guide-lead">Roulette Breaker is a tracking and analytics tool for one physical roulette wheel at a time. ' +
      'You tap in every number the wheel lands on. The app keeps count of what has and has not hit, measures how this ' +
      'particular wheel behaves, and reports what it sees in plain words.</p>' +

      '<h3>The five steps</h3>' +
      '<ol class="guide-steps">' +
        '<li><strong>Name the table.</strong> Enter the casino and the table or machine ID. The app keeps a separate history for every table, so use the same name each time you return to that wheel.</li>' +
        '<li><strong>Tap every number as it lands.</strong> Tap the number on the layout the moment the ball settles. Do not skip spins: the tracking only works on an unbroken run.</li>' +
        '<li><strong>Watch the series build.</strong> A series is one full pass through all 38 numbers. The bar under SERIES shows how far along it is.</li>' +
        '<li><strong>Final 8.</strong> When only 8 numbers are still unhit in the series, they are outlined in green and listed in the FINAL 8 bar. This is the closing phase the app is built around.</li>' +
        '<li><strong>Read the call.</strong> The SIGNAL chip at the top shows BET, HOLD or STOP. Open Insights for the reason behind it.</li>' +
      '</ol>' +

      '<h3>What the call means</h3>' +
      '<div class="guide-signals">' +
        '<div class="guide-signal guide-signal-hold"><strong>HOLD</strong><span>Final 8 has not started yet. Keep tapping in spins.</span></div>' +
        '<div class="guide-signal guide-signal-bet"><strong>BET</strong><span>Final 8 is active and the series is still inside the entry window this table\'s history supports.</span></div>' +
        '<div class="guide-signal guide-signal-stop"><strong>STOP</strong><span>Enough of the closing numbers have already hit that the window is likely spent.</span></div>' +
      '</div>' +

      '<h3>Reading a number on the table</h3>' +
      '<ul class="guide-list">' +
        '<li><span class="guide-key guide-key-ago">12</span> <strong>Top left:</strong> how many spins since this number last hit.</li>' +
        '<li><span class="guide-key guide-key-hit">3</span> <strong>Bottom right (green):</strong> how many times it has hit in this series.</li>' +
        '<li><span class="guide-swatch guide-swatch-final"></span> <strong>Green outline:</strong> one of the Final 8.</li>' +
        '<li><span class="guide-swatch guide-swatch-next"></span> <strong>Blue outline:</strong> on deck, the coldest numbers not yet in the Final set.</li>' +
        '<li><span class="guide-swatch guide-swatch-cold13"></span> <strong>Orange outline:</strong> 13 or more spins without a hit.</li>' +
        '<li><span class="guide-swatch guide-swatch-cold20"></span> <strong>Red pulsing outline:</strong> 20 or more spins without a hit.</li>' +
      '</ul>' +
      '<p class="guide-note">The dozens, columns and outside bets carry the same two counters. A blue outline there means that bet is running long without a hit; flashing red and blue means it has run very long.</p>' +

      '<h3>Betting with the app</h3>' +
      '<ul class="guide-list guide-list-plain">' +
        '<li>Open <strong>Bankroll</strong> first and enter your bankroll, the table minimum and maximum, and your bet size.</li>' +
        '<li>When Final 8 activates a betting bar appears. Switch <strong>BET ON</strong> only for spins you are actually betting. While it is off nothing is deducted or counted.</li>' +
        '<li><strong>Trinity</strong> is the bet progression: it raises the bet per number after a miss and resets after a recovering win. BET/NUM shows the current bet for each covered number.</li>' +
        '<li>0 and 00 are always covered during the closing phase.</li>' +
      '</ul>' +

      '<h3>The tools</h3>' +
      '<ul class="guide-list guide-list-plain">' +
        '<li><strong>Undo spin</strong> removes the last tap, including any bet on it.</li>' +
        '<li><strong>End series</strong> closes the series early and saves it.</li>' +
        '<li><strong>Calibrate</strong> measures ball speed and pocket timing for this wheel.</li>' +
        '<li><strong>Sector</strong> predicts the landing arc from where the ball is released.</li>' +
        '<li><strong>Data</strong> shows hot and cold numbers, side bets and past series.</li>' +
        '<li><strong>Insights</strong> is the message feed. Filter it by label, dismiss a message, or clear it.</li>' +
        '<li><strong>LIVE / HIST</strong> (top bar): leave it on LIVE at the table. Switch to HIST only when typing in old numbers.</li>' +
        '<li><strong>MENU</strong> (top bar) lists every function in one place.</li>' +
      '</ul>' +

      '<p class="guide-legal">Roulette Breaker is an analytics tool. It does not guarantee any result, and every spin can lose. Only bet what you can afford to lose.</p>' +

      '<div class="guide-foot">' +
        `<button class="btn-gold" type="button" data-guide-act="close">${firstTime ? 'Got it, start tracking' : 'Close'}</button>` +
      '</div>');
    try { localStorage.setItem(SEEN_KEY, '1'); } catch (e) { /* guide just shows again next time */ }
  }

  function firstRun() {
    let seen = false;
    try { seen = localStorage.getItem(SEEN_KEY) === '1'; } catch (e) { seen = true; }
    if (!seen) openHelp(true);
  }

  // ---- Actions --------------------------------------------------
  function onAction(act, arg) {
    if (act === 'close') return close();
    if (act === 'help') return openHelp(false);
    close();
    const t = table();
    if (act === 'tool') { if (t) t.runTool(arg); return; }
    if (act === 'theme') { if (BTHG.UI) BTHG.UI.cycleTheme(); return; }
    if (act === 'realtime') { if (BTHG.UI) BTHG.UI.toggleRealTime(); return; }
    if (act === 'tables') { if (BTHG.App && BTHG.App.showSessionSetup) BTHG.App.showSessionSetup(); return; }
    if (act === 'link') { window.location.href = arg; return; }
    if (act === 'signout') {
      if (BTHG.Auth && BTHG.Auth.signOut) return BTHG.Auth.signOut();
      if (BTHG.Paywall && BTHG.Paywall.signOut) return BTHG.Paywall.signOut();
    }
  }

  // ---- Top-strip buttons ----------------------------------------
  function bindStrip() {
    const menuBtn = document.getElementById('btn-menu');
    if (menuBtn && !menuBtn._guideBound) { menuBtn.addEventListener('click', openMenu); menuBtn._guideBound = true; }
    const helpBtn = document.getElementById('btn-help');
    if (helpBtn && !helpBtn._guideBound) { helpBtn.addEventListener('click', () => openHelp(false)); helpBtn._guideBound = true; }
  }

  BTHG.Guide = { openMenu, openHelp, firstRun, close, bindStrip };

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindStrip);
    else bindStrip();
  }

  window.BTHG = BTHG;
})();
