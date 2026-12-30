// ============================================================
// api/account.js — accounts, sign-in and synced app data
//
// One function for every account action (the site stays inside the
// Vercel function limit). The action comes from ?action=...
//
//   GET  me              who is signed in, do they have app access,
//                        which sign-in providers are switched on
//   POST signup          email + password; sends a confirmation link
//   POST verify          the Confirm button on the emailed link's page
//   POST login           email + password
//   POST logout
//   POST forgot          sends a password reset link
//   POST reset           reset link token + new password
//   GET  oauth-start     begin Google / Apple sign-in (?provider=)
//   POST oauth-callback  provider answer (/auth/<provider>/callback)
//   POST link            attach a membership key to the signed-in account
//   POST sync-pull       synced data newer than a cursor
//   POST sync-push       upload changed records
//   POST hit             page view from js/track.js (site analytics)
//   *    admin-...       admin portal, separate admin sign-in only (lib/admin.js)
//
// The login, signup and reset forms are ordinary HTML forms, so the
// browser's password manager sees a real submission followed by a page
// change. Those answer with a redirect; JSON callers get JSON.
// ============================================================

import { getSql } from '../lib/db.js';
import { enforceRateLimit } from '../lib/ratelimit.js';
import { getClientIp, hashPassword, verifyPassword, validateEmail } from '../lib/security.js';
import { members } from '../lib/member-store.js';
import { memberId } from '../lib/members.js';
import { verifySessionToken, requireAdmin } from '../lib/auth.js';
import { record, recordView } from '../lib/analytics.js';
import {
  getUser, resolveAccess, startSession, endSession, newUserId, linkMembership,
  consumeAuthToken, sendVerifyEmail, sendResetEmail, sendExistingAccountEmail,
  loginBlocked, recordLogin,
} from '../lib/accounts.js';
import { enabledProviders, beginSignIn, completeSignIn } from '../lib/oauth.js';
import { adminAction } from '../lib/admin.js';

const SYNC_STORES = new Set(['spins', 'completed_series', 'calibrations', 'kv', 'machines']);
const MAX_PUSH = 200;
const MAX_RECORD_BYTES = 256 * 1024;
const PULL_PAGE = 500;
const MIN_PASSWORD = 10;
const MAX_PASSWORD = 200;

const wantsJson = (req) => (req.headers['content-type'] || '').includes('application/json');
const field = (req, name) => {
  const value = req.body && typeof req.body === 'object' ? req.body[name] : undefined;
  return typeof value === 'string' ? value : '';
};

function redirect(res, location) {
  res.statusCode = 303;
  res.setHeader('Location', location);
  res.end();
}

/** JSON callers get JSON; form posts get sent to a page. */
function answer(req, res, status, body, location) {
  if (wantsJson(req) || !location) return res.status(status).json(body);
  if (wantsTrial(req) && location.startsWith('/login.html?')) location += '&next=trial';
  return redirect(res, location);
}

// Carry just the trial choice, never an arbitrary return URL.
const wantsTrial = req => field(req, 'next') === 'trial';
const loginPage = (params) => '/login.html?' + new URLSearchParams(params).toString();

/** Browser-sent POSTs must come from this site (the session is a cookie). */
function sameOrigin(req) {
  // Browsers state where a request came from; trust that when present.
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' || site === 'none';
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

const validPassword = (value) => typeof value === 'string' && value.length >= MIN_PASSWORD && value.length <= MAX_PASSWORD;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  const action = String(req.query?.action || '');
  const ip = getClientIp(req);
  try {
    // Admin portal actions (lib/admin.js). These accept ONLY the separate
    // admin sign-in (admin password -> short-lived admin token). No
    // customer account, including the owner's, can reach them.
    if (action.startsWith('admin-')) {
      const admin = await requireAdmin(req, res);
      if (!admin) return;
      return await adminAction(req, res, action);
    }
    if (req.method === 'GET') {
      if (action === 'me') return await me(req, res);
      // Old-style link: send it to the page with the Confirm button.
      if (action === 'verify') return redirect(res, loginPage({ verify: String(req.query?.token || '') }));
      if (action === 'oauth-start') return await oauthStart(req, res, ip);
      return res.status(404).json({ error: 'Unknown action' });
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return res.status(405).json({ error: 'Method Not Allowed' });
    }
    // The provider's answer is a cross-site POST by design; it is
    // protected by the state cookie instead of the origin check.
    if (action === 'oauth-callback') return await oauthCallback(req, res);
    if (!sameOrigin(req)) return res.status(403).json({ error: 'Cross-site request refused' });
    if (action === 'hit') {
      if (enforceRateLimit(req, res, 'hit:' + ip, 90, 60 * 1000)) { await recordView(req); res.statusCode = 204; res.end(); }
      return;
    }
    if (action === 'signup') return await signup(req, res, ip);
    if (action === 'verify') return await verify(req, res);
    if (action === 'login') return await login(req, res, ip);
    if (action === 'logout') { endSession(res); return answer(req, res, 200, { ok: true }, '/login.html'); }
    if (action === 'forgot') return await forgot(req, res, ip);
    if (action === 'reset') return await reset(req, res, ip);
    if (action === 'link') return await link(req, res, ip);
    if (action === 'sync-pull') return await syncPull(req, res);
    if (action === 'sync-push') return await syncPush(req, res);
    return res.status(404).json({ error: 'Unknown action' });
  } catch (error) {
    console.error('[account]', action, error.name);
    return answer(req, res, 503, { error: 'Something went wrong. Try again shortly.' }, loginPage({ msg: 'server_error' }));
  }
}

