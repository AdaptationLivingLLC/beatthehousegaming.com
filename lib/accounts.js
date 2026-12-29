// ============================================================
// lib/accounts.js — user accounts, login sessions and app access
//
// A login session is a signed JWT (audience "bthg-user", separate from
// the access-key and admin audiences) held in an HttpOnly cookie, so
// page scripts can never read it. Every request re-reads the user row;
// bumping users.session_version signs that user out everywhere.
//
// Signing in proves who someone is. It does NOT unlock the app on its
// own: resolveAccess() grants only the owner role or an account with a
// linked, currently entitled membership.
// ============================================================

import { SignJWT, jwtVerify } from 'jose';
import { createHash, randomBytes } from 'node:crypto';
import { getSql } from './db.js';
import { requireEnv } from './security.js';
import { members } from './member-store.js';
import { entitlement, memberId, memberKey } from './members.js';
import { sendMail } from './mail.js';

export const SESSION_COOKIE = 'bthg_user';
const SESSION_DAYS = 30;
const ISSUER = 'beatthehousegaming.com';
const AUDIENCE = 'bthg-user';

const secretKey = () => new TextEncoder().encode(requireEnv('BTHG_JWT_SECRET'));
export const sha256 = (value) => createHash('sha256').update(value).digest('hex');
export const newUserId = () => 'u_' + randomBytes(12).toString('hex');
export const isUserId = (value) => typeof value === 'string' && /^u_[a-f0-9]{24}$/.test(value);

export function siteUrl() {
  return (process.env.PUBLIC_SITE_URL || 'https://beatthehousegaming.com').replace(/\/+$/, '');
}
const secureCookies = () => siteUrl().startsWith('https://');

// ---- Cookies ----

export function readCookie(req, name) {
  if (req.cookies && typeof req.cookies[name] === 'string') return req.cookies[name];
  const header = req.headers?.cookie || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

export function appendCookie(res, cookie) {
  const existing = res.getHeader('Set-Cookie');
  const list = existing ? (Array.isArray(existing) ? existing : [String(existing)]) : [];
  res.setHeader('Set-Cookie', [...list, cookie]);
}

export function buildCookie(name, value, { maxAge, sameSite = 'Lax' } = {}) {
  // SameSite=None is only valid on a Secure cookie; plain-http local
  // development falls back to Lax.
  const site = sameSite === 'None' && !secureCookies() ? 'Lax' : sameSite;
  return [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    `SameSite=${site}`,
    secureCookies() ? 'Secure' : '',
    `Max-Age=${maxAge}`,
  ].filter(Boolean).join('; ');
}

// ---- Sessions ----

export async function startSession(res, user) {
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ ver: user.session_version })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuedAt(now)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setExpirationTime(now + SESSION_DAYS * 86400)
    .sign(secretKey());
  appendCookie(res, buildCookie(SESSION_COOKIE, token, { maxAge: SESSION_DAYS * 86400 }));
  await getSql()`UPDATE users SET last_login_at = NOW() WHERE id = ${user.id}`;
}

export function endSession(res) {
  appendCookie(res, buildCookie(SESSION_COOKIE, '', { maxAge: 0 }));
}

/** The signed-in user for this request, or null. */
export async function getUser(req) {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return null;
  let payload;
  try {
    ({ payload } = await jwtVerify(token, secretKey(), { issuer: ISSUER, audience: AUDIENCE }));
  } catch {
    return null;
  }
  if (!isUserId(payload.sub)) return null;
  const rows = await getSql()`
    SELECT id, email, role, session_version, email_verified_at, comp_until, password_hash IS NOT NULL AS has_password
      FROM users WHERE id = ${payload.sub} LIMIT 1`;
  const user = rows[0];
  if (!user || Number(user.session_version) !== Number(payload.ver)) return null;
  return user;
}

// ---- Access ----

// Owner logins. An account counts as an owner only once its email
// address has been confirmed (by the emailed link, or by Google/Apple),
// so nobody can claim one of these addresses just by typing it.
// Override the list with BTHG_OWNER_EMAILS (comma separated).
const OWNER_EMAILS = () => (process.env.BTHG_OWNER_EMAILS || 'brandon@adaptationliving.com')
  .split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
const isOwnerEmail = (user) => !!user.email_verified_at && OWNER_EMAILS().includes(String(user.email).toLowerCase());

