// ============================================================
// admin.js — admin portal (admin.html)
//
// Signs in with the admin password only (POST /api/admin/login gives a
// short-lived admin token, kept in this tab's sessionStorage). No
// customer account opens this page. Everything on screen is built with
// DOM nodes and textContent; nothing from the database is inserted as
// HTML.
// ============================================================
(function() {
  'use strict';

  var TOKEN_KEY = 'bthg_admin_token';
  var VERCEL_ANALYTICS = 'https://vercel.com/adaptation-living-llc/beatthehousegaming-com/analytics';
  var SECTIONS = [
    ['overview', 'Overview'], ['traffic', 'Traffic'], ['pages', 'Pages'], ['sources', 'Sources'],
    ['countries', 'Countries'], ['devices', 'Devices'], ['funnel', 'Sign-up funnel'],
    ['members', 'Members'], ['data', 'Game data'], ['keys', 'Access keys'], ['leads', 'Leads']
  ];
  var EVENT_NAMES = {
    signup: 'Started sign-up', email_confirmed: 'Confirmed email', trial_start: 'Went to checkout',
    membership_linked: 'Started trial or membership', login: 'Signed in'
  };
  var cache = {};
  var flash = null;

  // ---- small helpers ----
  function $(id) { return document.getElementById(id); }
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function(k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c == null || c === false) continue;
      (Array.isArray(c) ? c : [c]).forEach(function(n) {
        if (n == null || n === false) return;
        el.appendChild(typeof n === 'object' ? n : document.createTextNode(String(n)));
      });
    }
    return el;
  }
  function fmt(n) { return Number(n || 0).toLocaleString('en-US'); }
  function when(isoText) {
    if (!isoText) return 'Never';
    var d = new Date(isoText);
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) + ', ' +
      d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }
  function dayLabel(day, long) {
    var d = new Date(day + 'T12:00:00Z');
    return d.toLocaleDateString('en-US', long
      ? { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }
      : { month: 'short', day: 'numeric', timeZone: 'UTC' });
  }
  function days() { return Number($('ad-days').value) || 30; }
  function token() { try { return sessionStorage.getItem(TOKEN_KEY); } catch (e) { return null; } }
  function setToken(t) { try { t ? sessionStorage.setItem(TOKEN_KEY, t) : sessionStorage.removeItem(TOKEN_KEY); } catch (e) {} }

  function api(action, params, body) {
    var qs = 'action=' + encodeURIComponent(action);
    Object.keys(params || {}).forEach(function(k) { qs += '&' + k + '=' + encodeURIComponent(params[k]); });
    var init = { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token() }, cache: 'no-store', credentials: 'omit' };
    if (body) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    return fetch('/api/account?' + qs, init).then(function(r) {
      if (r.status === 401 || r.status === 403) { setToken(null); showGate('Your admin session ended. Sign in again.'); throw new Error('signed-out'); }
      return r.json().catch(function() { return {}; }).then(function(data) {
        if (!r.ok) throw new Error(data.error || 'That did not work. Try again.');
        return data;
      });
    });
  }
  function cached(key, load) {
    if (!cache[key]) cache[key] = load().catch(function(e) { delete cache[key]; throw e; });
    return cache[key];
  }
  function analytics() { var d = days(); return cached('an:' + d, function() { return api('admin-analytics', { days: d }); }); }
  function summary() { return cached('ov', function() { return api('admin-overview'); }); }
  function users(q) { return cached('us:' + (q || ''), function() { return api('admin-users', q ? { q: q } : {}); }); }
  function keys() { return cached('ky', function() { return api('admin-keys'); }); }
  function gameData() { return cached('gd', function() { return api('admin-data'); }); }
  function leads() { return cached('ld', function() { return api('admin-leads'); }); }

  // ---- sign-in ----
  function showGate(message) {
    $('ad-shell').hidden = true; $('ad-gate').hidden = false;
    var err = $('ad-login-error'); err.hidden = !message; err.textContent = message || '';
    $('ad-pass').value = '';
  }
  function showShell() { $('ad-gate').hidden = true; $('ad-shell').hidden = false; route(); }

  $('ad-login').addEventListener('submit', function(e) {
    e.preventDefault();
    var btn = $('ad-login-btn'), err = $('ad-login-error');
    btn.disabled = true; err.hidden = true;
    fetch('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'omit', body: JSON.stringify({ password: $('ad-pass').value }) })
      .then(function(r) { return r.json().catch(function() { return {}; }).then(function(d) { return { r: r, d: d }; }); })
      .then(function(x) {
        if (x.r.ok && x.d.token) { setToken(x.d.token); cache = {}; showShell(); return; }
        err.textContent = x.r.status === 429 ? 'Too many tries. Wait 15 minutes and try again.' : x.r.status === 401 ? 'That password is not right.' : 'Sign-in is not available right now.';
        err.hidden = false;
      })
      .catch(function() { err.textContent = 'Could not reach the site. Check the connection.'; err.hidden = false; })
      .then(function() { btn.disabled = false; });
  });
  $('ad-signout').addEventListener('click', function() { setToken(null); cache = {}; showGate(''); });
  $('ad-refresh').addEventListener('click', function() { cache = {}; route(); });
  $('ad-days').addEventListener('change', route);
  window.addEventListener('hashchange', route);

  // ---- routing: #section or #section/kind/value ----
  function go(section, kind, value) {
    var target = '#' + section + (kind ? '/' + kind + '/' + encodeURIComponent(value) : '');
    if (location.hash === target) route(); else location.hash = target;
  }
  function route() {
    if (!token()) return showGate('');
    var parts = location.hash.replace(/^#/, '').split('/');
    var section = SECTIONS.some(function(s) { return s[0] === parts[0]; }) ? parts[0] : 'overview';
    var kind = parts[1] || '', value = parts[2] ? decodeURIComponent(parts.slice(2).join('/')) : '';
    var nav = $('ad-nav'); nav.textContent = '';
    SECTIONS.forEach(function(s) {
      nav.appendChild(h('button', { type: 'button', text: s[1], 'aria-current': s[0] === section ? 'page' : null, onclick: function() { go(s[0]); } }));
    });
    var current = nav.querySelector('[aria-current]');
    if (current && current.scrollIntoView) current.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    var main = $('ad-main'); main.textContent = '';
    if (flash) { main.appendChild(h('p', { class: 'ad-toast' + (flash.err ? ' err' : ''), role: 'status', text: flash.text })); flash = null; }
    var holder = h('div', null, h('p', { class: 'ad-empty', text: 'Loading…' }));
    main.appendChild(holder);
    var stamp = route.stamp = {};
    var view = kind ? DETAILS[kind] : VIEWS[section];
    Promise.resolve().then(function() { return view ? view(value, section) : VIEWS.overview(); }).then(function(nodes) {
      if (route.stamp !== stamp) return;
      holder.textContent = '';
      if (kind) holder.appendChild(h('button', { type: 'button', class: 'ad-btn ad-back', text: '← Back to ' + label(section), onclick: function() { go(section); } }));
      [].concat(nodes).forEach(function(n) { if (n) holder.appendChild(n); });
      window.scrollTo(0, 0);
    }).catch(function(e) {
      if (route.stamp !== stamp || e.message === 'signed-out') return;
      holder.textContent = '';
      holder.appendChild(h('p', { class: 'ad-toast err', text: e.message || 'Could not load this section.' }));
    });
  }
  function label(section) { for (var i = 0; i < SECTIONS.length; i++) if (SECTIONS[i][0] === section) return SECTIONS[i][1]; return 'Overview'; }

  // ---- shared pieces ----
  function head(title, sub, extra) {
    return h('div', { class: 'ad-head' }, h('div', null, h('h2', { text: title }), sub ? h('p', { class: 'ad-sub', text: sub }) : null), extra);
  }
  function card(title, body, action) {
    return h('section', { class: 'ad-card' }, h('h3', null, h('span', { text: title }), action), body);
  }
  function tile(labelText, value, foot, onclick) {
    return h(onclick ? 'button' : 'div', { type: onclick ? 'button' : null, class: 'ad-tile' + (onclick ? '' : ' is-static'), onclick: onclick },
      h('span', { class: 'ad-tile-label', text: labelText }), h('span', { class: 'ad-tile-value', text: value }),
      foot ? h('span', { class: 'ad-tile-foot' }, foot) : null);
  }
  function change(now, before) {
    if (!before) return 'No earlier period to compare';
    var pct = Math.round((now - before) / before * 100);
    return [h('span', { class: pct >= 0 ? 'up' : 'down', text: (pct >= 0 ? '▲ ' : '▼ ') + Math.abs(pct) + '%' }), ' vs the period before'];
  }
  // A ranked list. Each row opens the detail view for that item.
  function ranked(items, section, dim, opts) {
    opts = opts || {};
    if (!items || !items.length) return h('p', { class: 'ad-empty', text: opts.empty || 'Nothing recorded in this period yet.' });
    var max = Math.max.apply(null, items.map(function(i) { return i.n; })) || 1;
    var list = opts.limit ? items.slice(0, opts.limit) : items;
    return h('div', { class: 'ad-rows' }, list.map(function(i) {
      var name = opts.names && opts.names[i.label] || i.label;
      return h(dim ? 'button' : 'div', { type: dim ? 'button' : null, class: 'ad-row' + (dim ? '' : ' is-static'), title: dim ? 'Open details for ' + name : null,
        onclick: dim ? function() { go(section, dim, i.label); } : null },
        h('span', { class: 'ad-row-main', text: name }),
        h('span', { class: 'ad-row-side' }, h('b', { text: fmt(i.n) }), i.visitors != null ? ' views · ' + fmt(i.visitors) + ' visitors' : ''),
        h('span', { class: 'ad-row-bar', style: 'width:' + Math.max(1, Math.round(i.n / max * 100)) + '%' }));
    }));
  }
  function seeAll(section) { return h('button', { type: 'button', class: 'ad-btn', text: 'See all', onclick: function() { go(section); } }); }

  // Daily bars. One measure (page views), so one color; visitors are in
  // the tooltip and the table. Clicking a day opens that day.
  function fillDays(daily, span) {
    var map = {}; daily.forEach(function(d) { map[d.day] = d; });
    var out = [], phoenixNow = Date.now() - 7 * 3600000;
    for (var i = span; i >= 0; i--) {
      var day = new Date(phoenixNow - i * 86400000).toISOString().slice(0, 10);
      out.push(map[day] || { day: day, n: 0, visitors: 0 });
    }
    return out;
  }
  function niceMax(v) {
    if (v <= 4) return 4;
    var p = Math.pow(10, Math.floor(Math.log10(v))), m = v / p;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 4 ? 4 : m <= 5 ? 5 : 10) * p;
  }
  function chart(daily, span, section, unit) {
    var data = fillDays(daily, span), top = niceMax(Math.max.apply(null, data.map(function(d) { return d.n; })));
    unit = unit || 'views';
    var tip = h('div', { class: 'ad-tip', hidden: true });
    var plot = h('div', { class: 'ad-plot' });
    [1, 0.5].forEach(function(f) { plot.appendChild(h('div', { class: 'ad-gridline', style: 'bottom:' + f * 100 + '%' }, h('span', { text: fmt(top * f) }))); });
    var cols = h('div', { class: 'ad-cols' });
    data.forEach(function(d, idx) {
      var text = dayLabel(d.day, true) + ': ' + fmt(d.n) + ' ' + unit + ', ' + fmt(d.visitors) + ' visitors';
      var col = h('button', { type: 'button', class: 'ad-col', 'aria-label': text + '. Open this day.', onclick: function() { go(section, 'day', d.day); } },
        h('i', { style: 'height:' + (d.n ? Math.max(1.5, d.n / top * 100) : 0) + '%' }));
      function show() {
        tip.textContent = '';
        tip.appendChild(h('b', { text: dayLabel(d.day, true) }));
        tip.appendChild(document.createTextNode(fmt(d.n) + ' ' + unit + ' · ' + fmt(d.visitors) + ' visitors'));
        tip.hidden = false;
        var w = wrap.clientWidth, x = plot.offsetLeft + (idx + 0.5) / data.length * plot.clientWidth, half = tip.offsetWidth / 2;
        tip.style.left = Math.min(w - half, Math.max(half, x)) + 'px';
        tip.style.top = (plot.offsetTop + (1 - d.n / top) * plot.clientHeight - 6) + 'px';
      }
      col.addEventListener('pointerenter', show); col.addEventListener('focus', show);
      col.addEventListener('pointerleave', function() { tip.hidden = true; }); col.addEventListener('blur', function() { tip.hidden = true; });
      cols.appendChild(col);
    });
    plot.appendChild(cols);
    var axis = h('div', { class: 'ad-xaxis' }, h('span', { text: dayLabel(data[0].day) }),
      data.length > 8 ? h('span', { text: dayLabel(data[Math.floor(data.length / 2)].day) }) : null, h('span', { text: dayLabel(data[data.length - 1].day) }));
    var wrap = h('div', { class: 'ad-chart' }, plot, axis, tip);
    return wrap;
  }
  function dayTable(daily, span, section) {
    var data = fillDays(daily, span).reverse();
    return h('div', { class: 'ad-rows' }, data.map(function(d) {
      return h('button', { type: 'button', class: 'ad-row', onclick: function() { go(section, 'day', d.day); } },
        h('span', { class: 'ad-row-main', text: dayLabel(d.day, true) }),
        h('span', { class: 'ad-row-side' }, h('b', { text: fmt(d.n) }), ' views · ' + fmt(d.visitors) + ' visitors'));
    }));
  }
  function funnelSteps(a) {
    var count = {}; a.events.forEach(function(e) { count[e.label] = e.n; });
    return [{ label: 'visitors', name: 'Visitors to the site', n: a.visitors, open: 'traffic' }]
      .concat(['signup', 'email_confirmed', 'trial_start', 'membership_linked'].map(function(k) { return { label: k, name: EVENT_NAMES[k], n: count[k] || 0 }; }));
  }
  function funnel(a, section) {
    var steps = funnelSteps(a), max = Math.max(1, steps[0].n, steps[1].n);
    return h('div', { class: 'ad-rows' }, steps.map(function(s, i) {
      var prev = i ? steps[i - 1].n : 0;
      return h('button', { type: 'button', class: 'ad-row', onclick: function() { s.open ? go(s.open) : go(section, 'event', s.label); } },
        h('span', { class: 'ad-row-main' }, s.name, i && prev ? h('small', { text: Math.round(s.n / prev * 100) + '% of the step before' }) : null),
        h('span', { class: 'ad-row-side' }, h('b', { text: fmt(s.n) })),
        h('span', { class: 'ad-row-bar', style: 'width:' + Math.max(1, Math.round(s.n / max * 100)) + '%' }));
    }));
  }
  function accessPill(u) {
    if (!u.confirmed) return h('span', { class: 'ad-pill warn', text: 'Email not confirmed' });
    var a = u.access;
    if (!a) return h('span', { class: 'ad-pill', text: 'No access' });
    var map = { owner: ['Owner', 'gold'], comp: ['Free access', 'gold'], trialing: ['On trial', 'ok'], active: ['Paying', 'ok'] };
    var m = map[a.state] || [a.state, 'ok'];
    return h('span', { class: 'ad-pill ' + m[1], text: m[0] + (a.canceling ? ' (canceling)' : '') });
  }
  function keyPill(k) {
    var cls = { 'in use': 'ok', unused: 'gold', expired: '', revoked: 'err' }[k.status];
    return h('span', { class: 'ad-pill ' + cls, text: k.status.charAt(0).toUpperCase() + k.status.slice(1) });
  }
  function facts(pairs) {
    var dl = h('dl', { class: 'ad-facts' });
    pairs.forEach(function(p) { if (p) { dl.appendChild(h('dt', { text: p[0] })); dl.appendChild(h('dd', null, p[1])); } });
    return dl;
  }
  function act(action, body, done, button) {
    if (button) button.disabled = true;
    return api(action, null, body).then(function(r) {
      cache = {}; if (done) done(r);
    }).catch(function(e) {
      if (e.message === 'signed-out') return;
      if (button) button.disabled = false;
      flash = { err: true, text: e.message }; route();
    });
  }

  // ---- game data: spins, series and calibrations players saved to their accounts ----
  var KINDS = [['spins', 'Spins'], ['completed_series', 'Finished series'], ['calibrations', 'Calibrations'], ['machines', 'Table profiles']];
  function pocket(n) { return String(n) === '37' ? '00' : String(n); }   // the app stores 00 as 37
  function clock(ms) { return ms ? when(new Date(ms).toISOString()) : 'No time saved'; }
  // Fetches every page of one kind of record, then saves it as a file on this device.
  function download(store, id, button, name) {
    var all = [], was = button.textContent;
    button.disabled = true;
    function page(after) {
      var params = { store: store, after: after };
      if (id) params.id = id;
      return api('admin-data-export', params).then(function(r) {
        all = all.concat(r.records);
        button.textContent = 'Getting ' + fmt(all.length) + '…';
        return r.more && r.records.length ? page(r.cursor) : null;
      });
    }
    page('0').then(function() {
      if (!all.length) { button.textContent = 'Nothing to download yet'; return; }
      var url = URL.createObjectURL(new Blob([JSON.stringify(all, null, 1)], { type: 'application/json' }));
      var a = h('a', { href: url, download: 'bthg-' + name + '-' + new Date().toISOString().slice(0, 10) + '.json' });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function() { URL.revokeObjectURL(url); }, 10000);
      button.textContent = 'Saved ' + fmt(all.length) + ' records';
    }).catch(function(e) {
      if (e.message !== 'signed-out') button.textContent = 'Download failed. Try again.';
    }).then(function() { button.disabled = false; setTimeout(function() { button.textContent = was; }, 4000); });
  }
  function downloads(id, tag) {
    return h('div', { class: 'ad-actions' }, KINDS.map(function(k) {
      return h('button', { type: 'button', class: 'ad-btn', text: 'Download ' + k[1].toLowerCase(), onclick: function(e) {
        download(k[0], id, e.currentTarget, (tag ? tag + '-' : '') + k[0].replace('completed_', ''));
      } });
    }));
  }
  function table(headers, rows) {
    return h('div', { class: 'ad-table-wrap' }, h('table', { class: 'ad-table' },
      h('thead', null, h('tr', null, headers.map(function(t) { return h('th', { text: t }); }))),
      h('tbody', null, rows.map(function(r) { return h('tr', null, r.map(function(c) { return h('td', null, c); })); }))));
  }

  // ---- sections ----
  var VIEWS = {
    data: function() {
      return gameData().then(function(d) {
        var rows = d.list.length ? h('div', { class: 'ad-rows' }, d.list.map(function(p) {
          return h('button', { type: 'button', class: 'ad-row', title: 'Open game data for ' + p.email, onclick: function() { go('data', 'player', p.id); } },
            h('span', { class: 'ad-row-main' }, p.email, h('small', { text: fmt(p.tables) + (p.tables === 1 ? ' table' : ' tables') + ' · last saved ' + when(p.latest) })),
            h('span', { class: 'ad-row-side' }, h('b', { text: fmt(p.spins) }), ' spins · ' + fmt(p.series) + ' series · ' + fmt(p.calibrations) + ' calibrations'));
        })) : h('p', { class: 'ad-empty', text: 'No player has saved game data to an account yet.' });
        return [
          head('Game data', 'Spins, finished series and calibrations that signed-in players saved to their accounts. Select a player to open their tables.'),
          h('div', { class: 'ad-tiles' },
            tile('Spins', fmt(d.spins), 'Every number recorded'),
            tile('Finished series', fmt(d.series), 'Full spin sequences'),
            tile('Calibrations', fmt(d.calibrations), 'Wheel and ball timing'),
            tile('Players with data', fmt(d.players), fmt(d.tables) + ' tables between them'),
            tile('Saved in 7 days', fmt(d.thisWeek), d.latest ? 'Latest ' + when(d.latest) : 'Nothing saved yet')),
          card('Download everything', h('div', null, downloads('', 'all'),
            h('p', { class: 'ad-note', text: 'Each file holds every record of that kind from every player, with the account id (no email address), the table id and the time on the player\'s device. The files open in any spreadsheet or analysis tool that reads JSON.' }))),
          card('Players (' + d.list.length + ')', rows),
          h('p', { class: 'ad-note', text: 'Only data from signed-in accounts reaches the server. A table is listed under the name the player typed for it. Casino names and table profiles (limits and wheel layout) are saved from the day this section went live; older spins carry the table name only.' })
        ];
      });
    },
    overview: function() {
      return Promise.all([summary(), analytics()]).then(function(r) {
        var s = r[0], a = r[1];
        return [
          head('Overview', 'Last ' + a.days + ' days for traffic. Member numbers are as of now. Select any number to open it.'),
          h('div', { class: 'ad-tiles' },
            tile('Visitors', fmt(a.visitors), change(a.visitors, a.previousVisitors), function() { go('traffic'); }),
            tile('Page views', fmt(a.views), change(a.views, a.previousViews), function() { go('pages'); }),
            tile('Accounts', fmt(s.users), fmt(s.newThisWeek) + ' new in 7 days', function() { go('members'); }),
            tile('On trial', fmt(s.trialing), 'Free 3 days running', function() { go('members', 'filter', 'trialing'); }),
            tile('Paying', fmt(s.paying), 'Active memberships', function() { go('members', 'filter', 'active'); }),
            tile('Free access', fmt(s.comp), 'Given by you', function() { go('members', 'filter', 'comp'); }),
            tile('Not confirmed', fmt(s.unconfirmed), 'Signed up, never confirmed', function() { go('members', 'filter', 'unconfirmed'); }),
            tile('Live access keys', fmt(s.liveKeys), 'Not expired or revoked', function() { go('keys'); }),
            tile('Leads', fmt(s.leads), fmt(s.leadsThisWeek) + ' new in 7 days', function() { go('leads'); })),
          card('Page views per day', chart(a.daily, a.days, 'traffic'), seeAll('traffic')),
          h('div', { class: 'ad-grid' },
            card('Top pages', ranked(a.pages, 'pages', 'page', { limit: 6 }), seeAll('pages')),
            card('Where visitors come from', ranked(a.referrers, 'sources', 'referrer', { limit: 6 }), seeAll('sources')),
            card('Sign-up funnel', funnel(a, 'funnel'), seeAll('funnel')))
        ];
      });
    },
    traffic: function() {
      return analytics().then(function(a) {
        var showTable = false, body = h('div');
        var toggle = h('button', { type: 'button', class: 'ad-btn', onclick: function() { showTable = !showTable; draw(); } });
        function draw() {
          body.textContent = '';
          body.appendChild(showTable ? dayTable(a.daily, a.days, 'traffic') : chart(a.daily, a.days, 'traffic'));
          toggle.textContent = showTable ? 'Show chart' : 'Show as table';
        }
        draw();
        return [
          head('Traffic', 'Page views and visitors, last ' + a.days + ' days. Select a day to see what happened on it.',
            h('a', { class: 'ad-btn', href: VERCEL_ANALYTICS, target: '_blank', rel: 'noopener noreferrer', text: 'Open Vercel Analytics ↗' })),
          h('div', { class: 'ad-tiles' },
            tile('Visitors', fmt(a.visitors), change(a.visitors, a.previousVisitors)),
            tile('Page views', fmt(a.views), change(a.views, a.previousViews)),
            tile('Views per visitor', a.visitors ? (a.views / a.visitors).toFixed(1) : '0', 'Average')),
          card('Page views per day', body, toggle),
          h('p', { class: 'ad-note', text: 'Counted by the site itself starting the day this portal went live: no cookies, and visitors are counted per day. Days are Arizona time. Vercel Analytics keeps its own separate count.' })
        ];
      });
    },
    pages: function() {
      return analytics().then(function(a) { return [head('Pages', 'Every page viewed in the last ' + a.days + ' days. Select a page for its details.'), card('All pages', ranked(a.pages, 'pages', 'page'))]; });
    },
    sources: function() {
      return analytics().then(function(a) {
        return [head('Sources', 'The sites that sent visitors, and tagged links (utm_source), last ' + a.days + ' days.'),
          h('div', { class: 'ad-grid' },
            card('Referring sites', ranked(a.referrers, 'sources', 'referrer')),
            card('Tagged campaigns', ranked(a.sources, 'sources', 'source', { empty: 'No tagged links used yet. Add ?utm_source=name to a link you share and it shows here.' })))];
      });
    },
    countries: function() {
      return analytics().then(function(a) { return [head('Countries', 'Where visitors are, last ' + a.days + ' days.'), card('All countries', ranked(a.countries, 'countries', 'country', { names: countryNames(a.countries) }))]; });
    },
    devices: function() {
      return analytics().then(function(a) {
        return [head('Devices', 'What people use to visit, last ' + a.days + ' days.'),
          h('div', { class: 'ad-grid' }, card('Device type', ranked(a.devices, 'devices', 'device')), card('Browser', ranked(a.browsers, 'devices', 'browser')))];
      });
    },
    funnel: function() {
      return analytics().then(function(a) {
        var logins = a.events.filter(function(e) { return e.label === 'login'; });
        return [head('Sign-up funnel', 'How far visitors get, last ' + a.days + ' days. Select a step to see each time it happened.'),
          card('Visitor to member', funnel(a, 'funnel')),
          card('Returning members', ranked(logins, 'funnel', 'event', { names: EVENT_NAMES, empty: 'No sign-ins recorded in this period yet.' }))];
      });
    },
    members: function() { return membersView(''); },
    keys: function() {
      return keys().then(function(r) {
        var result = h('div');
        var daysSel = h('select', { id: 'ad-key-days' }, [[1, '1 day'], [3, '3 days'], [7, '7 days'], [14, '14 days'], [30, '30 days'], [90, '90 days'], [365, '1 year'], [36500, 'Lifetime']].map(function(o) {
          return h('option', { value: o[0], selected: o[0] === 30, text: o[1] });
        }));
        var email = h('input', { id: 'ad-key-email', type: 'email', placeholder: 'Optional', autocomplete: 'off' });
        var form = h('form', { class: 'ad-form', onsubmit: function(e) {
          e.preventDefault();
          var btn = form.querySelector('button'); btn.disabled = true;
          api('admin-key-create', null, { days: Number(daysSel.value), email: email.value.trim() || undefined }).then(function(out) {
            cache = {}; result.textContent = '';
            var copy = h('button', { type: 'button', class: 'ad-btn', text: 'Copy key', onclick: function() {
              navigator.clipboard.writeText(out.key).then(function() { copy.textContent = 'Copied'; }, function() { copy.textContent = 'Select the key and copy it'; });
            } });
            result.appendChild(h('div', { class: 'ad-keybox' }, h('strong', { text: 'New key. Copy it now; it is not shown again.' }), h('code', { text: out.key }),
              h('p', { class: 'ad-sub', text: 'Works until ' + when(out.expires) + '.' }), h('div', { class: 'ad-actions' }, copy,
                h('button', { type: 'button', class: 'ad-btn', text: 'Done', onclick: route }))));
          }).catch(function(e2) { if (e2.message !== 'signed-out') { result.textContent = ''; result.appendChild(h('p', { class: 'ad-toast err', text: e2.message })); } })
            .then(function() { btn.disabled = false; });
        } },
          h('div', null, h('label', { for: 'ad-key-days', text: 'Works for' }), daysSel),
          h('div', null, h('label', { for: 'ad-key-email', text: 'Who it is for (email)' }), email),
          h('button', { type: 'submit', class: 'ad-btn ad-btn-primary', text: 'Create access key' }));
        var list = r.keys.length ? h('div', { class: 'ad-rows' }, r.keys.map(function(k) {
          return h('button', { type: 'button', class: 'ad-row', onclick: function() { go('keys', 'key', k.jti); } },
            h('span', { class: 'ad-row-main' }, k.email || 'No email on file', h('small', { text: (k.days >= 36500 ? 'Lifetime' : k.days + ' days') + ' · issued ' + when(k.issued) + ' · ' + k.source })),
            h('span', { class: 'ad-row-side' }, keyPill(k)));
        })) : h('p', { class: 'ad-empty', text: 'No access keys yet.' });
        return [head('Access keys', 'Keys open the app without a paid membership. Select a key to see or revoke it.'),
          card('Create a key', h('div', null, form, result)), card('Latest 200 keys', list)];
      });
    },
    leads: function() {
      return leads().then(function(r) {
        var list = r.leads.length ? h('div', { class: 'ad-rows' }, r.leads.map(function(l) {
          return h('button', { type: 'button', class: 'ad-row', onclick: function() { go('leads', 'lead', l.id); } },
            h('span', { class: 'ad-row-main' }, l.email || l.name || l.phone || 'No contact given', h('small', { text: [l.name, l.source].filter(Boolean).join(' · ') })),
            h('span', { class: 'ad-row-side', text: when(l.created) }));
        })) : h('p', { class: 'ad-empty', text: 'No one has filled in a form on the site yet.' });
        return [head('Leads', 'People who filled in a form on the site. Select one for the full entry.'), card('Latest 200', list)];
      });
    }
  };

  var FILTERS = {
    trialing: ['On trial', function(u) { return u.access && u.access.state === 'trialing'; }],
    active: ['Paying', function(u) { return u.access && u.access.state === 'active'; }],
    comp: ['Free access', function(u) { return !!u.compUntil && new Date(u.compUntil) > new Date(); }],
    unconfirmed: ['Email not confirmed', function(u) { return !u.confirmed; }]
  };
  function membersView(filter, q) {
    return users(q || '').then(function(r) {
      var f = FILTERS[filter];
      var list = f ? r.users.filter(f[1]) : r.users;
      var search = h('input', { type: 'search', id: 'ad-user-q', placeholder: 'Search by email', value: q || '', autocomplete: 'off' });
      var form = h('form', { class: 'ad-form', onsubmit: function(e) {
        e.preventDefault();
        var holder = form.parentNode.parentNode; // re-render in place with the search applied
        membersView(filter, search.value.trim()).then(function(nodes) {
          var host = holder.parentNode; var back = host.querySelector('.ad-back');
          host.textContent = ''; if (back) host.appendChild(back);
          nodes.forEach(function(n) { host.appendChild(n); });
        }).catch(function() {});
      } }, h('div', null, h('label', { for: 'ad-user-q', text: 'Find an account' }), search), h('button', { type: 'submit', class: 'ad-btn', text: 'Search' }));
      var rows = list.length ? h('div', { class: 'ad-rows' }, list.map(function(u) {
        return h('button', { type: 'button', class: 'ad-row', onclick: function() { go('members', 'member', u.id); } },
          h('span', { class: 'ad-row-main' }, u.email, h('small', { text: 'Joined ' + when(u.created) + ' · last sign-in ' + when(u.lastLogin) })),
          h('span', { class: 'ad-row-side' }, accessPill(u)));
      })) : h('p', { class: 'ad-empty', text: q ? 'No account matches that.' : 'No accounts here yet.' });
      return [head(f ? 'Members: ' + f[0] : 'Members', 'Everyone with an account. Select a person to see details or change their access.'),
        h('section', { class: 'ad-card' }, h('div', null, form)),
        card((f ? f[0] : 'Latest accounts') + ' (' + list.length + ')', rows)];
    });
  }
  function countryNames(list) {
    var names = {};
    try { var dn = new Intl.DisplayNames(['en'], { type: 'region' }); list.forEach(function(c) { if (/^[A-Z]{2}$/.test(c.label)) names[c.label] = dn.of(c.label) || c.label; }); } catch (e) {}
    return names;
  }

  // ---- detail views ----
  function analyticsDetail(dim, title) {
    return function(value, section) {
      return api('admin-analytics-detail', { dim: dim, value: value, days: days() }).then(function(d) {
        var shown = dim === 'event' ? (EVENT_NAMES[value] || value) : dim === 'day' ? dayLabel(value, true) : dim === 'country' ? (countryNames([{ label: value }])[value] || value) : value;
        var unit = dim === 'event' ? 'times' : 'views';
        var recent = d.recent.length ? h('div', { class: 'ad-table-wrap' }, h('table', { class: 'ad-table' },
          h('thead', null, h('tr', null, ['When (Arizona)', dim === 'event' ? 'Event' : 'Page', 'Came from', 'Country', 'Device', 'Browser'].map(function(t) { return h('th', { text: t }); }))),
          h('tbody', null, d.recent.map(function(r) {
            return h('tr', null, [r.at, dim === 'event' ? (EVENT_NAMES[r.name] || r.name) : r.name, r.referrer || 'Direct', r.country || '-', r.device || '-', r.browser || '-'].map(function(t) { return h('td', { text: t }); }));
          })))) : h('p', { class: 'ad-empty', text: 'Nothing recorded in this period.' });
        return [
          head(title + ': ' + shown, 'Last ' + d.days + ' days.'),
          h('div', { class: 'ad-tiles' }, tile(dim === 'event' ? 'Times it happened' : 'Page views', fmt(d.total)), tile(dim === 'event' ? 'People' : 'Visitors', fmt(d.visitors))),
          dim === 'day' ? null : card((dim === 'event' ? 'Times' : 'Page views') + ' per day', chart(d.daily, d.days, 'traffic', unit)),
          h('div', { class: 'ad-grid' },
            dim === 'page' || dim === 'event' ? null : card('Pages', ranked(d.pages, 'pages', 'page')),
            dim === 'referrer' || dim === 'event' ? null : card('Came from', ranked(d.referrers, 'sources', 'referrer')),
            dim === 'country' ? null : card('Countries', ranked(d.countries, 'countries', 'country', { names: countryNames(d.countries) })),
            dim === 'device' ? null : card('Devices', ranked(d.devices, 'devices', 'device')),
            dim === 'browser' ? null : card('Browsers', ranked(d.browsers, 'devices', 'browser'))),
          card('Most recent ' + d.recent.length, recent)
        ];
      });
    };
  }
  var DETAILS = {
    player: function(id) {
      return api('admin-data-player', { id: id }).then(function(d) {
        var rows = d.tables.length ? h('div', { class: 'ad-rows' }, d.tables.map(function(m) {
          return h('button', { type: 'button', class: 'ad-row', title: 'Open this table', onclick: function() { go('data', 'table', d.id + '~' + m.machine); } },
            h('span', { class: 'ad-row-main' }, m.machine === 'default' ? 'No table chosen (default)' : 'Table ' + m.machine,
              h('small', { text: (m.casino ? m.casino + ' · ' : '') + 'last saved ' + when(m.latest) })),
            h('span', { class: 'ad-row-side' }, h('b', { text: fmt(m.spins) }), ' spins · ' + fmt(m.series) + ' series · ' + fmt(m.calibrations) + ' calibrations'));
        })) : h('p', { class: 'ad-empty', text: 'This account has not saved any game data.' });
        return [
          head(d.email, 'Game data saved to this account, one row per table.',
            h('button', { type: 'button', class: 'ad-btn', text: 'Open account', onclick: function() { go('members', 'member', d.id); } })),
          card('Tables (' + d.tables.length + ')', rows),
          card('Download this player', downloads(d.id, 'player'))
        ];
      });
    },
    table: function(value) {
      var cut = value.indexOf('~');
      return api('admin-data-table', { id: value.slice(0, cut), machine: value.slice(cut + 1) }).then(function(d) {
        var max = d.hits.length ? d.hits[0].hits : 1;
        var hitRows = d.hits.length ? h('div', { class: 'ad-rows' }, d.hits.map(function(x) {
          return h('div', { class: 'ad-row is-static' },
            h('span', { class: 'ad-row-main', text: 'Number ' + pocket(x.number) }),
            h('span', { class: 'ad-row-side' }, h('b', { text: fmt(x.hits) }), ' hits · ' + (x.hits / d.total * 100).toFixed(1) + '%'),
            h('span', { class: 'ad-row-bar', style: 'width:' + Math.max(1, Math.round(x.hits / max * 100)) + '%' }));
        })) : h('p', { class: 'ad-empty', text: 'No spins saved for this table.' });
        var spins = d.spins.length ? table(['When (this device\'s time zone)', 'Number', 'Entered'], d.spins.slice(0, 300).map(function(x) {
          return [clock(x.at), pocket(x.number), x.realTime ? 'Live' : 'Typed in afterwards'];
        })) : h('p', { class: 'ad-empty', text: 'No spins saved for this table.' });
        var series = d.series.length ? table(['Ended', 'Spins', 'How it ended', 'Numbers in order'], d.series.map(function(x) {
          return [clock(x.at), fmt(x.spins.length), x.endType || '-', x.spins.map(pocket).join(' ')];
        })) : h('p', { class: 'ad-empty', text: 'No finished series saved for this table.' });
        var cals = d.calibrations.length ? table(['When', 'Kind', 'Casino', 'Readings'], d.calibrations.map(function(x) {
          return [clock(x.at), x.type || '-', x.casino || '-', Object.keys(x.facts).map(function(k) { return k + ' ' + x.facts[k]; }).join(' · ') || '-'];
        })) : h('p', { class: 'ad-empty', text: 'No calibrations saved for this table.' });
        var p = d.profile;
        var about = facts([
          ['Casino', d.casino || (p && p.casino) || 'Not saved'],
          p ? ['Table limits', '$' + p.minUnit + ' to $' + p.maxUnit + ' per unit'] : null,
          p ? ['Wheel layout', (p.verifiedLayout ? 'Checked by the player' : 'Standard American layout, not checked') + (p.wheelLayout.length ? ': ' + p.wheelLayout.map(pocket).join(' ') : '')] : ['Table profile', 'Not saved to the account yet']
        ]);
        return [
          head(d.machine === 'default' ? 'No table chosen (default)' : 'Table ' + d.machine, d.email + ' · ' + fmt(d.total) + ' spins saved',
            h('button', { type: 'button', class: 'ad-btn', text: 'All of this player\'s tables', onclick: function() { go('data', 'player', d.id); } })),
          card('About this table', about),
          card('How often each number hit', hitRows),
          card('Latest spins (' + Math.min(300, d.spins.length) + ' of ' + fmt(d.total) + ')', spins),
          card('Finished series (latest ' + d.series.length + ')', series),
          card('Calibrations (latest ' + d.calibrations.length + ')', cals),
          h('p', { class: 'ad-note', text: 'The lists show the most recent records. The downloads on the player page and the Game data page hold everything.' })
        ];
      });
    },
    page: analyticsDetail('page', 'Page'), referrer: analyticsDetail('referrer', 'Source'), source: analyticsDetail('source', 'Campaign'),
    country: analyticsDetail('country', 'Country'), device: analyticsDetail('device', 'Device'), browser: analyticsDetail('browser', 'Browser'),
    event: analyticsDetail('event', 'Step'), day: analyticsDetail('day', 'Day'),
    filter: function(value) { return membersView(value); },
    member: function(id) {
      return users('').then(function(r) {
        var u = r.users.filter(function(x) { return x.id === id; })[0];
        if (!u) return [h('p', { class: 'ad-empty', text: 'That account is not in the latest 200. Search for it by email on the Members page.' })];
        var compOn = u.compUntil && new Date(u.compUntil) > new Date();
        var done = function(text) { return function() { flash = { text: text }; route(); }; };
        var daysSel = h('select', { id: 'ad-comp-days' }, [[7, '7 days'], [30, '30 days'], [90, '90 days'], [365, '1 year'], [0, 'No end date']].map(function(o) { return h('option', { value: o[0], selected: o[0] === 30, text: o[1] }); }));
        var note = h('input', { id: 'ad-comp-note', type: 'text', maxlength: 200, placeholder: 'Optional', value: u.compNote });
        var compForm = h('form', { class: 'ad-form', onsubmit: function(e) {
          e.preventDefault();
          act('admin-user', { id: u.id, op: 'comp', days: Number(daysSel.value), note: note.value }, done('Free access given to ' + u.email + '.'), compForm.querySelector('button'));
        } }, h('div', null, h('label', { for: 'ad-comp-days', text: 'Free access for' }), daysSel), h('div', null, h('label', { for: 'ad-comp-note', text: 'Note to yourself' }), note),
          h('button', { type: 'submit', class: 'ad-btn ad-btn-primary', text: compOn ? 'Change free access' : 'Give free access' }));
        return [
          head(u.email, 'Account details'),
          card('Account', facts([
            ['Status', accessPill(u)],
            u.access && u.access.expiresAt ? ['Access until', new Date(u.access.expiresAt).getFullYear() > 2900 ? 'No end date' : when(u.access.expiresAt)] : null,
            ['Joined', when(u.created)], ['Last sign-in', when(u.lastLogin)],
            ['Email confirmed', u.confirmed ? 'Yes' : 'No'],
            ['Signs in with', u.methods.length ? u.methods.join(', ') : 'Nothing set up yet'],
            ['Paid membership', u.hasMembership ? 'Linked to this account' : 'None linked'],
            ['Saved records', h('button', { type: 'button', class: 'ad-btn', text: fmt(u.records) + ' · open game data', onclick: function() { go('data', 'player', u.id); } })],
            compOn ? ['Free access', (new Date(u.compUntil).getFullYear() > 2900 ? 'No end date' : 'Until ' + when(u.compUntil)) + (u.compNote ? ' · ' + u.compNote : '')] : null
          ])),
          card('Free access', h('div', null, compForm, compOn ? h('div', { class: 'ad-actions' },
            h('button', { type: 'button', class: 'ad-btn ad-btn-danger', text: 'Remove free access', onclick: function(e) {
              if (confirm('Remove free access from ' + u.email + '?')) act('admin-user', { id: u.id, op: 'uncomp' }, done('Free access removed.'), e.currentTarget);
            } })) : null,
            h('p', { class: 'ad-note', text: 'Free access opens the app for this account without a payment. It does not touch any Stripe subscription.' }))),
          card('Other actions', h('div', null, h('div', { class: 'ad-actions' },
            h('button', { type: 'button', class: 'ad-btn', text: 'Sign out on all devices', onclick: function(e) {
              if (confirm('Sign ' + u.email + ' out everywhere? They can sign back in with their password.')) act('admin-user', { id: u.id, op: 'signout' }, done('Signed out on all devices.'), e.currentTarget);
            } }),
            u.confirmed ? null : h('button', { type: 'button', class: 'ad-btn', text: 'Mark email as confirmed', onclick: function(e) {
              if (confirm('Mark ' + u.email + ' as confirmed? Only do this if you know the address is theirs.')) act('admin-user', { id: u.id, op: 'confirm' }, done('Email marked as confirmed.'), e.currentTarget);
            } })),
            h('p', { class: 'ad-note', text: 'Billing changes (refunds, cancelling a subscription) are made in Stripe.' })))
        ];
      });
    },
    key: function(jti) {
      return keys().then(function(r) {
        var k = r.keys.filter(function(x) { return x.jti === jti; })[0];
        if (!k) return [h('p', { class: 'ad-empty', text: 'That key is not in the latest 200.' })];
        return [head('Access key', k.email || 'No email on file'),
          card('Key', h('div', null, facts([
            ['Status', keyPill(k)], ['Length', k.days >= 36500 ? 'Lifetime' : k.days + ' days'], ['Issued', when(k.issued)], ['Expires', k.days >= 36500 ? 'Never' : when(k.expires)],
            ['First used', k.used ? when(k.used) : 'Not used yet'], k.revoked ? ['Revoked', when(k.revoked)] : null, ['Created by', k.source], ['Key ID', k.jti]
          ]), k.revoked ? null : h('div', { class: 'ad-actions' }, h('button', { type: 'button', class: 'ad-btn ad-btn-danger', text: 'Revoke this key', onclick: function(e) {
            if (confirm('Revoke this key? It stops working and this cannot be undone.')) act('admin-key-revoke', { jti: k.jti }, function() { flash = { text: 'Key revoked.' }; route(); }, e.currentTarget);
          } })),
          h('p', { class: 'ad-note', text: 'The key text itself is never stored, so it cannot be shown again.' })))];
      });
    },
    lead: function(id) {
      return leads().then(function(r) {
        var l = r.leads.filter(function(x) { return String(x.id) === String(id); })[0];
        if (!l) return [h('p', { class: 'ad-empty', text: 'That lead is not in the latest 200.' })];
        return [head(l.email || l.name || 'Lead', 'Received ' + when(l.created)),
          card('Entry', facts([['Form', l.source], ['Name', l.name || '-'],
            ['Email', l.email ? h('a', { class: 'ad-link', href: 'mailto:' + l.email, text: l.email }) : '-'],
            ['Phone', l.phone ? h('a', { class: 'ad-link', href: 'tel:' + l.phone.replace(/[^\d+]/g, ''), text: l.phone }) : '-'],
            ['Message', l.message || '-'], ['Received', when(l.created)]]))];
      });
    }
  };

  if (token()) showShell(); else showGate('');
})();
