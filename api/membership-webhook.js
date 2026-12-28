import Stripe from 'stripe';
import { applyEvent } from '../lib/members.js';
import { members, memberStoreKind } from '../lib/member-store.js';
import { linkCheckoutToUser } from '../lib/accounts.js';
import { recordSystem } from '../lib/analytics.js';
import { handlePackEvent } from '../lib/ai.js';

export const config = { api:{bodyParser:false} };

export default async function handler(req,res) {
  if (req.method !== 'POST') return res.status(405).end();
  const signature = req.headers['stripe-signature'];
  if (!signature) return res.status(400).end();
  const secret = process.env.BTHG_STRIPE_WEBHOOK_SECRET?.trim();
  if (!secret) return res.status(503).end();
  let event;
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    event = Stripe.webhooks.constructEvent(Buffer.concat(chunks), signature, secret, 300);
  } catch {
    return res.status(400).end();
  }
  if (!event.livemode) return res.status(200).end();
  try {
    if (await handlePackEvent(event)) return res.status(200).json({received:true});
    // No BTHG invoice mappings exist until a membership store is connected.
    if (!memberStoreKind() && /^(charge\.|radar\.|invoice_payment\.)/.test(event.type))
      return res.status(200).end();
    const handled = await applyEvent(event,members);
    // A buyer who started checkout while signed in carries their account
    // id in client_reference_id. Attach the membership to that account so
    // signing in on any device unlocks the app. Failure here must not
    // make Stripe retry an event that was already applied.
    if (handled && event.type === 'checkout.session.completed') {
      try { if (await linkCheckoutToUser(event.data.object)) await recordSystem('membership_linked'); }
      catch (error) { console.error('[membership] Account link failed',event.id,error.name); }
    }
    return res.status(200).json({received:true});
  } catch (error) {
    console.error('[membership] Retry event',event.id,error.name);
    return res.status(503).end();
  }
}
