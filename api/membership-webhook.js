import Stripe from 'stripe';
import { applyEvent } from '../lib/members.js';
import { members } from '../lib/member-store.js';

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
  // Before launch the shared account may already have non-BTHG payment events.
  // No BTHG invoice mappings exist until the private store is connected.
  if (!process.env.BLOB_READ_WRITE_TOKEN && /^(charge\.|radar\.|invoice_payment\.)/.test(event.type))
    return res.status(200).end();
  try {
    await applyEvent(event,members);
    return res.status(200).json({received:true});
  } catch (error) {
    console.error('[membership] Retry event',event.id,error.name);
    return res.status(503).end();
  }
}
