// Stripe is the billing authority. Store a minimal projection of signed events.
// Never write checkout secrets, email addresses, card data, or full payloads.
import { createHash } from 'node:crypto';
import { hmacSign, requireEnv } from './security.js';

export const PAYMENT_LINK = 'plink_1Ur53ZBKQSAm70XG2d80DAU6';
export const PLAN = ['price_1Ur4yEBKQSAm70XGqJgg4P4w','price_1Ur4yKBKQSAm70XGFin3f1mm'];
export const TAG = 'bthg_roulette_breaker_v1';
const digest = id => createHash('sha256').update(id).digest('hex');
const objectId = value => typeof value === 'string' ? value : value?.id;
const ours = obj => obj?.metadata?.integration === TAG;
const sec = () => Math.floor(Date.now()/1000);

export function memberKey(subscription) {
  return 'BTHG-M-' + hmacSign('membership:v1:' + subscription, requireEnv('BTHG_HMAC_SECRET')).slice(0,40);
}
export const memberId = key => 'member-' + digest(key);
const recordId = subscription => memberId(memberKey(subscription));
export const pathFor = (type,id) => type + '/' + digest(id);

export function entitlement(record, now=sec()) {
  if (!record?.checkedOut || !record.offer || record.ended || record.blocked || (record.refundedEnd && record.refundedEnd >= record.paidThrough) ||
      !['active','trialing'].includes(record.state)) return null;
  // Never extend access just because Stripe started a new invoice period.
  const end = Math.min(record.cancelAt || Infinity, record.periodEnd || 0,
    record.state === 'trialing' ? record.trialEnd || 0 : record.paidThrough || 0);
  if (!Number.isFinite(end) || end <= now) return null;
  return { expiresAt: new Date(end*1000).toISOString(), state: record.state, canceling: !!record.cancelAt };
}

function matchesPlan(items) {
  return items.length === 2 && PLAN.every(price => items.some(i =>
    objectId(i.price || i.pricing?.price_details?.price) === price && i.quantity === 1));
}

// Independent fields have independent clocks. Delivery can be duplicated, delayed or reversed.
export async function applyEvent(event, store) {
  const {type, created, data:{object:obj}} = event;
  if (type.startsWith('checkout.session.')) {
    const sub = objectId(obj.subscription);
    if (objectId(obj.payment_link) !== PAYMENT_LINK || !ours(obj) || !sub ||
        obj.mode !== 'subscription' || obj.status !== 'complete') return false;
    const failed = type === 'checkout.session.async_payment_failed';
    if (!failed && !['paid','no_payment_required'].includes(obj.payment_status)) return false;
    const id = recordId(sub);
    await store.change(id, s => {
      if (s.checkoutAt > created) return s;
      return {...s, checkoutAt:created, checkedOut: !failed};
    });
    if (!failed) await store.change(pathFor('checkout', obj.id), () => ({sub, at:created}));
    return true;
  }
  if (type.startsWith('customer.subscription.')) {
    if (!ours(obj)) return false;
    const items = obj.items?.data || [];
    const offer = matchesPlan(items);
    await store.change(recordId(obj.id), s => {
      if (s.ended || s.stateAt > created) return s;
      const periodEnd = Math.min(...items.map(i => i.current_period_end || obj.current_period_end || 0)) || 0;
      const ended = type === 'customer.subscription.deleted' || obj.status === 'canceled';
      if (s.stateAt === created && !ended && type.endsWith('.created')) return s;
      return {...s, offer, state: obj.pause_collection ? 'paused' : obj.status, stateAt:created,
        ended, periodEnd: offer ? periodEnd : 0, trialEnd: obj.trial_end || 0,
        cancelAt: obj.cancel_at || (obj.cancel_at_period_end ? periodEnd : 0)};
    });
    return true;
  }
  if (type === 'invoice.paid' || type === 'invoice.payment_failed') {
    const detail = obj.parent?.subscription_details || obj.subscription_details;
    const sub = objectId(detail?.subscription || obj.subscription);
    const lines = obj.lines?.data || [];
    if (!sub || !ours(detail) || !matchesPlan(lines)) return false;
    const id = recordId(sub);
    const paid = type === 'invoice.paid' && obj.status === 'paid' && obj.currency === 'usd'
      && obj.amount_paid >= 4479 && obj.amount_remaining === 0;
    if (paid) {
      const end = Math.min(...lines.map(l => l.period?.end || 0));
      await store.change(id, s => ({...s, paidThrough:Math.max(s.paidThrough || 0,end)}));
      await store.change(pathFor('invoices',obj.id), () => ({id,end}));
      for (const p of obj.payments?.data || []) await recordPayment(store, p.payment, {id,end});
    } else if (type === 'invoice.payment_failed') {
      // Never invalidate a newer paid invoice because a previous attempt failed.
      await store.change(id, s => ({...s, lastFailure: Math.max(created, s.lastFailure || 0)}));
    }
    return true;
  }
  if (type === 'invoice_payment.paid') {
    const invoice = await store.read(pathFor('invoices',objectId(obj.invoice)));
    if (!invoice) return false;
    await recordPayment(store,obj.payment,invoice);
    return true;
  }
  if (['charge.refunded','charge.dispute.created','charge.dispute.closed','radar.early_fraud_warning.created'].includes(type)) {
    const payment = objectId(obj.payment_intent) || objectId(obj.charge) || obj.id;
    const invoice = await store.read(pathFor('payments',payment));
    if (!invoice) return false;
    if (type === 'radar.early_fraud_warning.created') {
      console.warn('[BTHG] Review Stripe fraud warning', event.id);
      return true;
    }
    await store.change(invoice.id, s => {
      if (s.riskAt > created) return s;
      if (type === 'charge.refunded') {
        if (!obj.refunded || invoice.end < s.paidThrough) return s;
        return {...s, paidThrough:0, riskAt:created, refundedEnd:invoice.end};
      }
      return {...s, riskAt:created, blocked: !(type === 'charge.dispute.closed' && obj.status === 'won')};
    });
    return true;
  }
  return false;
}
async function recordPayment(store,payment,invoice) {
  const ref = objectId(payment?.payment_intent || payment?.charge);
  if (ref) await store.change(pathFor('payments',ref), () => invoice);
}
