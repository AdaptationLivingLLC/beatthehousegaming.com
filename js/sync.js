// ============================================================
// sync.js — keeps this device's saved tables in step with the account
//
// The app stores spins, completed series and calibrations in the
// browser (IndexedDB) and the open session plus settings in
// localStorage. This module copies those to the signed-in account and
// brings down whatever other devices saved, so signing in anywhere
// shows the same history.
//
// Rules it never breaks:
//   - It only ADDS or UPDATES local records from the account, and only
//     removes one when the user removed that same record themselves on
//     another device. It never clears a store.
//   - The newest edit of a record wins; an older copy never replaces it.
//   - The first time a device joins an account, everything on it is
//     copied to a backup database first (bthg_backup).
//   - A device already tied to a different account is left alone.
//   - Any failure leaves local data exactly as it was and is retried.
//
// Each synced record carries three extra fields: uid (its identity
// across devices), mod (when it last changed) and _sig (a fingerprint
// used to notice local edits). The rest of the app ignores them.
// ============================================================
(function() {
  const BTHG = window.BTHG || {};
  const DB_NAME = 'bthg_roulette';
  const STORES = ['spins', 'completed_series', 'calibrations'];
  const KV_KEYS = ['current_session', 'settings'];
  const PUSH_BATCH = 150;
  const PREFIX = 'bthg_sync_';

  let userId = null;
  let running = null;      // promise of the sync in flight
  let timer = null;
  let status = { state: 'off', lastSync: 0, error: null };
  let kvOpen = false;      // true only while the app is still starting

  // ---- small helpers ----
  // Device-wide notes (which account owns this device's original data).
  const device = {
    get(key, fallback) {
      try { const v = localStorage.getItem(PREFIX + key); return v === null ? fallback : JSON.parse(v); } catch (e) { return fallback; }
    },
    set(key, value) { try { localStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch (e) { /* storage full or blocked */ } },
  };
  // Sync bookkeeping for the data space that is open (see storage.js useSpace).
  const space = () => (BTHG.Storage && BTHG.Storage.space) || '';
  const ls = {
    get(key, fallback) { return device.get(key + space(), fallback); },
    set(key, value) { device.set(key + space(), value); },
  };
  const kvName = (key) => 'bthg_' + key + space();
  function newUid() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }
  // Fingerprint of a record's own content (sync fields and the local row id excluded).
  function signature(record) {
    const text = JSON.stringify(content(record));
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
    return text.length + ':' + (h >>> 0).toString(36);
  }
  function content(record) {
    const copy = {};
    for (const key of Object.keys(record)) {
      if (key !== 'id' && key !== 'uid' && key !== 'mod' && key !== '_sig' && key !== '_synced') copy[key] = record[key];
    }
    return copy;
  }

  // Always the app's own connection (js/storage.js). Opening the
  // database any other way could create it without its tables.
  function openDB() {
    return BTHG.Storage.openDB();
  }
  function getAll(db, store) {
    return new Promise((resolve, reject) => {
      const req = db.transaction(store, 'readonly').objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  function write(db, store, work) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      work(tx.objectStore(store));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  // Reads every record of a store and, in the same transaction, gives
  // new records an identity and re-stamps ones edited since last time.
  function stampAll(db, store) {
    return new Promise((resolve, reject) => {
      const rows = [];
      const tx = db.transaction(store, 'readwrite');
      const req = tx.objectStore(store).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const row = cursor.value;
        const sig = signature(row);
        if (!row.uid) {
          row.uid = newUid(); row.mod = row.timestamp || Date.now(); row._sig = sig; row._synced = 0;
          cursor.update(row);
        } else if (row._sig !== sig) {
          row.mod = Date.now(); row._sig = sig;
          cursor.update(row);
        }
        rows.push(row);
        cursor.continue();
      };
      tx.oncomplete = () => resolve(rows);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  async function api(action, body) {
    const res = await fetch('/api/account?action=' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error('sync ' + action + ' ' + res.status);
    return res.json();
  }

  // ---- one-time backup before a device first joins an account ----
  async function backup(db) {
    const snapshot = { takenAt: Date.now(), kv: {} };
    for (const store of STORES) snapshot[store] = db.objectStoreNames.contains(store) ? await getAll(db, store) : [];
    for (const key of KV_KEYS) { try { snapshot.kv[key] = localStorage.getItem(kvName(key)); } catch (e) { /* skip */ } }
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('bthg_backup', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('snapshots', { keyPath: 'takenAt' });
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const tx = req.result.transaction('snapshots', 'readwrite');
        tx.objectStore('snapshots').put(snapshot);
        tx.oncomplete = () => { req.result.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    });
  }

  // ---- deletions the user made on this device ----
  // storage.js deletes rows outright, so the uid of each removed record
  // is noted here first and sent as a "deleted" marker.
  function noteDeleted(store, records) {
    if (!userId) return;
    const list = ls.get('tombs', []);
    const now = Date.now();
    for (const r of records) if (r && r.uid) list.push({ store, uid: r.uid, mod: now });
    ls.set('tombs', list);
  }
  function wrapDeletes() {
    const S = BTHG.Storage;
    if (!S || S._syncWrapped) return;
    S._syncWrapped = true;
    const spinDB = S.SpinDB;
    const lastSpin = spinDB.deleteLastSpin.bind(spinDB);
    spinDB.deleteLastSpin = async function(machineId) {
      const spins = await spinDB.getSpinsByMachine(machineId);
      if (spins.length) noteDeleted('spins', [spins[spins.length - 1]]);
      const result = await lastSpin(machineId);
      schedule(4000);
      return result;
    };
    const clearMachine = spinDB.clearMachine.bind(spinDB);
    spinDB.clearMachine = async function(machineId) {
      noteDeleted('spins', await spinDB.getSpinsByMachine(machineId));
      return clearMachine(machineId);
    };
    const clears = [[spinDB, 'spins', 'getAllSpins'], [S.SeriesDB, 'completed_series', 'getAllSeries'], [S.CalibrationDB, 'calibrations', 'getAllCalibrations']];
    for (const [api_, store, reader] of clears) {
      const original = api_.clearAll.bind(api_);
      api_.clearAll = async function() {
        noteDeleted(store, await api_[reader]());
        return original();
      };
    }
    // New spins, series and calibrations: sync shortly after they are saved.
    for (const [api_, method] of [[spinDB, 'addSpin'], [S.SeriesDB, 'saveSeries'], [S.CalibrationDB, 'saveCalibration']]) {
      const original = api_[method].bind(api_);
      api_[method] = async function(record) {
        const result = await original(record);
        schedule(8000);
        return result;
      };
    }
  }

  // ---- the sync itself ----
  async function runSync(applyKv) {
    const db = await openDB();
    try {
      // 1. Stamp local records and collect the ones the account has not seen.
      const local = {};
      const outgoing = [];
      for (const store of STORES) {
        if (!db.objectStoreNames.contains(store)) { local[store] = new Map(); continue; }
        // Stamping happens inside one transaction, so it can never
        // write a stale copy over a change the app makes at the same time.
        const rows = await stampAll(db, store);
        const byUid = new Map();
        for (const row of rows) {
          byUid.set(row.uid, row);
          if (row._synced !== row.mod) outgoing.push({ store, uid: row.uid, mod: row.mod, deleted: false, data: content(row), _row: row });
        }
        local[store] = byUid;
      }
      // Session + settings (localStorage)
      const kvState = ls.get('kv', {});
      // Apply anything held back from an earlier sync, now that the app is starting.
      if (applyKv && kvOpen) {
        const held = ls.get('kv_held', {});
        for (const key of Object.keys(held)) {
          const known = kvState[key] || { sig: null, mod: 0, synced: 0 };
          if (KV_KEYS.includes(key) && held[key].mod > known.mod) {
            const raw = JSON.stringify(held[key].value);
            try { localStorage.setItem(kvName(key), raw); } catch (e) { continue; }
            kvState[key] = { sig: raw.length + ':' + raw.slice(0, 24) + raw.slice(-24), mod: held[key].mod, synced: held[key].mod };
          }
        }
        ls.set('kv_held', {});
        ls.set('kv', kvState);
      }
      for (const key of KV_KEYS) {
        let raw = null;
        try { raw = localStorage.getItem(kvName(key)); } catch (e) { /* skip */ }
        const known = kvState[key] || { sig: null, mod: 0, synced: 0 };
        const sig = raw === null ? null : raw.length + ':' + raw.slice(0, 24) + raw.slice(-24);
        // First time this device's copy is seen it ranks lowest, so a
        // copy already on the account is not overwritten by a stale one.
        if (raw !== null && sig !== known.sig) { known.mod = known.sig === null ? 1 : Date.now(); known.sig = sig; }
        kvState[key] = known;
        if (raw !== null && known.synced !== known.mod) {
          let value = null;
          try { value = JSON.parse(raw); } catch (e) { continue; }
          outgoing.push({ store: 'kv', uid: key, mod: known.mod, deleted: false, data: { value }, _kv: key });
        }
      }
      // Table profiles (name, casino, limits, wheel layout) are copied up
      // to the account one way. They are never changed on this device by
      // a sync; other devices ignore them.
      const profileState = ls.get('machines', {});
      let profiles = [];
      try { profiles = JSON.parse(localStorage.getItem('bthg_machines')) || []; } catch (e) { profiles = []; }
      for (const profile of Array.isArray(profiles) ? profiles : []) {
        if (!profile || typeof profile.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(profile.id)) continue;
        const raw = JSON.stringify(profile);
        const sig = raw.length + ':' + signature(profile);
        if (profileState[profile.id] === sig) continue;
        outgoing.push({ store: 'machines', uid: profile.id, mod: Date.now(), deleted: false, data: profile, _profile: sig });
      }
      const tombs = ls.get('tombs', []);

      // 2. Download what other devices saved, before uploading, so a
      //    newer copy on the account is seen first.
      let cursor = ls.get('cursor', 0);
      for (let page = 0; page < 200; page++) {
        const pulled = await api('sync-pull', { since: cursor });
        await applyPulled(db, local, pulled.records, kvState, applyKv);
        cursor = pulled.cursor;
        ls.set('cursor', cursor);
        if (!pulled.more) break;
      }

      // 3. Upload local changes and deletions.
      const queue = tombs.map(t => ({ store: t.store, uid: t.uid, mod: t.mod, deleted: true }))
        .concat(outgoing.filter(o => o._kv || o._profile || (local[o.store].get(o.uid) === o._row && o._row.mod === o.mod)));
      for (let i = 0; i < queue.length; i += PUSH_BATCH) {
        const batch = queue.slice(i, i + PUSH_BATCH);
        await api('sync-push', { records: batch.map(r => ({ store: r.store, uid: r.uid, mod: r.mod, deleted: r.deleted, data: r.data })) });
        // Mark exactly what was sent as synced.
        const rowsByStore = {};
        for (const sent of batch) {
          if (sent._row) { sent._row._synced = sent.mod; (rowsByStore[sent.store] = rowsByStore[sent.store] || []).push(sent._row); }
          if (sent._kv) kvState[sent._kv].synced = sent.mod;
          if (sent._profile) profileState[sent.uid] = sent._profile;
        }
        // Re-read each row inside the transaction and mark it only if it
        // is still exactly what was uploaded. A row the app changed
        // during the upload is left for the next pass.
        for (const store of Object.keys(rowsByStore)) {
          await write(db, store, os => {
            for (const row of rowsByStore[store]) {
              const req = os.get(row.id);
              req.onsuccess = () => {
                const current = req.result;
                if (current && current.uid === row.uid && current.mod === row._synced && signature(current) === row._sig) {
                  current._synced = row._synced;
                  os.put(current);
                }
              };
            }
          });
        }
      }
      if (tombs.length) {
        // Drop only the markers that were just sent; keep any added meanwhile.
        const sent = new Set(tombs.map(t => t.store + '/' + t.uid));
        ls.set('tombs', ls.get('tombs', []).filter(t => !sent.has(t.store + '/' + t.uid)));
      }
      ls.set('kv', kvState);
      ls.set('machines', profileState);
    } finally {
      // The connection is shared with the app; it stays open.
    }
  }

  async function applyPulled(db, local, records, kvState, applyKv) {
    const puts = {};
    const removes = {};
    // Oldest first, so spins arriving from another device are inserted in the order they were played.
    const ordered = records.slice().sort((a, b) => ((a.data && a.data.timestamp) || 0) - ((b.data && b.data.timestamp) || 0) || a.rev - b.rev);
    for (const remote of ordered) {
      if (remote.store === 'kv') {
        // The open session and settings are only replaced while the app
        // is starting, never underneath a table that is being played.
        const known = kvState[remote.uid] || { sig: null, mod: 0, synced: 0 };
        if (!(applyKv && kvOpen) && KV_KEYS.includes(remote.uid) && !remote.deleted && remote.mod > known.mod && remote.data && 'value' in remote.data) {
          // Arrived while a table may be open: hold it for the next app start.
          const held = ls.get('kv_held', {});
          if (!held[remote.uid] || held[remote.uid].mod < remote.mod) { held[remote.uid] = { mod: remote.mod, value: remote.data.value }; ls.set('kv_held', held); }
          continue;
        }
        if (applyKv && kvOpen && KV_KEYS.includes(remote.uid) && !remote.deleted && remote.mod > known.mod && remote.data && 'value' in remote.data) {
          const raw = JSON.stringify(remote.data.value);
          try { localStorage.setItem(kvName(remote.uid), raw); } catch (e) { continue; }
          kvState[remote.uid] = { sig: raw.length + ':' + raw.slice(0, 24) + raw.slice(-24), mod: remote.mod, synced: remote.mod };
        }
        continue;
      }
      const map = local[remote.store];
      if (!map || !db.objectStoreNames.contains(remote.store)) continue;
      const mine = map.get(remote.uid);
      if (remote.deleted) {
        if (mine && mine.mod <= remote.mod) { (removes[remote.store] = removes[remote.store] || []).push({ id: mine.id, uid: remote.uid, mod: remote.mod }); map.delete(remote.uid); }
        continue;
      }
      if (mine && mine.mod >= remote.mod) continue;
      const row = Object.assign({}, remote.data, { uid: remote.uid, mod: remote.mod, _synced: remote.mod });
      if (mine) row.id = mine.id;
      row._sig = signature(row);
      (puts[remote.store] = puts[remote.store] || []).push(row);
      map.set(remote.uid, row);
    }
    for (const store of new Set(Object.keys(puts).concat(Object.keys(removes)))) {
      await write(db, store, os => {
        for (const item of removes[store] || []) {
          const req = os.get(item.id);
          req.onsuccess = () => {
            const current = req.result;
            if (current && current.uid === item.uid && current.mod <= item.mod) os.delete(item.id);
          };
        }
        for (const row of puts[store] || []) {
          if (row.id === undefined) { os.add(row); continue; }
          const req = os.get(row.id);
          req.onsuccess = () => {
            const current = req.result;
            // Skip if the app edited this record since it was scanned;
            // that edit gets its own timestamp on the next pass.
            if (current && current.uid === row.uid && current.mod < row.mod && signature(current) === current._sig) os.put(row);
          };
        }
      });
    }
  }

  function sync(applyKv) {
    if (!userId) return Promise.resolve(false);
    if (running) return running;
    status = Object.assign({}, status, { state: 'syncing' });
    running = runSync(!!applyKv)
      .then(() => { status = { state: 'ok', lastSync: Date.now(), error: null }; return true; })
      .catch((error) => { status = Object.assign({}, status, { state: 'error', error: String(error && error.message || error) }); return false; })
      .finally(() => { running = null; });
    return running;
  }
  function schedule(delay) {
    if (!userId) return;
    clearTimeout(timer);
    timer = setTimeout(() => { sync(false); }, delay);
  }

  // One question, asked once per account per device.
  function askToClaim(email, count) {
    return new Promise((resolve) => {
      const box = document.createElement('div');
      box.className = 'sync-ask';
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'true');
      box.innerHTML =
        '<div class="sync-ask-card">' +
        '<h2>Saved tables found on this device</h2>' +
        '<p>This device already holds <strong>' + count + '</strong> saved record' + (count === 1 ? '' : 's') +
        ' from before you signed in. Add them to <strong></strong>?</p>' +
        '<p class="sync-ask-note">Choose Yes if they are yours: they will follow your login to every device. ' +
        'Choose No if someone else used this device: they stay here untouched and your account starts clean.</p>' +
        '<div class="sync-ask-row"><button type="button" class="btn-gold" data-answer="yes">Yes, they are mine</button>' +
        '<button type="button" class="sync-ask-no" data-answer="no">No, keep them separate</button></div></div>';
      box.querySelectorAll('strong')[1].textContent = email;
      box.addEventListener('click', (event) => {
        const answer = event.target.closest('[data-answer]');
        if (!answer) return;
        box.remove();
        resolve(answer.dataset.answer === 'yes');
      });
      document.body.appendChild(box);
      box.querySelector('[data-answer="yes"]').focus();
    });
  }

  /**
   * Called once by launch.js before the app starts. Resolves when the
   * first sync finishes or after six seconds, whichever comes first, so
   * a slow connection never holds the app closed.
   */
  async function start() {
    try {
      const user = BTHG.Account && BTHG.Account.user;
      if (!user || !window.indexedDB || !BTHG.Storage || !BTHG.Storage.openDB) return false;
      // Whose data is this device's original set?
      //  - Already claimed by this account: use it.
      //  - Claimed by someone else, or this account declined it: this
      //    account gets its own separate space on the device.
      //  - Unclaimed with saved tables on it: ask before attaching them
      //    to the account. Unclaimed and empty: just use it.
      const owner = device.get('owner', null);
      const declined = device.get('declined', []);
      let own = owner === user.id;
      if (!owner && !declined.includes(user.id)) {
        BTHG.Storage.useSpace('');
        const db = await openDB();
        let existing = 0;
        for (const store of STORES) if (db.objectStoreNames.contains(store)) existing += (await getAll(db, store)).length;
        if (existing === 0 || await askToClaim(user.email, existing)) {
          await backup(db);
          device.set('owner', user.id);
          own = true;
        } else {
          device.set('declined', declined.concat(user.id));
        }
      }
      BTHG.Storage.useSpace(own ? '' : '__' + user.id);
      userId = user.id;
      wrapDeletes();
      document.addEventListener('visibilitychange', () => { if (document.hidden) sync(false); else schedule(1500); });
      window.addEventListener('online', () => schedule(1000));
      setInterval(() => { if (!document.hidden) sync(false); }, 90000);
      kvOpen = true;
      await Promise.race([sync(true), new Promise(resolve => setTimeout(resolve, 6000))]);
      kvOpen = false;
      return true;
    } catch (error) {
      status = { state: 'error', lastSync: 0, error: String(error && error.message || error) };
      return false;
    }
  }

  BTHG.Sync = {
    start,
    now: () => sync(false),
    get status() { return status; },
  };
  window.BTHG = BTHG;
})();
