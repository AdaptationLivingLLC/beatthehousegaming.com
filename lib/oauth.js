// ============================================================
// lib/oauth.js — Sign in with Google / Sign in with Apple
//
// Server-side redirect flow, no provider scripts on the page (the
// site's Content-Security-Policy and Cross-Origin-Opener-Policy block
// their pop-up SDKs). The provider posts a signed id_token back to
// /auth/<provider>/callback; it is verified against the provider's
// published keys, plus a state value and nonce held in a short-lived
// HttpOnly cookie so the answer can only be used by the browser that
// asked.
//
// A provider is offered only when its client id is configured:
//   GOOGLE_CLIENT_ID  — Google Cloud OAuth "Web application" client id
//   APPLE_CLIENT_ID   — Apple Developer Services ID (e.g. com.bthg.web)
// ============================================================

import { SignJWT, jwtVerify, createRemoteJWKSet } from 'jose';
import { randomBytes } from 'node:crypto';
import { requireEnv } from './security.js';
import { siteUrl, buildCookie, appendCookie, readCookie } from './accounts.js';

const STATE_COOKIE = 'bthg_oauth';
const dev = () => process.env.BTHG_DEV_SERVER === '1';
const secretKey = () => new TextEncoder().encode(requireEnv('BTHG_JWT_SECRET'));

export function provider(name) {
  if (name === 'google') {
    const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
    if (!clientId) return null;
    return {
      name, clientId,
      authUrl: (dev() && process.env.BTHG_DEV_GOOGLE_AUTH_URL) || 'https://accounts.google.com/o/oauth2/v2/auth',
      jwksUrl: (dev() && process.env.BTHG_DEV_GOOGLE_JWKS_URL) || 'https://www.googleapis.com/oauth2/v3/certs',
      issuers: dev() && process.env.BTHG_DEV_GOOGLE_ISSUER ? [process.env.BTHG_DEV_GOOGLE_ISSUER] : ['https://accounts.google.com', 'accounts.google.com'],
      responseType: 'id_token',
      scope: 'openid email',
    };
  }
  if (name === 'apple') {
    const clientId = process.env.APPLE_CLIENT_ID?.trim();
    if (!clientId) return null;
    return {
      name, clientId,
      authUrl: 'https://appleid.apple.com/auth/authorize',
      jwksUrl: 'https://appleid.apple.com/auth/keys',
      issuers: ['https://appleid.apple.com'],
      responseType: 'code id_token',
      scope: 'email',
    };
  }
  return null;
}

export const enabledProviders = () => ({ google: !!provider('google'), apple: !!provider('apple') });
export const callbackUrl = (name) => `${siteUrl()}/auth/${name}/callback`;

/** Sets the state cookie and returns the provider URL to send the browser to. */
export async function beginSignIn(res, name) {
  const p = provider(name);
  if (!p) return null;
  const state = randomBytes(24).toString('hex');
  const nonce = randomBytes(24).toString('hex');
  const now = Math.floor(Date.now() / 1000);
  const cookie = await new SignJWT({ state, nonce, provider: name })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt(now).setAudience('bthg-oauth').setExpirationTime(now + 600)
    .sign(secretKey());
  // The provider answers with a cross-site POST, which only carries
  // cookies marked SameSite=None.
  appendCookie(res, buildCookie(STATE_COOKIE, cookie, { maxAge: 600, sameSite: 'None' }));
  const url = new URL(p.authUrl);
  url.searchParams.set('client_id', p.clientId);
  url.searchParams.set('redirect_uri', callbackUrl(name));
  url.searchParams.set('response_type', p.responseType);
  url.searchParams.set('response_mode', 'form_post');
  url.searchParams.set('scope', p.scope);
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  return url.toString();
}

const keySets = new Map();
function keySet(url) {
  if (!keySets.has(url)) keySets.set(url, createRemoteJWKSet(new URL(url)));
  return keySets.get(url);
}

/**
 * Verifies the provider's answer. Returns { provider, subject, email,
 * emailVerified } or null. Always clears the one-use state cookie.
 */
export async function completeSignIn(req, res, name) {
  const p = provider(name);
  const cookie = readCookie(req, STATE_COOKIE);
  appendCookie(res, buildCookie(STATE_COOKIE, '', { maxAge: 0, sameSite: 'None' }));
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (!p || !cookie || typeof body.id_token !== 'string' || typeof body.state !== 'string') return null;
  let expected;
  try {
    ({ payload: expected } = await jwtVerify(cookie, secretKey(), { audience: 'bthg-oauth' }));
  } catch { return null; }
  if (expected.provider !== name || expected.state !== body.state) return null;
  let claims;
  try {
    ({ payload: claims } = await jwtVerify(body.id_token, keySet(p.jwksUrl), { issuer: p.issuers, audience: p.clientId }));
  } catch { return null; }
  if (claims.nonce !== expected.nonce || typeof claims.sub !== 'string' || !claims.sub) return null;
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : null;
  return {
    provider: name,
    subject: claims.sub,
    email,
    emailVerified: claims.email_verified === true || claims.email_verified === 'true',
  };
}