/**
 * Does this account get the app? Returns null when it does not.
 * Owner accounts always do. Everyone else needs a linked membership
 * that Stripe currently reports as trialing or paid.
 */
export async function resolveAccess(user) {
  if (!user) return null;
  const fixed = standingAccess(user);
  if (fixed && fixed.role === 'owner') return fixed;
  const links = await getSql()`SELECT member_id FROM user_memberships WHERE user_id = ${user.id}`;
  return (await membershipAccess(links.map(l => l.member_id))) || fixed;
}

/** Access that does not depend on Stripe: owner, or complimentary access granted in the admin portal. */
export function standingAccess(user) {
  if (user.role === 'owner' || isOwnerEmail(user)) return { role: 'owner', state: 'owner', expiresAt: null };
  if (user.comp_until && new Date(user.comp_until).getTime() > Date.now()) {
    return { role: 'comp', state: 'comp', expiresAt: new Date(user.comp_until).toISOString() };
  }
  return null;
}

/** The best current entitlement among these membership ids, or null. */
export async function membershipAccess(memberIds) {
  let best = null;
  for (const id of memberIds) {
    const access = entitlement(await members.read(id));
    if (access && (!best || access.expiresAt > best.expiresAt)) best = access;
  }
  return best ? { role: 'member', ...best } : null;
}

// A past-due subscription still exists in Stripe even when it grants no app access.
export async function hasSubscription(user) {
  if (user.role === 'owner' || isOwnerEmail(user)) return true;
  const links = await getSql()`SELECT member_id FROM user_memberships WHERE user_id = ${user.id}`;
  for (const link of links) {
    const record = await members.read(link.member_id);
    if (record?.checkedOut && !record.ended &&
        !['canceled', 'incomplete_expired'].includes(record.state)) return true;
  }
  return false;
}

export async function linkMembership(userId, id) {
  if (!isUserId(userId) || !/^member-[a-f0-9]{64}$/.test(id)) return false;
  await getSql()`
    INSERT INTO user_memberships (user_id, member_id) VALUES (${userId}, ${id})
    ON CONFLICT (user_id, member_id) DO NOTHING`;
  return true;
}

/** Called by the Stripe webhook after a completed checkout was applied. */
export async function linkCheckoutToUser(session) {
  const userId = session?.client_reference_id;
  const subscription = typeof session?.subscription === 'string' ? session.subscription : session?.subscription?.id;
  if (!isUserId(userId) || !subscription) return false;
  const found = await getSql()`SELECT id FROM users WHERE id = ${userId} LIMIT 1`;
  if (found.length === 0) return false;
  return linkMembership(userId, memberId(memberKey(subscription)));
}

// ---- One-time links (verify email, reset password) ----

export async function createAuthToken(userId, purpose, hours, payload = null) {
  const token = randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + hours * 3600 * 1000).toISOString();
  await getSql()`
    INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at, payload)
    VALUES (${sha256(token)}, ${userId}, ${purpose}, ${expires}, ${payload})`;
  return token;
}

/** Marks the token used and returns { userId, payload }, or null if it is not valid. */
export async function consumeAuthToken(token, purpose) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
  const rows = await getSql()`
    UPDATE auth_tokens SET used_at = NOW()
     WHERE token_hash = ${sha256(token)} AND purpose = ${purpose}
       AND used_at IS NULL AND expires_at > NOW()
 RETURNING user_id, payload`;
  return rows[0] ? { userId: rows[0].user_id, payload: rows[0].payload } : null;
}

// ---- Mail ----

const shell = (title, body, buttonLabel, link) => `
  <div style="font-family: Inter, -apple-system, sans-serif; max-width: 560px; margin: 0 auto; background: #0a0a0a; color: #fff; padding: 2rem;">
    <h1 style="font-family: Georgia, serif; color: #d4af37; font-size: 1.5rem; margin: 0 0 1.25rem;">ROULETTE BREAKER</h1>
    <p style="font-size: 1.05rem; margin: 0 0 0.75rem;">${title}</p>
    <p style="color: #ccc; line-height: 1.55;">${body}</p>
    <p style="text-align: center; margin: 2rem 0;">
      <a href="${link}" style="display: inline-block; padding: 0.9rem 1.75rem; background: #d4af37; color: #000; text-decoration: none; font-weight: 700; border-radius: 6px;">${buttonLabel}</a>
    </p>
    <p style="color: #888; font-size: 0.85rem; line-height: 1.5;">If the button does not work, copy this link into your browser:<br><span style="color: #d4af37; word-break: break-all;">${link}</span></p>
    <p style="color: #666; font-size: 0.8rem; margin-top: 1.5rem;">If you did not ask for this, you can ignore this email.</p>
  </div>`;

