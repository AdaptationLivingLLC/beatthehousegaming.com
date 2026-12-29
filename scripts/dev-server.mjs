#!/usr/bin/env node
// ============================================================
// scripts/dev-server.mjs — local stand-in for Vercel (no account needed)
//
//   node scripts/dev-server.mjs            -> http://127.0.0.1:8787
//   PORT=9000 node scripts/dev-server.mjs
//
// Serves the site's static files from the repo root and routes
// /api/<name> to the same handler files Vercel runs. The database is an
// in-process Postgres (PGlite) that starts EMPTY on every launch and
// runs the real migrations, so nothing here can ever touch production
// data. Secrets are random per launch unless already set in the
// environment. Dev-only admin password: "dev-admin-password".
//
// Mail is not sent: links that would be emailed are printed to the
// console and kept at GET /__dev/mail for automated tests.
// ============================================================

import http from 'node:http';
import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { join, dirname, extname, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes, scryptSync } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8787);

function devHash(password) {
  const salt = randomBytes(16);
  return `scrypt$16384$8$1$${salt.toString('hex')}$${scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex')}`;
}
process.env.BTHG_JWT_SECRET ||= randomBytes(32).toString('hex');
process.env.BTHG_HMAC_SECRET ||= randomBytes(32).toString('hex');
process.env.BTHG_ADMIN_PASSWORD_HASH ||= devHash('dev-admin-password');
process.env.PUBLIC_SITE_URL ||= `http://127.0.0.1:${PORT}`;
process.env.BTHG_DEV_SERVER = '1';

// ---- In-process Postgres, exposed through the same call shapes the
// Neon driver supports: sql`...${v}...` and sql('text $1', [v]). ----
const { PGlite } = await import('@electric-sql/pglite');
const pg = new PGlite();
async function sql(strings, ...values) {
  if (typeof strings === 'string') return (await pg.query(strings, values[0] || [])).rows;
  let text = strings[0];
  for (let i = 0; i < values.length; i++) text += '$' + (i + 1) + strings[i + 1];
  return (await pg.query(text, values)).rows;
}
for (const file of readdirSync(join(root, 'migrations')).filter(f => f.endsWith('.sql')).sort()) {
  await pg.exec(readFileSync(join(root, 'migrations', file), 'utf8'));
}
const db = await import(pathToFileURL(join(root, 'lib/db.js')).href);
db.setSqlForTests(sql);

const devAI = process.env.BTHG_DEV_AI === '1';
delete process.env.OPENAI_API_KEY;
if (devAI) {
  Object.assign(process.env, {
    OPENAI_API_KEY: randomBytes(32).toString('hex'), BTHG_AI_MODEL: 'local-only',
    BTHG_AI_PRICE_INPUT_PER_MTOK: '2', BTHG_AI_PRICE_OUTPUT_PER_MTOK: '9',
    BTHG_AI_PRICE_ID: 'price_local', BTHG_AI_FEE_BPS: '0', BTHG_AI_FIXED_FEE_CENTS: '0', BTHG_AI_MAX_TAX_BPS: '0',
    BTHG_AI_PAYMENT_URL: `http://127.0.0.1:${PORT}/__dev/ai-checkout`, BTHG_AI_PAYMENT_LINK_ID: 'plink_local',
  });
  const { setAIForTests } = await import('../lib/ai.js');
  setAIForTests(() => ({
    status: 'completed', usage: { input_tokens: 640, output_tokens: 92 },
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'Local test only. No images were analyzed and no payment was taken.' }] }],
  }));
}

// Dev-only owner login for automated checks: owner@dev.test / dev-owner-password
if (process.env.BTHG_DEV_OWNER === '1') {
  await pg.query(
    `INSERT INTO users (id, email, password_hash, email_verified_at, role) VALUES ($1, $2, $3, NOW(), 'owner')`,
    ['u_' + '0'.repeat(24), 'owner@dev.test', devHash('dev-owner-password')]);
}

