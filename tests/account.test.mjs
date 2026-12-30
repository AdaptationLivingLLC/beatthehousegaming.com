// Accounts, sign-in sessions, app access, membership linking and data sync.
// Runs the real handlers against an in-process Postgres (PGlite) with the
// real migrations, so nothing here can reach a live database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { setSqlForTests } from '../lib/db.js';

for (const env of ['BTHG_JWT_SECRET', 'BTHG_HMAC_SECRET']) process.env[env] = randomBytes(32).toString('hex');
process.env.BTHG_DEV_SERVER = '1';            // capture mail instead of sending
process.env.BTHG_MEMBER_STORE = 'postgres';
process.env.PUBLIC_SITE_URL = 'https://beatthehousegaming.com';
delete process.env.GOOGLE_CLIENT_ID; delete process.env.APPLE_CLIENT_ID;

const pg = new PGlite();
for (const file of readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()) await pg.exec(readFileSync('migrations/' + file, 'utf8'));
setSqlForTests(async (strings, ...values) => {
  let text = strings[0];
  for (let i = 0; i < values.length; i++) text += '$' + (i + 1) + strings[i + 1];
  return (await pg.query(text, values)).rows;
});
const mail = [];
globalThis.__BTHG_DEV_MAIL__ = (m) => mail.push(m);

const { default: account } = await import('../api/account.js');
const { default: appCode } = await import('../api/app-code.js');
const { members, memberStoreKind } = await import('../lib/member-store.js');
const { memberId, memberKey, entitlement } = await import('../lib/members.js');
const { linkCheckoutToUser } = await import('../lib/accounts.js');

// Minimal request/response pair shaped like Vercel's.
async function call(handler, { method = 'POST', action, body, form, cookie, headers = {}, query = {} } = {}) {
  const res = {
    statusCode: 200, headers: {}, body: undefined,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; return this; }, send(d) { this.body = d; return this; }, end() { return this; },
  };
  const req = {
    method, query: { ...(action ? { action } : {}), ...query },
    headers: { host: 'beatthehousegaming.com', 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json', ...(cookie ? { cookie } : {}), ...headers },
    body: form || body, socket: { remoteAddress: '203.0.113.9' },
  };
  await handler(req, res);
  const set = [].concat(res.headers['set-cookie'] || []);
  const session = set.map(c => c.match(/^bthg_user=([^;]*)/)).find(Boolean);
  return { status: res.statusCode, body: res.body, location: res.headers.location, cookie: session && session[1] ? 'bthg_user=' + session[1] : null, setCookie: set };
}
const lastLink = (re) => mail[mail.length - 1].text.match(re)[1];
const password = 'correct horse battery';

test('sign-up needs a confirmed email before the password works', async () => {
  let r = await call(account, { action: 'signup', form: { email: 'Player@Example.com', password } });
  assert.equal(r.status, 303); assert.match(r.location, /msg=check_email/);
  r = await call(account, { action: 'login', form: { email: 'player@example.com', password } });
  assert.match(r.location, /msg=bad_credentials/); assert.equal(r.cookie, null);

  // A second person signing up with the same address cannot change what the first link activates.
  await call(account, { action: 'signup', form: { email: 'player@example.com', password: 'attacker password!' } });
  const first = mail[mail.length - 2].text.match(/verify=([a-f0-9]{64})/)[1];
  // Opening the link (a GET, as a mail scanner would) confirms nothing.
  r = await call(account, { method: 'GET', action: 'verify', query: { token: first } });
  assert.match(r.location, /login\.html\?verify=/);
  assert.equal((await call(account, { action: 'login', form: { email: 'player@example.com', password } })).cookie, null);
  r = await call(account, { action: 'verify', form: { token: first } });
  assert.match(r.location, /msg=verified/);
  r = await call(account, { action: 'login', form: { email: 'player@example.com', password: 'attacker password!' } });
  assert.equal(r.cookie, null);
  // ...and the second link is useless once the address is confirmed.
  await call(account, { action: 'verify', form: { token: lastLink(/verify=([a-f0-9]{64})/) } });
  r = await call(account, { action: 'login', form: { email: 'player@example.com', password: 'attacker password!' } });
  assert.equal(r.cookie, null);

  r = await call(account, { action: 'login', form: { email: 'PLAYER@example.com', password } });
  assert.equal(r.location, '/app.html'); assert.ok(r.cookie);
  assert.ok(r.setCookie.some(c => /HttpOnly/.test(c) && /Secure/.test(c) && /SameSite=Lax/.test(c)));
  const stored = (await pg.query('SELECT password_hash FROM users')).rows[0].password_hash;
  assert.match(stored, /^scrypt\$/); assert.ok(!stored.includes(password));
});