// The password chosen at sign-up rides along with that sign-up's own
// confirmation link (as a hash) and is applied only when that link is
// opened. A second person signing up with the same address cannot
// change what an earlier link activates.
export async function sendVerifyEmail(user, passwordHash, trial = false) {
  const token = await createAuthToken(user.id, 'verify', 48, passwordHash);
  // The link opens a page with a Confirm button. Opening the link alone
  // changes nothing, so a mail scanner that follows links cannot
  // confirm an address on someone's behalf.
  const link = `${siteUrl()}/login.html?verify=${token}${trial ? '&next=trial' : ''}`;
  return sendMail({
    to: user.email,
    subject: 'Confirm your email for Roulette Breaker',
    html: shell('Confirm your email address', 'Confirm this address to finish creating your Roulette Breaker account. The link works for 48 hours.', 'CONFIRM EMAIL', link),
    text: `Confirm your email to finish creating your Roulette Breaker account:\n${link}\n\nThe link works for 48 hours. If you did not ask for this, ignore this email.`,
  });
}

export async function sendResetEmail(user) {
  const token = await createAuthToken(user.id, 'reset', 1);
  const link = `${siteUrl()}/login.html?reset=${token}`;
  return sendMail({
    to: user.email,
    subject: 'Reset your Roulette Breaker password',
    html: shell('Reset your password', 'Use the button below to choose a new password. The link works for one hour and can be used once.', 'CHOOSE A NEW PASSWORD', link),
    text: `Choose a new Roulette Breaker password:\n${link}\n\nThe link works for one hour and can be used once. If you did not ask for this, ignore this email.`,
  });
}

export async function sendExistingAccountEmail(user) {
  const link = `${siteUrl()}/login.html`;
  return sendMail({
    to: user.email,
    subject: 'You already have a Roulette Breaker account',
    html: shell('You already have an account', 'Someone tried to create a Roulette Breaker account with this email, and one already exists. Sign in with it, or use "Forgot password" on the sign-in page.', 'SIGN IN', link),
    text: `Someone tried to create a Roulette Breaker account with this email, and one already exists.\nSign in: ${link}\nIf you forgot your password, use "Forgot password" on that page.`,
  });
}

// ---- Password login throttling (database-backed, shared by every server instance) ----

const validIp = (ip) => typeof ip === 'string' && /^[0-9a-fA-F:.]{3,45}$/.test(ip) && (ip.includes('.') || ip.includes(':'));
const attemptKey = (email) => 'user:' + sha256(email).slice(0, 24);

// Wrong passwords are counted per account from one address (8 in 15
// minutes), so someone guessing from elsewhere cannot lock the real
// owner out. Two wider caps stop spread-out guessing: 25 per address
// across all accounts, 100 per account across all addresses.
export async function loginBlocked(ip, email) {
  const address = validIp(ip) ? ip : '0.0.0.0';
  const rows = await getSql()`
    SELECT
      COUNT(*) FILTER (WHERE endpoint = ${attemptKey(email)} AND ip_address = ${address}::inet) AS by_account_ip,
      COUNT(*) FILTER (WHERE endpoint = ${attemptKey(email)}) AS by_account,
      COUNT(*) FILTER (WHERE ip_address = ${address}::inet AND endpoint LIKE 'user:%') AS by_ip
    FROM login_attempts
    WHERE success = FALSE AND created_at > NOW() - INTERVAL '15 minutes'
      AND (endpoint = ${attemptKey(email)} OR ip_address = ${address}::inet)`;
  const row = rows[0] || {};
  return Number(row.by_account_ip || 0) >= 8 || Number(row.by_ip || 0) >= 25 || Number(row.by_account || 0) >= 100;
}

export async function recordLogin(ip, email, success) {
  const address = validIp(ip) ? ip : '0.0.0.0';
  await getSql()`
    INSERT INTO login_attempts (ip_address, endpoint, success)
    VALUES (${address}::inet, ${attemptKey(email)}, ${success})`;
}