// ---- Captured outbound mail ----
const outbox = [];
globalThis.__BTHG_DEV_MAIL__ = (message) => {
  outbox.push({ ...message, at: Date.now() });
  console.log(`[dev mail] to=${message.to} subject=${message.subject}\n${message.text || ''}\n`);
};

// ---- Stand-in identity provider (only with BTHG_DEV_IDP=1) ----
// Lets the Google sign-in path be exercised end to end without a Google
// account: it signs id_tokens with its own key and publishes that key,
// exactly as the real provider does. Never present in production.
let idpKeys = null;
if (process.env.BTHG_DEV_IDP === '1') {
  const jose = await import('jose');
  const { publicKey, privateKey } = await jose.generateKeyPair('RS256');
  idpKeys = { jose, privateKey, jwk: { ...(await jose.exportJWK(publicKey)), kid: 'dev', alg: 'RS256', use: 'sig' } };
  process.env.GOOGLE_CLIENT_ID ||= 'dev-google-client';
  process.env.BTHG_DEV_GOOGLE_AUTH_URL = `http://127.0.0.1:${PORT}/__dev/idp/authorize`;
  process.env.BTHG_DEV_GOOGLE_JWKS_URL = `http://127.0.0.1:${PORT}/__dev/idp/jwks`;
  process.env.BTHG_DEV_GOOGLE_ISSUER = 'https://dev-idp.invalid';
}
let idpNext = { email: 'google.user@example.com', verified: true, sub: 'dev-sub-1' };
async function devIdp(req, res, url) {
  if (!idpKeys) { res.statusCode = 404; return res.end('Not found'); }
  if (url.pathname === '/__dev/idp/jwks') {
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ keys: [idpKeys.jwk] }));
  }
  if (url.pathname === '/__dev/idp/next') {
    idpNext = { email: url.searchParams.get('email'), verified: url.searchParams.get('verified') !== '0', sub: url.searchParams.get('sub') || 'dev-sub-' + Date.now() };
    return res.end('ok');
  }
  if (url.pathname === '/__dev/idp/authorize') {
    const q = url.searchParams;
    const token = await new idpKeys.jose.SignJWT({ email: idpNext.email, email_verified: idpNext.verified, nonce: q.get('nonce') })
      .setProtectedHeader({ alg: 'RS256', kid: 'dev' }).setSubject(idpNext.sub).setIssuedAt()
      .setIssuer('https://dev-idp.invalid').setAudience(q.get('client_id')).setExpirationTime('5m').sign(idpKeys.privateKey);
    const esc = v => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end(`<!doctype html><title>Dev sign-in</title><form id="f" method="post" action="${esc(q.get('redirect_uri'))}">
      <input type="hidden" name="id_token" value="${esc(token)}"><input type="hidden" name="state" value="${esc(q.get('state'))}">
      <button>Continue as ${esc(idpNext.email)}</button></form><script>document.getElementById('f').submit()</script>`);
  }
  res.statusCode = 404; return res.end('Not found');
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.mp4': 'video/mp4', '.m4a': 'audio/mp4',
  '.pdf': 'application/pdf', '.webmanifest': 'application/manifest+json',
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function decorate(req, res, url) {
  req.query = Object.fromEntries(url.searchParams);
  req.cookies = Object.fromEntries((req.headers.cookie || '').split(';').map(p => p.trim()).filter(Boolean).map(p => {
    const i = p.indexOf('=');
    return [p.slice(0, i), decodeURIComponent(p.slice(i + 1))];
  }));
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (data) => {
    if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(data));
    return res;
  };
  res.send = (data) => { res.end(typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data)); return res; };
  res.redirect = (code, location) => {
    if (typeof code === 'string') { location = code; code = 307; }
    res.statusCode = code; res.setHeader('Location', location); res.end();
    return res;
  };
}

