// ============================================================
// lib/admin.js — admin portal actions
//
// Reached through api/account.js (?action=admin-...), which has already
// confirmed the caller holds the separate admin sign-in (never a
// customer login). Nothing here returns a
// password hash, a session, or a full access key that was issued
// earlier (keys are stored only as hashes; a new key is shown once).
// ============================================================

import { createHash } from 'node:crypto';
import { getSql } from './db.js';
import { generateKey } from './keys.js';
import { validateEmail } from './security.js';
import { standingAccess, membershipAccess, isUserId } from './accounts.js';
import { overview, detail } from './analytics.js';

const KEY_DURATIONS = new Set([1, 3, 7, 14, 30, 90, 365, 36500]);
const GAME_STORES = ['spins', 'completed_series', 'calibrations'];
const EXPORT_PAGE = 500;
const EXPORT_BYTES = 3 * 1024 * 1024;
const iso = (v) => (v ? new Date(v).toISOString() : null);

export async function adminAction(req, res, action) {
  const sql = getSql();
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  if (req.method === 'GET' && action === 'admin-overview') {
    const [c] = await sql`
      SELECT (SELECT COUNT(*) FROM users) AS users,
             (SELECT COUNT(*) FROM users WHERE created_at > NOW() - INTERVAL '7 days') AS new_week,
             (SELECT COUNT(*) FROM users WHERE email_verified_at IS NULL) AS unconfirmed,
             (SELECT COUNT(*) FROM users WHERE comp_until > NOW()) AS comp,
             (SELECT COUNT(*) FROM access_keys WHERE revoked_at IS NULL AND expires_at > NOW()) AS live_keys,
             (SELECT COUNT(*) FROM leads) AS leads,
             (SELECT COUNT(*) FROM leads WHERE created_at > NOW() - INTERVAL '7 days') AS leads_week`;
    // Membership state lives with Stripe's projection; count what is current.
    const links = await sql`SELECT DISTINCT member_id FROM user_memberships LIMIT 1000`;
    let trialing = 0, paying = 0;
    for (const l of links) {
      const a = await membershipAccess([l.member_id]);
      if (a?.state === 'trialing') trialing++; else if (a) paying++;
    }
    return res.status(200).json({
      users: Number(c.users), newThisWeek: Number(c.new_week), unconfirmed: Number(c.unconfirmed), comp: Number(c.comp),
      trialing, paying, liveKeys: Number(c.live_keys), leads: Number(c.leads), leadsThisWeek: Number(c.leads_week),
    });
  }

  if (req.method === 'GET' && (action === 'admin-analytics' || action === 'admin-analytics-detail')) {
    const days = Math.min(365, Math.max(1, parseInt(req.query?.days, 10) || 30));
    if (action === 'admin-analytics') return res.status(200).json(await overview(days));
    const report = await detail(String(req.query?.dim || ''), String(req.query?.value || ''), days);
    return report ? res.status(200).json(report) : res.status(400).json({ error: 'Unknown section.' });
  }

  if (req.method === 'GET' && action === 'admin-users') {
    const q = String(req.query?.q || '').trim().toLowerCase().slice(0, 100);
    const like = '%' + q.replace(/[%_\\]/g, m => '\\' + m) + '%';
    const users = await sql`
      SELECT u.id, u.email, u.role, u.created_at, u.last_login_at, u.email_verified_at, u.comp_until, u.comp_note,
             u.password_hash IS NOT NULL AS has_password,
             (SELECT string_agg(i.provider, ',') FROM user_identities i WHERE i.user_id = u.id) AS providers,
             (SELECT COUNT(*) FROM user_data d WHERE d.user_id = u.id AND NOT d.deleted) AS records
        FROM users u
       WHERE (${q} = '' OR u.email LIKE ${like})
       ORDER BY u.created_at DESC
       LIMIT 200`;
    const ids = users.map(u => u.id);
    const links = ids.length ? await sql`SELECT user_id, member_id FROM user_memberships WHERE user_id = ANY(${ids})` : [];
    const byUser = new Map();
    for (const l of links) byUser.set(l.user_id, [...(byUser.get(l.user_id) || []), l.member_id]);
    const out = [];
    for (const u of users) {
      const fixed = standingAccess(u);
      const access = fixed?.role === 'owner' ? fixed : (await membershipAccess(byUser.get(u.id) || [])) || fixed;
      const methods = [u.has_password ? 'password' : null, ...String(u.providers || '').split(',').filter(Boolean)].filter(Boolean);
      out.push({
        id: u.id, email: u.email, created: iso(u.created_at), lastLogin: iso(u.last_login_at),
        confirmed: !!u.email_verified_at, methods, records: Number(u.records),
        access: access ? { state: access.state, expiresAt: access.expiresAt, canceling: !!access.canceling } : null,
        compUntil: iso(u.comp_until), compNote: u.comp_note || '', hasMembership: (byUser.get(u.id) || []).length > 0,
      });
    }
    return res.status(200).json({ users: out });
  }

  if (req.method === 'POST' && action === 'admin-user') {
    const id = body.id;
    if (!isUserId(id)) return res.status(400).json({ error: 'Unknown account.' });
    let rows;
    if (body.op === 'comp') {
      // days 0 = no end date
      const days = Number(body.days);
      if (!Number.isInteger(days) || days < 0 || days > 3650) return res.status(400).json({ error: 'Choose 0 to 3650 days.' });
      const until = days === 0 ? '2999-12-31T00:00:00Z' : new Date(Date.now() + days * 86400000).toISOString();
      const note = typeof body.note === 'string' ? body.note.replace(/[\x00-\x1f]/g, '').slice(0, 200) : null;
      rows = await sql`UPDATE users SET comp_until = ${until}, comp_note = ${note} WHERE id = ${id} RETURNING id`;
    } else if (body.op === 'uncomp') {
      rows = await sql`UPDATE users SET comp_until = NULL, comp_note = NULL WHERE id = ${id} RETURNING id`;
    } else if (body.op === 'signout') {
      rows = await sql`UPDATE users SET session_version = session_version + 1 WHERE id = ${id} RETURNING id`;
    } else if (body.op === 'confirm') {
      // For someone whose confirmation email never arrived. Only works
      // if they already chose a password through a sign-up link.
      rows = await sql`UPDATE users SET email_verified_at = COALESCE(email_verified_at, NOW()) WHERE id = ${id} RETURNING id`;
    } else {
      return res.status(400).json({ error: 'Unknown action.' });
    }
    if (!rows.length) return res.status(404).json({ error: 'Unknown account.' });
    return res.status(200).json({ ok: true });
  }

  if (req.method === 'GET' && action === 'admin-keys') {
    const keys = await sql`
      SELECT jti, email, duration_days, issued_at, expires_at, used_at, revoked_at, source
        FROM access_keys ORDER BY issued_at DESC LIMIT 200`;
    return res.status(200).json({
      keys: keys.map(k => ({
        jti: k.jti, email: k.email || '', days: Number(k.duration_days), issued: iso(k.issued_at), expires: iso(k.expires_at),
        used: iso(k.used_at), revoked: iso(k.revoked_at), source: k.source,
        status: k.revoked_at ? 'revoked' : new Date(k.expires_at).getTime() < Date.now() ? 'expired' : k.used_at ? 'in use' : 'unused',
      })),
    });
  }

  if (req.method === 'POST' && action === 'admin-key-create') {
    const days = Number(body.days);
    if (!KEY_DURATIONS.has(days)) return res.status(400).json({ error: 'Invalid duration.' });
    const email = body.email ? validateEmail(String(body.email)) : null;
    if (body.email && !email) return res.status(400).json({ error: 'That email address is not valid.' });
    const { key, jti, exp } = generateKey(days);
    await sql`
      INSERT INTO access_keys (jti, key_hash, email, duration_days, expires_at, source)
      VALUES (${jti}, ${createHash('sha256').update(key).digest('hex')}, ${email}, ${days}, ${new Date(exp).toISOString()}, 'admin')`;
    return res.status(200).json({ key, expires: new Date(exp).toISOString() });
  }

  if (req.method === 'POST' && action === 'admin-key-revoke') {
    const jti = typeof body.jti === 'string' ? body.jti.slice(0, 200) : '';
    const rows = await sql`UPDATE access_keys SET revoked_at = COALESCE(revoked_at, NOW()) WHERE jti = ${jti} RETURNING jti`;
    if (!rows.length) return res.status(404).json({ error: 'Unknown key.' });
    return res.status(200).json({ ok: true });
  }

  if (req.method === 'GET' && action === 'admin-leads') {
    const leads = await sql`SELECT id, source, email, name, phone, message, created_at FROM leads ORDER BY created_at DESC LIMIT 200`;
    return res.status(200).json({
      leads: leads.map(l => ({ id: Number(l.id), source: l.source, email: l.email || '', name: l.name || '', phone: l.phone || '', message: l.message || '', created: iso(l.created_at) })),
    });
  }

  // ---- game data: what signed-in players' devices saved to their accounts ----
  // Spins, finished series and calibrations (table user_data). The fields
  // inside each record come from the player's device, so nothing here
  // casts them: they are counted and passed through as text.
  if (req.method === 'GET' && action === 'admin-data') {
    const [t] = await sql`
      SELECT COUNT(*) FILTER (WHERE store = 'spins') AS spins,
             COUNT(*) FILTER (WHERE store = 'completed_series') AS series,
             COUNT(*) FILTER (WHERE store = 'calibrations') AS calibrations,
             COUNT(DISTINCT user_id) AS players,
             COUNT(DISTINCT (user_id, COALESCE(data->>'machineId', 'default'))) AS tables,
             COUNT(*) FILTER (WHERE updated_at > NOW() - INTERVAL '7 days') AS week,
             MAX(updated_at) AS latest
        FROM user_data WHERE NOT deleted AND store = ANY(${GAME_STORES})`;
    const players = await sql`
      SELECT d.user_id, u.email,
             COUNT(*) FILTER (WHERE d.store = 'spins') AS spins,
             COUNT(*) FILTER (WHERE d.store = 'completed_series') AS series,
             COUNT(*) FILTER (WHERE d.store = 'calibrations') AS calibrations,
             COUNT(DISTINCT COALESCE(d.data->>'machineId', 'default')) AS tables,
             MAX(d.updated_at) AS latest
        FROM user_data d JOIN users u ON u.id = d.user_id
       WHERE NOT d.deleted AND d.store = ANY(${GAME_STORES})
       GROUP BY d.user_id, u.email
       ORDER BY MAX(d.updated_at) DESC
       LIMIT 200`;
    return res.status(200).json({
      spins: Number(t.spins), series: Number(t.series), calibrations: Number(t.calibrations),
      players: Number(t.players), tables: Number(t.tables), thisWeek: Number(t.week), latest: iso(t.latest),
      list: players.map(p => ({
        id: p.user_id, email: p.email, spins: Number(p.spins), series: Number(p.series),
        calibrations: Number(p.calibrations), tables: Number(p.tables), latest: iso(p.latest),
      })),
    });
  }

  if (req.method === 'GET' && action === 'admin-data-player') {
    const id = String(req.query?.id || '');
    if (!isUserId(id)) return res.status(400).json({ error: 'Unknown account.' });
    const [u] = await sql`SELECT email FROM users WHERE id = ${id} LIMIT 1`;
    if (!u) return res.status(404).json({ error: 'Unknown account.' });
    const tables = await sql`
      SELECT COALESCE(data->>'machineId', 'default') AS machine,
             COUNT(*) FILTER (WHERE store = 'spins') AS spins,
             COUNT(*) FILTER (WHERE store = 'completed_series') AS series,
             COUNT(*) FILTER (WHERE store = 'calibrations') AS calibrations,
             MAX(NULLIF(NULLIF(data->>'casino', ''), 'Unknown')) AS casino,
             MAX(updated_at) AS latest
        FROM user_data
       WHERE user_id = ${id} AND NOT deleted AND store = ANY(${GAME_STORES})
       GROUP BY 1 ORDER BY MAX(updated_at) DESC LIMIT 200`;
    return res.status(200).json({
      id, email: u.email,
      tables: tables.map(m => ({
        machine: m.machine, casino: m.casino || '', spins: Number(m.spins), series: Number(m.series),
        calibrations: Number(m.calibrations), latest: iso(m.latest),
      })),
    });
  }

  if (req.method === 'GET' && action === 'admin-data-table') {
    const id = String(req.query?.id || '');
    const machine = String(req.query?.machine || '').slice(0, 100);
    if (!isUserId(id) || !machine) return res.status(400).json({ error: 'Unknown table.' });
    const [u] = await sql`SELECT email FROM users WHERE id = ${id} LIMIT 1`;
    if (!u) return res.status(404).json({ error: 'Unknown account.' });
    const mine = (store) => sql`
      SELECT data, updated_at FROM user_data
       WHERE user_id = ${id} AND store = ${store} AND NOT deleted AND COALESCE(data->>'machineId', 'default') = ${machine}
       ORDER BY rev DESC LIMIT ${store === 'spins' ? 2000 : 50}`;
    // The table's saved profile (limits, wheel layout), matched by the name the player gave it.
    const profiles = await sql`
      SELECT data FROM user_data
       WHERE user_id = ${id} AND store = 'machines' AND NOT deleted AND data->>'name' = ${machine}
       ORDER BY mod DESC LIMIT 1`;
    const [casinoRow] = await sql`
      SELECT MAX(NULLIF(NULLIF(data->>'casino', ''), 'Unknown')) AS casino FROM user_data
       WHERE user_id = ${id} AND store = ANY(${GAME_STORES}) AND NOT deleted AND COALESCE(data->>'machineId', 'default') = ${machine}`;
    const [hits, spins, series, calibrations] = await Promise.all([
      sql`SELECT data->>'number' AS number, COUNT(*) AS hits FROM user_data
           WHERE user_id = ${id} AND store = 'spins' AND NOT deleted AND COALESCE(data->>'machineId', 'default') = ${machine}
           GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT 60`,
      mine('spins'), mine('completed_series'), mine('calibrations'),
    ]);
    const obj = (r) => (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) || {};
    const at = (d) => (Number.isFinite(Number(d.timestamp)) ? Number(d.timestamp) : 0);
    const text = (v) => (v == null ? '' : String(v).slice(0, 60));
    const total = hits.reduce((n, r) => n + Number(r.hits), 0);
    return res.status(200).json({
      id, email: u.email, machine, total,
      casino: text(casinoRow?.casino),
      profile: profiles.length ? (p => ({
        casino: text(p.casino), minUnit: text(p.minUnit), maxUnit: text(p.maxUnit), verifiedLayout: p.verifiedLayout === true,
        wheelLayout: Array.isArray(p.wheelLayout) ? p.wheelLayout.slice(0, 40).map(text) : [],
      }))(obj(profiles[0])) : null,
      hits: hits.map(r => ({ number: text(r.number), hits: Number(r.hits) })),
      // newest first; the timestamp is the device's own clock at the spin
      spins: spins.map(obj).sort((a, b) => at(b) - at(a)).map(d => ({ number: text(d.number), at: at(d), realTime: d.realTime !== false })),
      series: series.map(obj).sort((a, b) => at(b) - at(a)).map(d => ({
        at: at(d), endType: text(d.endType), average: text(d.seriesAverage),
        spins: Array.isArray(d.spinHistory) ? d.spinHistory.slice(0, 500).map(text) : [],
      })),
      calibrations: calibrations.map(obj).sort((a, b) => at(b) - at(a)).map(d => {
        const c = d.data && typeof d.data === 'object' ? d.data : {};
        const facts = {};
        for (const k of ['ballRPM', 'wheelRPM', 'kEstimate', 'omega_b0', 'cv', 'condition', 'averageIntervalMs']) if (c[k] != null && typeof c[k] !== 'object') facts[k] = text(c[k]);
        return { at: at(d), type: text(d.type), casino: text(d.casino), facts };
      }),
    });
  }

  // Download: raw records in the order they reached the server, a page at
  // a time (after = the last rev already received). No email addresses:
  // each record carries only the account id.
  if (req.method === 'GET' && action === 'admin-data-export') {
    const store = String(req.query?.store || '');
    if (!GAME_STORES.includes(store) && store !== 'machines') return res.status(400).json({ error: 'Unknown kind of record.' });
    const id = String(req.query?.id || '');
    if (id && !isUserId(id)) return res.status(400).json({ error: 'Unknown account.' });
    const after = /^\d{1,18}$/.test(String(req.query?.after || '')) ? String(req.query.after) : '0';
    const rows = await sql`
      SELECT user_id, uid, data, rev, updated_at FROM user_data
       WHERE store = ${store} AND NOT deleted AND rev > ${after} AND (${id} = '' OR user_id = ${id})
       ORDER BY rev LIMIT ${EXPORT_PAGE}`;
    const records = [];
    let bytes = 0;
    for (const r of rows) {
      const data = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
      bytes += JSON.stringify(data).length;
      if (records.length && bytes > EXPORT_BYTES) break;   // keep each reply well under the host's size limit
      records.push({ account: r.user_id, uid: r.uid, saved: iso(r.updated_at), rev: String(r.rev), ...data });
    }
    return res.status(200).json({
      store, records,
      cursor: records.length ? records[records.length - 1].rev : after,
      more: records.length < rows.length || rows.length === EXPORT_PAGE,
    });
  }

  return res.status(404).json({ error: 'Unknown action' });
}