test('signing up again with a confirmed address changes nothing', async () => {
  const before = mail.length;
  const r = await call(account, { action: 'signup', form: { email: 'player@example.com', password: 'another password 1' } });
  assert.match(r.location, /msg=check_email/);                       // same answer as a new address
  assert.match(mail[before].subject, /already have/);
  assert.equal((await call(account, { action: 'login', form: { email: 'player@example.com', password: 'another password 1' } })).cookie, null);
});

test('being signed in does not unlock the app without a membership', async () => {
  const { cookie } = await call(account, { action: 'login', form: { email: 'player@example.com', password } });
  const me = await call(account, { method: 'GET', action: 'me', cookie });
  assert.equal(me.body.user.email, 'player@example.com'); assert.equal(me.body.access, null);
  assert.deepEqual(me.body.providers, { google: false, apple: false });
  assert.equal((await call(appCode, { body: { account: true }, cookie })).status, 403);
  assert.equal((await call(account, { action: 'sync-pull', body: { since: 0 }, cookie })).status, 403);
  assert.equal((await call(appCode, { body: { account: true } })).status, 403);
});

test('a membership linked at checkout or by key unlocks the account, and stops when it ends', async () => {
  assert.equal(memberStoreKind(), 'postgres');
  const { cookie } = await call(account, { action: 'login', form: { email: 'player@example.com', password } });
  const userId = (await call(account, { method: 'GET', action: 'me', cookie })).body.user.id;
  const now = Math.floor(Date.now() / 1000);
  const id = memberId(memberKey('sub_linked'));
  await members.change(id, () => ({ checkedOut: true, offer: true, state: 'trialing', trialEnd: now + 3 * 86400, periodEnd: now + 3 * 86400 }));
  assert.ok(entitlement(await members.read(id)));

  // Checkout started while signed in carries the account id.
  assert.equal(await linkCheckoutToUser({ client_reference_id: 'u_' + 'f'.repeat(24), subscription: 'sub_linked' }), false);
  assert.equal(await linkCheckoutToUser({ client_reference_id: userId, subscription: 'sub_linked' }), true);
  let me = await call(account, { method: 'GET', action: 'me', cookie });
  assert.equal(me.body.access.state, 'trialing');
  const code = await call(appCode, { body: { account: true }, cookie });
  assert.equal(code.status, 200); assert.ok(String(code.body).includes('BTHG'));

  // Existing subscriber path: attach a BTHG-M key.
  const bad = await call(account, { action: 'link', body: { key: 'BTHG-M-' + '0'.repeat(40) }, cookie });
  assert.equal(bad.status, 404);
  await members.change(memberId(memberKey('sub_other')), () => ({ checkedOut: true, offer: true, state: 'active', paidThrough: now + 86400, periodEnd: now + 86400 }));
  assert.equal((await call(account, { action: 'link', body: { key: memberKey('sub_other') }, cookie })).status, 200);

  // Access follows Stripe: both memberships end, access ends.
  await members.change(id, s => ({ ...s, ended: true }));
  await members.change(memberId(memberKey('sub_other')), s => ({ ...s, ended: true }));
  me = await call(account, { method: 'GET', action: 'me', cookie });
  assert.equal(me.body.access, null);
  assert.equal((await call(appCode, { body: { account: true }, cookie })).status, 403);
});