// ---- Who am I ----

async function me(req, res) {
  const providers = enabledProviders();
  const user = await getUser(req);
  if (!user) return res.status(200).json({ user: null, access: null, providers });
  const access = await resolveAccess(user);
  return res.status(200).json({
    user: { id: user.id, email: user.email, role: access?.role === 'owner' ? 'owner' : user.role, hasPassword: !!user.has_password },
    access,
    providers,
  });
}

// ---- Email + password ----

async function signup(req, res, ip) {
  if (!enforceRateLimit(req, res, 'signup:' + ip, 8, 15 * 60 * 1000)) return;
  const email = validateEmail(field(req, 'email'));
  const password = field(req, 'password');
  if (!email) return answer(req, res, 400, { error: 'Enter a valid email address.' }, loginPage({ mode: 'signup', msg: 'bad_email' }));
  if (!validPassword(password)) {
    return answer(req, res, 400, { error: `Use a password of at least ${MIN_PASSWORD} characters.` }, loginPage({ mode: 'signup', msg: 'weak_password', email }));
  }
  const sql = getSql();
  const existing = await sql`SELECT id, email, email_verified_at FROM users WHERE email = ${email} LIMIT 1`;
  if (existing[0]?.email_verified_at) {
    // Same answer either way, so this form cannot be used to find out
    // who has an account. The owner of the address is told by email.
    await sendExistingAccountEmail(existing[0]);
  } else {
    let user = existing[0];
    if (!user) {
      user = { id: newUserId(), email };
      await sql`INSERT INTO users (id, email) VALUES (${user.id}, ${email}) ON CONFLICT (email) DO NOTHING`;
      user = (await sql`SELECT id, email FROM users WHERE email = ${email} LIMIT 1`)[0];
    }
    await sendVerifyEmail(user, hashPassword(password), wantsTrial(req));
    await record(req, 'event', 'signup');
  }
  return answer(req, res, 200, { ok: true, next: 'check_email' }, loginPage({ msg: 'check_email', email }));
}

async function verify(req, res) {
  const used = await consumeAuthToken(field(req, 'token'), 'verify');
  if (!used) return answer(req, res, 400, { error: 'That link has expired or was already used.' }, loginPage({ msg: 'link_invalid' }));
  const sql = getSql();
  // Activate the password chosen with THIS link. An address that is
  // already confirmed keeps its current password.
  const rows = await sql`
    UPDATE users
       SET password_hash = ${used.payload}, email_verified_at = NOW()
     WHERE id = ${used.userId} AND email_verified_at IS NULL
 RETURNING email`;
  const email = rows[0]?.email || '';
  if (email) await record(req, 'event', 'email_confirmed');
  return answer(req, res, 200, { ok: true }, loginPage(email ? { msg: 'verified', email } : { msg: 'verified' }));
}

async function login(req, res, ip) {
  if (!enforceRateLimit(req, res, 'login:' + ip, 30, 15 * 60 * 1000)) return;
  const email = validateEmail(field(req, 'email'));
  const password = field(req, 'password');
  const fail = (status, error, msg) => answer(req, res, status, { error }, loginPage(email ? { msg, email } : { msg }));
  if (!email || !password || password.length > MAX_PASSWORD) return fail(400, 'Enter your email and password.', 'bad_credentials');
  if (await loginBlocked(ip, email)) return fail(429, 'Too many attempts. Wait 15 minutes, or reset your password.', 'too_many');
  const rows = await getSql()`
    SELECT id, email, role, session_version, password_hash, email_verified_at
      FROM users WHERE email = ${email} LIMIT 1`;
  const user = rows[0];
  // Always run one hash check so a missing account takes as long as a wrong password.
  const stored = user?.password_hash || 'scrypt$16384$8$1$00000000000000000000000000000000$' + '0'.repeat(128);
  const ok = verifyPassword(password, stored) && !!user?.password_hash && !!user.email_verified_at;
  await recordLogin(ip, email, ok);
  if (!ok) return fail(401, 'Wrong email or password. If you just signed up, confirm your email first.', 'bad_credentials');
  await startSession(res, user);
  await record(req, 'event', 'login');
  return answer(req, res, 200, { ok: true }, wantsTrial(req) ? '/billing.html#continue' : '/app.html');
}

