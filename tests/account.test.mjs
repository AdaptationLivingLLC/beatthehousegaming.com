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
  for (const name of ['users', 'user_identities', 'auth_tokens', 'user_memberships', 'user_data', 'member_records']) assert.ok(tables.includes(name), name);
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