test('owner account always has access; sync keeps the newest edit and honours deletions', async () => {
  const { hashPassword } = await import('../lib/security.js');
  await pg.query(`INSERT INTO users (id, email, password_hash, email_verified_at, role) VALUES ($1, 'owner@example.com', $2, NOW(), 'owner')`, ['u_' + 'a'.repeat(24), hashPassword(password)]);
  const { cookie } = await call(account, { action: 'login', form: { email: 'owner@example.com', password } });
  assert.equal((await call(account, { method: 'GET', action: 'me', cookie })).body.access.role, 'owner');
  assert.equal((await call(appCode, { body: { account: true }, cookie })).status, 200);

  const push = (records) => call(account, { action: 'sync-push', body: { records }, cookie });
  let r = await push([
    { store: 'spins', uid: 'a1', mod: 1000, data: { number: 5 } },
    { store: 'spins', uid: 'a2', mod: 1001, data: { number: 7 } },
    { store: 'spins', uid: 'a2', mod: 1005, data: { number: 8 } },
  ]);
  assert.equal(r.body.written, 2);
  r = await push([{ store: 'spins', uid: 'a2', mod: 1002, data: { number: 99 } }, { store: 'spins', uid: 'a1', mod: 2000, deleted: true }]);
  assert.equal(r.body.written, 1);                                    // the older edit of a2 is ignored
  const pull = await call(account, { action: 'sync-pull', body: { since: 0 }, cookie });
  const byUid = Object.fromEntries(pull.body.records.map(x => [x.uid, x]));
  assert.equal(byUid.a2.data.number, 8); assert.equal(byUid.a1.deleted, true);
  assert.equal((await call(account, { action: 'sync-pull', body: { since: pull.body.cursor }, cookie })).body.records.length, 0);
  assert.equal((await push([{ store: 'users', uid: 'x', mod: 1, data: {} }])).status, 400);
  assert.equal((await push([{ store: 'spins', uid: '../x', mod: 1, data: {} }])).status, 400);

  // One account never sees another's data.
  const other = await call(account, { action: 'login', form: { email: 'player@example.com', password } });
  await pg.query(`UPDATE users SET role = 'owner' WHERE email = 'player@example.com'`);
  assert.equal((await call(account, { action: 'sync-pull', body: { since: 0 }, cookie: other.cookie })).body.records.length, 0);
  await pg.query(`UPDATE users SET role = 'user' WHERE email = 'player@example.com'`);
});

test('password reset is single use, signs out other devices, and repeated wrong passwords lock the account', async () => {
  const old = await call(account, { action: 'login', form: { email: 'owner@example.com', password } });
  await call(account, { action: 'forgot', form: { email: 'owner@example.com' } });
  const token = lastLink(/reset=([a-f0-9]{64})/);
  assert.match((await call(account, { action: 'reset', form: { token, password: 'short' } })).location, /weak_password/);
  const r = await call(account, { action: 'reset', form: { token, password: 'a brand new password' } });
  assert.equal(r.location, '/app.html'); assert.ok(r.cookie);
  assert.equal((await call(account, { method: 'GET', action: 'me', cookie: old.cookie })).body.user, null);
  assert.match((await call(account, { action: 'reset', form: { token, password: 'yet another password' } })).location, /link_invalid/);
  assert.match((await call(account, { action: 'forgot', form: { email: 'nobody@example.com' } })).location, /reset_sent/);

  for (let i = 0; i < 8; i++) await call(account, { action: 'login', form: { email: 'owner@example.com', password: 'wrong guess ' + i } });
  const locked = await call(account, { action: 'login', form: { email: 'owner@example.com', password: 'a brand new password' } });
  assert.match(locked.location, /msg=too_many/); assert.equal(locked.cookie, null);
  // Guessing from one address does not lock the owner out from another.
  const elsewhere = await call(account, { action: 'login', form: { email: 'owner@example.com', password: 'a brand new password' }, headers: { 'x-forwarded-for': '198.51.100.7' } });
  assert.equal(elsewhere.location, '/app.html'); assert.ok(elsewhere.cookie);
});