async function forgot(req, res, ip) {
  if (!enforceRateLimit(req, res, 'forgot:' + ip, 6, 15 * 60 * 1000)) return;
  const email = validateEmail(field(req, 'email'));
  if (email) {
    const rows = await getSql()`SELECT id, email FROM users WHERE email = ${email} LIMIT 1`;
    if (rows[0]) await sendResetEmail(rows[0]);
  }
  return answer(req, res, 200, { ok: true }, loginPage({ msg: 'reset_sent' }));
}

async function reset(req, res, ip) {
  if (!enforceRateLimit(req, res, 'reset:' + ip, 10, 15 * 60 * 1000)) return;
  const token = field(req, 'token');
  const password = field(req, 'password');
  if (!validPassword(password)) {
    return answer(req, res, 400, { error: `Use a password of at least ${MIN_PASSWORD} characters.` }, loginPage({ reset: token, msg: 'weak_password' }));
  }
  const used = await consumeAuthToken(token, 'reset');
  if (!used) return answer(req, res, 400, { error: 'That link has expired or was already used.' }, loginPage({ msg: 'link_invalid' }));
  // Opening a link sent to the address proves ownership of it, so the
  // address counts as confirmed. Raising session_version signs out
  // every other device.
  const rows = await getSql()`
    UPDATE users
       SET password_hash = ${hashPassword(password)},
           email_verified_at = COALESCE(email_verified_at, NOW()),
           session_version = session_version + 1
     WHERE id = ${used.userId}
 RETURNING id, email, role, session_version`;
  if (!rows[0]) return answer(req, res, 400, { error: 'Account not found.' }, loginPage({ msg: 'link_invalid' }));
  await startSession(res, rows[0]);
  return answer(req, res, 200, { ok: true }, wantsTrial(req) ? '/billing.html#continue' : '/app.html');
}

// ---- Google / Apple ----

async function oauthStart(req, res, ip) {
  if (!enforceRateLimit(req, res, 'oauth:' + ip, 30, 15 * 60 * 1000)) return;
  const url = await beginSignIn(res, String(req.query?.provider || ''));
  if (!url) return redirect(res, loginPage({ msg: 'provider_off' }));
  return redirect(res, url);
}

async function oauthCallback(req, res) {
  const identity = await completeSignIn(req, res, String(req.query?.provider || ''));
  if (!identity) return redirect(res, loginPage({ msg: 'provider_failed' }));
  const sql = getSql();
  const known = await sql`
    SELECT u.id, u.email, u.role, u.session_version
      FROM user_identities i JOIN users u ON u.id = i.user_id
     WHERE i.provider = ${identity.provider} AND i.subject = ${identity.subject} LIMIT 1`;
  let user = known[0];
  if (!user) {
    // First time this Google/Apple account is seen. It may only create
    // or join an account for an address the provider has confirmed.
    const email = validateEmail(identity.email || '');
    if (!email || !identity.emailVerified) return redirect(res, loginPage({ msg: 'provider_unverified' }));
    const existing = await sql`SELECT id, email, role, session_version, email_verified_at FROM users WHERE email = ${email} LIMIT 1`;
    if (existing[0]) {
      user = existing[0];
      if (!user.email_verified_at) {
        // A password sign-up for this address was never confirmed, so
        // nobody has proven they own it until now. Discard whatever
        // password and links that sign-up left behind.
        const cleaned = await sql`
          UPDATE users SET password_hash = NULL, email_verified_at = NOW(), session_version = session_version + 1
           WHERE id = ${user.id} RETURNING id, email, role, session_version`;
        await sql`UPDATE auth_tokens SET used_at = NOW() WHERE user_id = ${user.id} AND used_at IS NULL`;
        user = cleaned[0];
      }
    } else {
      const id = newUserId();
      await sql`INSERT INTO users (id, email, email_verified_at) VALUES (${id}, ${email}, NOW()) ON CONFLICT (email) DO NOTHING`;
      user = (await sql`SELECT id, email, role, session_version FROM users WHERE email = ${email} LIMIT 1`)[0];
    }
    await sql`
      INSERT INTO user_identities (provider, subject, user_id, email)
      VALUES (${identity.provider}, ${identity.subject}, ${user.id}, ${email})
      ON CONFLICT (provider, subject) DO NOTHING`;
  }
  await startSession(res, user);
  await record(req, 'event', 'login');
  return redirect(res, '/app.html');
}

