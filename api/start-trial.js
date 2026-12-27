// Keep the billing URL separate from the client until production can fulfill purchases.
import { members } from '../lib/member-store.js';
import { enforceRateLimit } from '../lib/ratelimit.js';
import { getClientIp } from '../lib/security.js';
import { getUser } from '../lib/accounts.js';
import { record } from '../lib/analytics.js';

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
        // Checkout needs an account first. A purchase made signed out
        // would not be tied to any login, so the buyer's email would not
        // open the app and nothing would follow them between devices.
        // The account id travels with the checkout and the webhook
        // attaches the new membership to it. The email is pre-filled;
        // Stripe still lets the buyer change it.
        let user=null, accountsUp=true;
        try { user=await getUser(req); } catch { accountsUp=false; }
        // If the accounts database cannot be reached, do not close the
        // shop: fall back to plain checkout, which still issues a key.
        if (!accountsUp) {
          res.setHeader('Location',url);
          return res.status(302).end();
        }
        if (!user) {
          res.setHeader('Location','/login.html?mode=signup&msg=trial_needs_account');
          return res.status(302).end();
        }
        const target=url+'?'+new URLSearchParams({client_reference_id:user.id,prefilled_email:user.email});
        await record(req,'event','trial_start');
        res.setHeader('Location',target);
        return res.status(302).end();
      }
    } catch { /* Closed until the membership store is available */ }
  }
  res.setHeader('Location','/billing.html#unavailable');
  return res.status(302).end();
}