test('cross-site posts are refused and providers stay off until configured', async () => {
  assert.equal((await call(account, { action: 'logout', body: {}, headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await call(account, { action: 'logout', body: {}, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await call(account, { action: 'logout', body: {}, headers: { 'sec-fetch-site': 'same-origin', origin: 'null' } })).status, 200);
  assert.match((await call(account, { method: 'GET', action: 'oauth-start', query: { provider: 'google' } })).location, /provider_off/);
  assert.match((await call(account, { action: 'oauth-callback', query: { provider: 'google' }, form: { id_token: 'x', state: 'y' } })).location, /provider_failed/);
});

test('the free trial needs an account, and carries it into checkout', async () => {
  const { default: startTrial } = await import('../api/start-trial.js');
  process.env.BTHG_STRIPE_PAYMENT_URL = 'https://buy.stripe.com/test123';
  process.env.BTHG_STRIPE_WEBHOOK_SECRET = 'whsec_test';
  await members.change('ready', () => ({ verified: true }));
  const out = await call(startTrial, { method: 'GET' });
  assert.match(out.location, /^\/login\.html\?mode=signup/);
  const { cookie } = await call(account, { action: 'login', form: { email: 'player@example.com', password }, headers: { 'x-forwarded-for': '198.51.100.8' } });
  const signedIn = await call(startTrial, { method: 'GET', cookie });
  assert.match(signedIn.location, /^https:\/\/buy\.stripe\.com\/test123\?client_reference_id=u_[a-f0-9]{24}&locked_prefilled_email=player%40example\.com$/);
});

test('migration 002 applies through the production migration splitter', async () => {
  const fresh = new PGlite();
  for (const file of readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()) {
    // Same statement splitting as scripts/migrate.mjs.
    let current = '';
    for (const line of readFileSync('migrations/' + file, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '' || trimmed.startsWith('--')) { if (current) current += '\n' + line; continue; }
      current += (current ? '\n' : '') + line;
      if (trimmed.endsWith(';')) { const stmt = current.replace(/;$/, '').trim(); if (stmt) await fresh.query(stmt); current = ''; }
    }
  }
  const tables = (await fresh.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`)).rows.map(r => r.table_name);
  for (const name of ['users', 'user_identities', 'auth_tokens', 'user_memberships', 'user_data', 'member_records', 'site_events']) assert.ok(tables.includes(name), name);
});

test('the owner email gets owner access only after the address is confirmed', async () => {
  await call(account, { action: 'signup', form: { email: 'brandon@adaptationliving.com', password: 'owner password here' }, headers: { 'x-forwarded-for': '198.51.100.20' } });
  const token = lastLink(/verify=([a-f0-9]{64})/);
  assert.equal((await call(account, { action: 'login', form: { email: 'brandon@adaptationliving.com', password: 'owner password here' }, headers: { 'x-forwarded-for': '198.51.100.20' } })).cookie, null);
  await call(account, { action: 'verify', form: { token } });
  const { cookie } = await call(account, { action: 'login', form: { email: 'brandon@adaptationliving.com', password: 'owner password here' }, headers: { 'x-forwarded-for': '198.51.100.20' } });
  const me = await call(account, { method: 'GET', action: 'me', cookie });
  assert.equal(me.body.access.role, 'owner'); assert.equal(me.body.user.role, 'owner');
  assert.equal((await call(appCode, { body: { account: true }, cookie })).status, 200);
});

test('trial intent survives signup and verification, subscribers and database failures never open new checkout', async () => {
  const { default: startTrial } = await import('../api/start-trial.js');
  const headers = { 'x-forwarded-for': '198.51.100.43' };
  const email = 'trial@example.com';
  const form = { email, password, next: 'trial' };
  const signup = await call(account, { action:'signup', form, headers });
  assert.match(signup.location, /next=trial/);
  const token = lastLink(/verify=([a-f0-9]{64})&next=trial/);
  const verified = await call(account, { action:'verify', form:{token,next:'trial'}, headers });
  assert.match(verified.location, /msg=verified.*next=trial/);
  const login = await call(account, { action:'login', form, headers });
  assert.equal(login.location, '/billing.html#continue');
  const cookie = login.cookie;
  const userId = (await call(account,{action:'me', method:'GET',cookie})).body.user.id;
  const check = async () => (await call(startTrial,{method:'GET',headers,cookie})).location;
  assert.match(await check(), /client_reference_id=u_.*locked_prefilled_email=trial%40example.com/);
  const key = memberId(memberKey('sub_returning'));
  await members.change(key, () => ({checkedOut:true, offer:true, state:'past_due'}));
  await linkCheckoutToUser({client_reference_id:userId,subscription:'sub_returning'});
  assert.equal(await check(), '/billing.html#existing');
  await members.change(key, s => ({...s,state:'trialing',trialEnd:Date.now()/1000+86400,periodEnd:Date.now()/1000+86400}));
  assert.equal(await check(), '/billing.html#existing');
  await members.change(key, s => ({...s,ended:true}));
  assert.match(await check(), /^https:\/\/buy\.stripe\.com\//);
  await pg.query('ALTER TABLE users RENAME TO unavailable_users');
  try { assert.equal(await check(), '/billing.html#unavailable'); }
  finally { await pg.query('ALTER TABLE unavailable_users RENAME TO users'); }
});

test('the admin portal opens only with the separate admin sign-in, never a customer login', async () => {
  const { issueAdminToken } = await import('../lib/auth.js');
  const { cookie } = await call(account, { action: 'login', form: { email: 'brandon@adaptationliving.com', password: 'owner password here' }, headers: { 'x-forwarded-for': '198.51.100.21' } });
  assert.ok(cookie);
  // The owner's own customer session is refused, for reads and for changes.
  for (const action of ['admin-overview', 'admin-analytics', 'admin-users', 'admin-keys', 'admin-leads'])
    assert.equal((await call(account, { method: 'GET', action, cookie })).status, 401, action);
  assert.equal((await call(account, { action: 'admin-key-create', body: { days: 30 }, cookie })).status, 401);
  assert.equal((await call(account, { method: 'GET', action: 'admin-overview', headers: { authorization: 'Bearer not-a-token' } })).status, 401);
  // A customer session token is not an admin token either.
  assert.equal((await call(account, { method: 'GET', action: 'admin-overview', headers: { authorization: 'Bearer ' + decodeURIComponent(cookie.split('=')[1]) } })).status, 401);

  const admin = { authorization: 'Bearer ' + await issueAdminToken() };
  const overview = await call(account, { method: 'GET', action: 'admin-overview', headers: admin });
  assert.equal(overview.status, 200); assert.ok(overview.body.users >= 2);

  const list = (await call(account, { method: 'GET', action: 'admin-users', headers: admin, query: { q: 'player@' } })).body.users;
  assert.equal(list.length, 1);
  const player = list[0];
  assert.equal(JSON.stringify(list).includes('scrypt'), false);
  const login = async () => (await call(account, { action: 'login', form: { email: 'player@example.com', password }, headers: { 'x-forwarded-for': '198.51.100.22' } })).cookie;
  const session = await login();
  await pg.query(`DELETE FROM user_memberships WHERE user_id = $1`, [player.id]);
  assert.equal((await call(appCode, { body: { account: true }, cookie: session })).status, 403);

  // Free access opens the app; removing it closes it again.
  assert.equal((await call(account, { action: 'admin-user', headers: admin, body: { id: player.id, op: 'comp', days: 30, note: 'friend' } })).status, 200);
  assert.equal((await call(appCode, { body: { account: true }, cookie: session })).status, 200);
  assert.equal((await call(account, { method: 'GET', action: 'me', cookie: session })).body.access.state, 'comp');
  assert.equal((await call(account, { action: 'admin-user', headers: admin, body: { id: player.id, op: 'uncomp' } })).status, 200);
  assert.equal((await call(appCode, { body: { account: true }, cookie: session })).status, 403);
  assert.equal((await call(account, { action: 'admin-user', headers: admin, body: { id: player.id, op: 'comp', days: 99999 } })).status, 400);
  assert.equal((await call(account, { action: 'admin-user', headers: admin, body: { id: 'u_nope', op: 'uncomp' } })).status, 400);

  // Sign out everywhere ends the session that was open.
  assert.equal((await call(account, { action: 'admin-user', headers: admin, body: { id: player.id, op: 'signout' } })).status, 200);
  assert.equal((await call(account, { method: 'GET', action: 'me', cookie: session })).body.user, null);

  // Keys: the key text is shown once, listed without it, and can be revoked.
  const made = await call(account, { action: 'admin-key-create', headers: admin, body: { days: 7, email: 'gift@example.com' } });
  assert.equal(made.status, 200); assert.ok(made.body.key.length > 20);
  assert.equal((await call(account, { action: 'admin-key-create', headers: admin, body: { days: 5 } })).status, 400);
  const keys = (await call(account, { method: 'GET', action: 'admin-keys', headers: admin })).body.keys;
  assert.equal(keys[0].email, 'gift@example.com'); assert.equal(keys[0].status, 'unused');
  assert.equal(JSON.stringify(keys).includes(made.body.key), false);
  assert.equal((await call(account, { action: 'admin-key-revoke', headers: admin, body: { jti: keys[0].jti } })).status, 200);
  assert.equal((await call(account, { method: 'GET', action: 'admin-keys', headers: admin })).body.keys[0].status, 'revoked');

  await pg.query(`INSERT INTO leads (source, email, name, message) VALUES ('contact', 'lead@example.com', 'Lee', 'Call me')`);
  assert.equal((await call(account, { method: 'GET', action: 'admin-leads', headers: admin })).body.leads[0].email, 'lead@example.com');
});

test('site analytics count page views and milestones, skip bots, and report every section', async () => {
  const { issueAdminToken } = await import('../lib/auth.js');
  const admin = { authorization: 'Bearer ' + await issueAdminToken() };
  await pg.query('DELETE FROM site_events');
  const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
  const hit = (body, ua, ip, extra = {}) => call(account, { action: 'hit', body, headers: { 'user-agent': ua, 'x-forwarded-for': ip, 'x-vercel-ip-country': 'US', 'sec-fetch-site': 'same-origin', ...extra } });
  assert.equal((await hit({ p: '/', r: 'https://www.google.com/search?q=x', s: '' }, chrome, '198.51.100.40')).status, 204);
  await hit({ p: '/index.html', r: '', s: 'newsletter' }, chrome, '198.51.100.40');
  await hit({ p: '/billing.html', r: 'https://beatthehousegaming.com/', s: '' }, iphone, '198.51.100.41', { 'x-vercel-ip-country': 'CA' });
  await hit({ p: '/', r: '' }, 'Googlebot/2.1 (+http://www.google.com/bot.html)', '198.51.100.42');   // bot: ignored
  await hit({ p: 'javascript:alert(1)' }, chrome, '198.51.100.43');                                    // not a path: ignored
  await hit({ p: '/<script>' }, chrome, '198.51.100.43');
  // The customer's cookie or a cross-site page cannot read the reports.
  assert.equal((await call(account, { method: 'GET', action: 'admin-analytics' })).status, 401);

  const a = (await call(account, { method: 'GET', action: 'admin-analytics', headers: admin, query: { days: '30' } })).body;
  assert.equal(a.views, 3); assert.equal(a.visitors, 2);
  assert.deepEqual(a.pages.map(p => [p.label, p.n]), [['/', 2], ['/billing.html', 1]]);
  assert.deepEqual(a.referrers.find(r => r.label === 'google.com').n, 1);
  assert.equal(a.referrers.find(r => r.label === 'Direct / typed in').n, 2);   // own-site referrer counts as direct
  assert.deepEqual(a.sources, [{ label: 'newsletter', n: 1, visitors: 1 }]);
  assert.equal(a.countries.find(c => c.label === 'US').n, 2);
  assert.equal(a.devices.find(d => d.label === 'Phone').n, 1);
  assert.equal(a.browsers.find(b => b.label === 'Chrome').n, 2);
  assert.equal(a.daily.reduce((n, d) => n + d.n, 0), 3);
  assert.equal(JSON.stringify(await pg.query('SELECT * FROM site_events')).includes('198.51.100'), false);   // no IP stored

  const detail = async (dim, value) => (await call(account, { method: 'GET', action: 'admin-analytics-detail', headers: admin, query: { dim, value, days: '30' } }));
  assert.equal((await detail('page', '/')).body.total, 2);
  assert.equal((await detail('referrer', 'Direct / typed in')).body.total, 2);
  assert.equal((await detail('referrer', 'google.com')).body.recent[0].name, '/');
  assert.equal((await detail('source', 'newsletter')).body.total, 1);
  assert.equal((await detail('country', 'CA')).body.pages[0].label, '/billing.html');
  assert.equal((await detail('device', 'Phone')).body.total, 1);
  assert.equal((await detail('browser', 'Chrome')).body.total, 2);
  assert.equal((await detail('day', a.daily[0].day)).body.total, a.daily[0].n);
  assert.equal((await detail('nonsense', 'x')).status, 400);

  // Milestones: a sign-in and a completed checkout show in the funnel.
  await call(account, { action: 'login', form: { email: 'player@example.com', password }, headers: { 'user-agent': chrome, 'x-forwarded-for': '198.51.100.44' } });
  const { recordSystem } = await import('../lib/analytics.js');
  await recordSystem('membership_linked');
  const events = (await call(account, { method: 'GET', action: 'admin-analytics', headers: admin })).body.events;
  assert.equal(events.find(e => e.label === 'login').n, 1);
  assert.equal(events.find(e => e.label === 'membership_linked').n, 1);
  assert.equal((await detail('event', 'login')).body.total, 1);
});

test('the old lifetime-key webhook gives a key only for a paid one-time purchase', async () => {
  const { default: Stripe } = await import('stripe');
  process.env.STRIPE_SECRET_KEY = 'sk_test_not_real'; process.env.STRIPE_WEBHOOK_SECRET = 'whsec_legacy_test';
  process.env.BTHG_AI_PAYMENT_LINK_ID = 'plink_ai_pack';
  const { default: legacy } = await import('../api/stripe-webhook.js');
  const send = async (object) => {
    const payload = JSON.stringify({ id: 'evt_' + object.id, object: 'event', type: 'checkout.session.completed', data: { object } });
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_legacy_test' });
    const res = { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(d) { this.body = d; return this; }, end() { return this; } };
    const req = { method: 'POST', headers: { 'stripe-signature': signature }, async *[Symbol.asyncIterator]() { yield Buffer.from(payload); } };
    await legacy(req, res);
    return res;
  };
  const keysFor = async (id) => (await pg.query('SELECT 1 FROM access_keys WHERE stripe_session_id = $1', [id])).rows.length;
  const base = { customer_details: { email: 'buyer@example.com' }, amount_total: 4479, currency: 'usd' };
  const before = mail.length;
  // Membership trial sign-up, account checkout, the AI pack and an unpaid session: no key, no email.
  for (const s of [
    { id: 'cs_sub', mode: 'subscription', payment_status: 'no_payment_required' },
    { id: 'cs_sub_paid', mode: 'subscription', payment_status: 'paid' },
    { id: 'cs_acct', mode: 'payment', payment_status: 'paid', client_reference_id: 'u_' + 'a'.repeat(24) },
    { id: 'cs_ai', mode: 'payment', payment_status: 'paid', payment_link: 'plink_ai_pack' },
    { id: 'cs_unpaid', mode: 'payment', payment_status: 'unpaid' },
  ]) {
    const r = await send({ ...base, ...s });
    assert.equal(r.statusCode, 200, s.id); assert.equal(r.body.handled, false, s.id); assert.equal(await keysFor(s.id), 0, s.id);
  }
  assert.equal(mail.length, before);
  // The lifetime product itself still works, once.
  assert.equal((await send({ ...base, id: 'cs_life', mode: 'payment', payment_status: 'paid', payment_link: 'plink_lifetime' })).body.handled, 'key_issued');
  assert.equal((await send({ ...base, id: 'cs_life', mode: 'payment', payment_status: 'paid', payment_link: 'plink_lifetime' })).body.handled, 'duplicate');
  assert.equal(await keysFor('cs_life'), 1);
});

test('admin sign-in locks after 5 wrong passwords, and the lock is kept in the database', async () => {
  const { default: adminLogin } = await import('../api/admin/login.js');
  const { hashPassword } = await import('../lib/security.js');
  process.env.BTHG_ADMIN_PASSWORD_HASH = hashPassword('the admin password');
  await pg.query(`DELETE FROM login_attempts WHERE endpoint = 'admin'`);
  const attempt = (pw, ip) => call(adminLogin, { body: { password: pw }, headers: { 'x-forwarded-for': ip } });
  assert.ok((await attempt('the admin password', '198.51.100.60')).body.token);
  for (let i = 0; i < 5; i++) assert.equal((await attempt('wrong ' + i, '198.51.100.61')).status, 401);
  // Simulate a fresh server instance: the in-memory counter is gone, the database still refuses.
  assert.equal((await pg.query(`SELECT COUNT(*) AS n FROM login_attempts WHERE endpoint = 'admin' AND NOT success`)).rows[0].n >= 5, true);
  await pg.query(`UPDATE login_attempts SET ip_address = '198.51.100.62' WHERE endpoint = 'admin' AND NOT success`);
  assert.equal((await attempt('the admin password', '198.51.100.62')).status, 429);   // right password, still locked
  assert.ok((await attempt('the admin password', '198.51.100.63')).body.token);        // another address is not locked out
});

test('admin game data: counts, per-table detail and paged download of what players saved', async () => {
  const { issueAdminToken } = await import('../lib/auth.js');
  await pg.query(`UPDATE users SET role = 'owner' WHERE email = 'player@example.com'`);
  const { cookie } = await call(account, { action: 'login', form: { email: 'player@example.com', password } });
  const push = (records) => call(account, { action: 'sync-push', body: { records }, cookie });
  const spins = [];
  for (let i = 0; i < 120; i++) spins.push({ store: 'spins', uid: 'g' + i, mod: 5000 + i, data: { number: i % 3 === 0 ? 37 : 17, timestamp: 1700000000000 + i * 50000, machineId: i < 100 ? 'm_one' : 'm_two' } });
  assert.equal((await push(spins)).body.written, 120);
  assert.equal((await push([
    { store: 'spins', uid: 'g0', mod: 9000, deleted: true },
    { store: 'completed_series', uid: 's1', mod: 5000, data: { machineId: 'm_one', timestamp: 1700000900000, endType: 'manual', spinHistory: [5, 37, 12] } },
    { store: 'calibrations', uid: 'c1', mod: 5000, data: { machineId: 'm_one', casino: 'Test Casino', type: 'rpm', timestamp: 1700000100000, data: { ballRPM: 120.5, cv: 0.02, nested: { a: 1 } } } },
    { store: 'kv', uid: 'settings', mod: 5000, data: { value: '{}' } },
    { store: 'machines', uid: 'm_abc1', mod: 5000, data: { id: 'm_abc1', name: 'm_one', casino: 'Test Casino', minUnit: 1, maxUnit: 500, verifiedLayout: true, wheelLayout: [37, 27, 10] } },
  ])).body.written, 5);
  await pg.query(`UPDATE users SET role = 'user' WHERE email = 'player@example.com'`);
  const player = (await pg.query(`SELECT id FROM users WHERE email = 'player@example.com'`)).rows[0];

  // Never without the admin sign-in.
  for (const action of ['admin-data', 'admin-data-player', 'admin-data-table', 'admin-data-export'])
    assert.equal((await call(account, { method: 'GET', action, cookie, query: { id: player.id, store: 'spins', machine: 'm_one' } })).status, 401);

  const admin = { authorization: 'Bearer ' + await issueAdminToken() };
  const get = (action, query) => call(account, { method: 'GET', action, headers: admin, query });
  const all = (await get('admin-data')).body;
  const mine = all.list.find(p => p.id === player.id);
  assert.deepEqual([mine.spins, mine.series, mine.calibrations, mine.tables], [119, 1, 1, 2]);   // the deleted spin and settings are not counted
  assert.ok(all.spins >= 119 && all.players >= 1);

  const tables = (await get('admin-data-player', { id: player.id })).body.tables;
  assert.deepEqual(tables.map(t => [t.machine, t.spins]).sort(), [['m_one', 99], ['m_two', 20]]);
  assert.equal(tables.find(t => t.machine === 'm_one').casino, 'Test Casino');
  assert.equal((await get('admin-data-player', { id: 'u_nope' })).status, 400);

  const one = (await get('admin-data-table', { id: player.id, machine: 'm_one' })).body;
  assert.equal(one.total, 99);
  assert.equal(one.hits.reduce((n, x) => n + x.hits, 0), 99);
  assert.equal(one.spins[0].at, 1700000000000 + 99 * 50000);                                    // newest first
  assert.deepEqual(one.series[0].spins, ['5', '37', '12']);
  assert.equal(one.casino, 'Test Casino');
  assert.deepEqual([one.profile.maxUnit, one.profile.verifiedLayout, one.profile.wheelLayout[0]], ['500', true, '37']);
  assert.equal((await get('admin-data-export', { store: 'machines', id: player.id })).body.records[0].name, 'm_one');
  assert.deepEqual(one.calibrations[0].facts, { ballRPM: '120.5', cv: '0.02' });

  // Enough extra spins that the download needs more than one page.
  await pg.query(`UPDATE users SET role = 'owner' WHERE email = 'player@example.com'`);
  for (let b = 0; b < 3; b++) await push(Array.from({ length: 150 }, (_, i) => ({ store: 'spins', uid: 'x' + b + '_' + i, mod: 6000, data: { number: 4, timestamp: 1, machineId: 'm_three' } })));
  await pg.query(`UPDATE users SET role = 'user' WHERE email = 'player@example.com'`);

  // Download pages through everything once, in order, with no email address.
  let after = '0', got = [], pages = 0;
  for (;;) {
    const r = (await get('admin-data-export', { store: 'spins', id: player.id, after })).body;
    got = got.concat(r.records); pages++;
    if (!r.more || !r.records.length) break;
    after = r.cursor;
  }
  assert.equal(got.length, 569);
  assert.equal(new Set(got.map(r => r.uid)).size, 569);
  assert.ok(pages >= 2);
  assert.ok(!JSON.stringify(got).includes('player@example.com'));
  assert.equal(got[0].account, player.id);
  assert.equal((await get('admin-data-export', { store: 'kv' })).status, 400);
  assert.equal((await get('admin-data-export', { store: 'spins', after: '1; drop table users' })).body.records.length >= 119, true);
});