// ---- Attach a membership to the signed-in account ----

async function link(req, res, ip) {
  if (!enforceRateLimit(req, res, 'link:' + ip, 20, 15 * 60 * 1000)) return;
  const user = await getUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in first.' });
  const key = field(req, 'key').trim();
  const session = field(req, 'session');
  let id = null;
  if (/^BTHG-M-[0-9a-f]{40}$/.test(key)) id = memberId(key);
  else if (session) {
    const payload = await verifySessionToken(session);
    if (payload?.role === 'member' && /^member-[a-f0-9]{64}$/.test(payload.jti)) id = payload.jti;
  }
  if (!id) return res.status(400).json({ error: 'That is not a membership key.' });
  if (!(await members.read(id))) return res.status(404).json({ error: 'No membership was found for that key.' });
  await linkMembership(user.id, id);
  return res.status(200).json({ ok: true, access: await resolveAccess(user) });
}

// ---- Synced app data ----

async function syncUser(req, res) {
  const user = await getUser(req);
  if (!user) { res.status(401).json({ error: 'Sign in first.' }); return null; }
  if (!(await resolveAccess(user))) { res.status(403).json({ error: 'Access required' }); return null; }
  return user;
}

async function syncPull(req, res) {
  const user = await syncUser(req, res);
  if (!user) return;
  const since = Number.isSafeInteger(req.body?.since) && req.body.since > 0 ? req.body.since : 0;
  const rows = await getSql()`
    SELECT store, uid, mod, deleted, data, rev
      FROM user_data
     WHERE user_id = ${user.id} AND rev > ${since}
     ORDER BY rev
     LIMIT ${PULL_PAGE}`;
  const records = rows.map(r => ({
    store: r.store, uid: r.uid, mod: Number(r.mod), deleted: !!r.deleted,
    data: typeof r.data === 'string' ? JSON.parse(r.data) : r.data, rev: Number(r.rev),
  }));
  return res.status(200).json({
    records,
    cursor: records.length ? records[records.length - 1].rev : since,
    more: records.length === PULL_PAGE,
  });
}

async function syncPush(req, res) {
  const user = await syncUser(req, res);
  if (!user) return;
  const incoming = Array.isArray(req.body?.records) ? req.body.records : null;
  if (!incoming || incoming.length > MAX_PUSH) return res.status(400).json({ error: `Send at most ${MAX_PUSH} records at a time.` });
  const clean = [];
  for (const r of incoming) {
    if (!r || !SYNC_STORES.has(r.store) || typeof r.uid !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(r.uid) ||
        !Number.isSafeInteger(r.mod) || r.mod <= 0) {
      return res.status(400).json({ error: 'Malformed record.' });
    }
    const deleted = r.deleted === true;
    const data = deleted ? null : r.data;
    if (!deleted && (data === null || typeof data !== 'object')) return res.status(400).json({ error: 'Malformed record.' });
    if (JSON.stringify(data).length > MAX_RECORD_BYTES) return res.status(413).json({ error: 'Record too large.' });
    // A clock set far in the future must not be able to win every later merge.
    const mod = Math.min(r.mod, Date.now() + 5 * 60 * 1000);
    clean.push({ store: r.store, uid: r.uid, mod, deleted, data });
  }
  // One row per record in a batch: if the same record appears twice, keep its newest edit.
  const newest = new Map();
  for (const r of clean) {
    const k = r.store + '/' + r.uid;
    if (!newest.has(k) || newest.get(k).mod < r.mod) newest.set(k, r);
  }
  clean.length = 0;
  clean.push(...newest.values());
  if (clean.length === 0) return res.status(200).json({ ok: true, written: 0 });
  // One statement for the whole batch. The newest edit of a record wins;
  // an older upload never replaces newer data already on the server.
  const written = await getSql()`
    INSERT INTO user_data (user_id, store, uid, mod, deleted, data, rev)
    SELECT ${user.id}, r.store, r.uid, r.mod, r.deleted, r.data, nextval('user_data_rev_seq')
      FROM jsonb_to_recordset(${JSON.stringify(clean)}::jsonb)
           AS r(store text, uid text, mod bigint, deleted boolean, data jsonb)
    ON CONFLICT (user_id, store, uid) DO UPDATE
       SET mod = EXCLUDED.mod, deleted = EXCLUDED.deleted, data = EXCLUDED.data,
           rev = EXCLUDED.rev, updated_at = NOW()
     WHERE user_data.mod < EXCLUDED.mod
 RETURNING uid`;
  return res.status(200).json({ ok: true, written: written.length });
}
