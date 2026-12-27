// Keep the billing URL separate from the client until production can fulfill purchases.
import { members } from '../lib/member-store.js';
import { enforceRateLimit } from '../lib/ratelimit.js';
import { getClientIp } from '../lib/security.js';

export default async function handler(req,res) {
  res.setHeader('Cache-Control','private, no-store');
  if (req.method !== 'GET') return res.status(405).end();
  if (!enforceRateLimit(req,res,'checkout:'+getClientIp(req),12,60000)) return;
  const url=process.env.BTHG_STRIPE_PAYMENT_URL?.trim();
  if (/^https:\/\/buy\.stripe\.com\/[a-zA-Z0-9]+$/.test(url||'') &&
      process.env.BTHG_STRIPE_WEBHOOK_SECRET && process.env.BTHG_HMAC_SECRET && process.env.BTHG_JWT_SECRET) {
    try {
      const check=await members.read('ready');
      if (check?.verified === true) {
        res.setHeader('Location',url);
        return res.status(302).end();
      }
    } catch { /* Closed until the membership store is available */ }
  }
  res.setHeader('Location','/billing.html#unavailable');
  return res.status(302).end();
}
