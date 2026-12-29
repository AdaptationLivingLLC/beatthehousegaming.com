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
import { dollars, grantPack, monthlyMinimum } from './ai.js';

const KEY_DURATIONS = new Set([1, 3, 7, 14, 30, 90, 365, 36500]);
const iso = (v) => (v ? new Date(v).toISOString() : null);

export async function adminAction(req, res, action) {
  const sql = getSql();
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  if (req.method === 'GET' && action === 'admin-ai-overview') {
    const [stats] = await sql`SELECT
      (SELECT COUNT(*) FROM ai_credits WHERE source = 'stripe' AND status <> 'refunded') AS sold,
      (SELECT COUNT(*) FROM ai_credits WHERE status = 'active' AND period_start <= NOW() AND period_end > NOW()) AS active,
      (SELECT COALESCE(SUM(gross_cents - tax_cents - fee_cents), 0)
         FROM ai_credits WHERE source = 'stripe' AND status <> 'refunded') AS net,
      (SELECT COUNT(*) FROM ai_credits WHERE source = 'stripe' AND status <> 'refunded'
         AND gross_cents - tax_cents - fee_cents < 10000) AS below_target,
      COALESCE(SUM(cost_micros), 0) AS cost,
      COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days') AS week,
      COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days') AS month,
      COUNT(*) FILTER (WHERE status = 'failed') AS failures FROM ai_runs`;
    const revenue = BigInt(stats.net) * 10000n;
    const minimum = monthlyMinimum();
    return res.status(200).json({ packsSold: Number(stats.sold), revenue: dollars(revenue),
      minimumMonthlyPrice: minimum ? dollars(BigInt(minimum) * 10000n) : null, belowTarget: Number(stats.below_target),
      cost: dollars(stats.cost), margin: dollars(revenue - BigInt(stats.cost)), activePacks: Number(stats.active),
      runs7: Number(stats.week), runs30: Number(stats.month), failures: Number(stats.failures) });
  }

  if (req.method === 'GET' && action === 'admin-ai-users') {
    const rows = await sql`SELECT u.id, u.email,
      COUNT(*) FILTER (WHERE c.source = 'stripe' AND c.status <> 'refunded') AS bought,
      SUM(c.spent_micros) AS spent, SUM(c.tokens_used) AS used,
      SUM(CASE WHEN c.status = 'active' AND c.period_start <= NOW() AND c.period_end > NOW() THEN c.budget_micros - c.spent_micros -
        CASE WHEN c.reserved_at >= NOW() - INTERVAL '2 minutes' THEN c.reserved_micros ELSE 0 END ELSE 0 END) AS money,
      ARRAY_AGG(c.id ORDER BY c.purchased_at, c.id) FILTER (WHERE c.status = 'active'
        AND c.period_start <= NOW() AND c.period_end > NOW()) AS credits,
      (SELECT MAX(created_at) FROM ai_runs WHERE user_id = u.id) AS last_run
      FROM users u JOIN ai_credits c ON c.user_id = u.id GROUP BY u.id ORDER BY u.email`;
    return res.status(200).json({ users: rows.map(r => ({ id: r.id, email: r.email, packsBought: Number(r.bought),
      dollarsUsed: dollars(r.spent), tokensUsed: Number(r.used), dollarsLeft: dollars(r.money),
      lastRun: iso(r.last_run), activeCredits: r.credits || [] })) });
  }

  if (req.method === 'GET' && action === 'admin-ai-runs') {
    const rows = await sql`SELECT u.email, r.prompt_id, r.created_at, r.input_tokens, r.output_tokens, r.cost_micros, r.status
      FROM ai_runs r JOIN users u ON u.id = r.user_id ORDER BY r.created_at DESC, r.id DESC LIMIT 200`;
    return res.status(200).json({ runs: rows.map(r => ({ email: r.email, promptId: r.prompt_id, date: iso(r.created_at),
      inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens), cost: dollars(r.cost_micros), status: r.status })) });
  }

  if (req.method === 'POST' && action === 'admin-ai-grant') {
    const credit = isUserId(body.id) && await grantPack(body.id, null, 'admin');
    if (credit?.duplicate) return res.status(409).json({ error: 'This account already has an upgrade.' });
    if (!credit) return res.status(404).json({ error: 'Unknown account.' });
    return res.status(200).json({ ok: true, creditId: credit.id });
  }

  if (req.method === 'POST' && action === 'admin-ai-void') {
    const rows = await sql`UPDATE ai_credits SET status = 'used_up'
      WHERE id = ${String(body.creditId || '')} AND status = 'active' AND period_start <= NOW() AND period_end > NOW() RETURNING id`;
    if (!rows.length) return res.status(404).json({ error: 'Active allowance not found.' });
    return res.status(200).json({ ok: true });
  }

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

  return res.status(404).json({ error: 'Unknown action' });
}
