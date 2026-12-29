// Never open checkout when we cannot attach the purchase to an account.
import { members } from '../lib/member-store.js';
import { enforceRateLimit } from '../lib/ratelimit.js';
import { getClientIp } from '../lib/security.js';
import { getUser, hasSubscription } from '../lib/accounts.js';
import { record } from '../lib/analytics.js';

export default async function handler(req,res) {
  res.setHeader('Cache-Control','private, no-store');
  if (req.method !== 'GET') return res.status(405).end();
  if (!enforceRateLimit(req,res,'checkout:'+getClientIp(req),12,60000)) return;
  const go = location => {
    res.setHeader('Location',location);
    return res.status(302).end();
  };
  const unavailable = '/billing.html#unavailable';
  const url = process.env.BTHG_STRIPE_PAYMENT_URL?.trim();
  if (!/^https:\/\/buy\.stripe\.com\/[a-zA-Z0-9]+$/.test(url||'') ||
      !process.env.BTHG_STRIPE_WEBHOOK_SECRET?.trim() ||
      !process.env.BTHG_HMAC_SECRET?.trim() || !process.env.BTHG_JWT_SECRET?.trim()) return go(unavailable);
  try {
    if ((await members.read('ready'))?.verified !== true) return go(unavailable);
    const user = await getUser(req);
    if (!user) return go('/login.html?mode=signup&msg=trial_needs_account&next=trial');
    if (!user.email_verified_at) return go('/login.html?msg=check_email');
    if (await hasSubscription(user)) return go('/billing.html#existing');
    const query = new URLSearchParams({client_reference_id:user.id,locked_prefilled_email:user.email});
    await record(req,'event','trial_start');
    return go(url+'?'+query);
  } catch (error) {
    console.error('[checkout] Account or membership unavailable',error.name);
    return go(unavailable);
  }
}