const handlers = new Map();
async function loadHandler(name) {
  if (handlers.has(name)) return handlers.get(name);
  const file = join(root, 'api', name + '.js');
  if (!/^[a-z0-9/-]+$/i.test(name) || !existsSync(file)) return null;
  const mod = await import(pathToFileURL(file).href);
  handlers.set(name, mod);
  return mod;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  try {
    if (url.pathname === '/__dev/mail') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify(outbox));
    }
    // Same rewrite as vercel.json: provider callbacks land on the account function.
    const callback = url.pathname.match(/^\/auth\/(google|apple)\/callback$/);
    if (callback) {
      url.pathname = '/api/account';
      url.searchParams.set('action', 'oauth-callback');
      url.searchParams.set('provider', callback[1]);
    }
    if (url.pathname.startsWith('/__dev/idp/')) return await devIdp(req, res, url);
    if (devAI && url.pathname === '/__dev/ai-checkout') {
      return res.end('Local checkout only. No payment was taken.');
    }
    if (devAI && url.pathname === '/__dev/ai-grant') {
      decorate(req, res, url);
      if (req.method !== 'POST') return res.status(405).end();
      if ((req.headers.origin && req.headers.origin !== url.origin) ||
          (req.headers['sec-fetch-site'] && !['none', 'same-origin'].includes(req.headers['sec-fetch-site']))) return res.status(403).end();
      const { getUser } = await import('../lib/accounts.js');
      const { grantPack } = await import('../lib/ai.js');
      const user = await getUser(req);
      if (!user) return res.status(401).end();
      const credit = await grantPack(user.id, null, 'admin');
      if (credit.duplicate) return res.status(409).json({ error: 'This account already has an upgrade.' });
      return res.json({ creditId: credit.id });
    }
    if (url.pathname === '/__dev/member') {
      // Creates a trialing membership the way the Stripe webhook would, and returns its key.
      const { members } = await import(pathToFileURL(join(root, 'lib/member-store.js')).href);
      const { memberId, memberKey } = await import(pathToFileURL(join(root, 'lib/members.js')).href);
      const key = memberKey(url.searchParams.get('sub') || 'sub_dev');
      const end = Math.floor(Date.now() / 1000) + 3 * 86400;
      await members.change(memberId(key), () => ({ checkedOut: true, offer: true, state: 'trialing', trialEnd: end, periodEnd: end }));
      await members.change('ready', () => ({ verified: true }));   // checkout counts as open locally
      return res.end(key);
    }
    if (url.pathname.startsWith('/api/')) {
      const mod = await loadHandler(url.pathname.slice(5).replace(/\/$/, ''));
      if (!mod) { res.statusCode = 404; return res.end('Not found'); }
      decorate(req, res, url);
      res.setHeader('Cache-Control', 'no-store');
      if (mod.config?.api?.bodyParser !== false) {
        const raw = await readBody(req);
        const type = req.headers['content-type'] || '';
        if (!raw.length) req.body = undefined;
        else if (type.includes('application/json')) { try { req.body = JSON.parse(raw.toString('utf8')); } catch { req.body = undefined; } }
        else if (type.includes('application/x-www-form-urlencoded')) req.body = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
        else req.body = raw.toString('utf8');
      }
      return await mod.default(req, res);
    }
    let path = normalize(decodeURIComponent(url.pathname));
    if (path === '/' || path === '\\') path = '/index.html';
    const file = join(root, path);
    if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile() ||
        /(^|[\\/])(\.env|\.git|node_modules|lib|api|scripts|migrations|tests)([\\/]|$)/.test(path.slice(1))) {
      res.statusCode = 404;
      return res.end('Not found');
    }
    res.setHeader('Content-Type', TYPES[extname(file).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.end(readFileSync(file));
  } catch (err) {
    console.error('[dev-server]', req.method, url.pathname, err);
    if (!res.headersSent) res.statusCode = 500;
    res.end('Server error');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`BTHG dev server: http://127.0.0.1:${PORT}  (empty local database, no production access)`);
});
