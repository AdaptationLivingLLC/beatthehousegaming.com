import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import Stripe from 'stripe';
import { applyEvent, entitlement, memberKey, memberId, PLAN, TAG, PAYMENT_LINK } from '../lib/members.js';
import { members } from '../lib/member-store.js';
import webhook from '../api/membership-webhook.js';
import activate from '../api/membership.js';
import verify from '../api/verify-session.js';
import { generateKey, verifyKey } from '../lib/keys.js';

for (const env of ['BTHG_JWT_SECRET','BTHG_HMAC_SECRET','BTHG_STRIPE_WEBHOOK_SECRET']) process.env[env]=randomBytes(32).toString('hex');
const db = new Map();
members.read = async id => db.get(id);
members.change = async (id,fn) => db.set(id,fn(db.get(id)||{}));
const now = Math.floor(Date.now()/1000);
const trialEnd=now+3*86400, paidEnd=trialEnd+31*86400;
const sub='sub_example', metadata={integration:TAG};
const session='cs_live_'+randomBytes(40).toString('hex');
const checkout={id:session,mode:'subscription',payment_link:PAYMENT_LINK,subscription:sub,
  status:'complete',payment_status:'no_payment_required',metadata};
const bill=(end)=>PLAN.map(price=>({price:{id:price},current_period_end:end,quantity:1,period:{end}}));
const subscription={id:sub,metadata,status:'trialing',items:{data:bill(trialEnd)},trial_end:trialEnd};
const active={...subscription,status:'active',items:{data:bill(paidEnd)}};
const invoice={id:'in_demo',status:'paid',amount_paid:4479,currency:'usd',amount_remaining:0,
  parent:{subscription_details:{metadata,subscription:sub}},lines:{data:bill(paidEnd)}};
const state=()=>db.get(memberId(memberKey(sub)));
const event=(type,object,created=now)=>({id:'evt_demo',livemode:true,type,data:{object},created});
const apply=(...args)=>applyEvent(event(...args),members);
function response(){
  return {setHeader(){},status(status){this.code=status;return this},end(){return this},json(json){this.body=json;return this}};
}
const post=(handler,body)=>handler({method:'POST',headers:{},body},response());
async function send(e,change=false) {
  const payload = JSON.stringify(e);
  const signature = Stripe.webhooks.generateTestHeaderString({payload,secret:process.env.BTHG_STRIPE_WEBHOOK_SECRET});
  const req=Readable.from([Buffer.from(payload+(change?' ':''))]);
  req.method='POST'; req.headers={'stripe-signature':signature};
  return webhook(req,response());
}
test('signed webhook required, invalid payloads rejected, unrelated offers ignored', async()=>{
  assert.equal((await send(event('checkout.session.completed',checkout),true)).code,400);
  assert.equal(await apply('checkout.session.completed',{...checkout,payment_link:'plink_other'}),false);
  assert.equal(await apply('checkout.session.completed',{...checkout,payment_status:'unpaid'}),false);
  assert.equal((await post(activate,{checkout:session})).code,202);
  assert.equal(db.size,0);
});
test('trial opens only on matching checkout and subscription, across devices',async()=>{
  assert.equal((await send(event('customer.subscription.created',subscription))).code,200);
  assert.equal(entitlement(state()),null);
  assert.equal((await send(event('checkout.session.completed',checkout))).code,200);
  const first=await post(activate,{checkout:session});
  assert.equal(first.code,200);
  assert.equal(first.body.expiresAt,new Date(trialEnd*1000).toISOString());
  const second=await post(activate,{key:first.body.key});
  assert.equal(second.code,200);
  assert.equal((await post(verify,{session:second.body.session})).body.valid,true);
  assert.equal(entitlement(state(),trialEnd),null);
  await apply('checkout.session.completed',checkout);
  assert.equal(db.size,2);
});
test('renewal requires the paid invoice and exact offer, handling delayed or failed payment',async()=>{
  await apply('customer.subscription.updated',active,trialEnd);
  assert.equal(entitlement(state(),trialEnd),null);
  await apply('invoice.payment_failed',{...invoice,status:'open'},trialEnd);
  assert.equal(entitlement(state(),trialEnd),null);
  await apply('invoice.paid',{...invoice,amount_paid:3999},trialEnd);
  assert.equal(entitlement(state(),trialEnd),null);
  await apply('invoice.paid',invoice,trialEnd);
  assert.equal(entitlement(state(),trialEnd).state,'active');
  assert.equal(entitlement(state(),paidEnd),null);
  await apply('customer.subscription.updated',{...active,cancel_at_period_end:true},trialEnd+1);
  assert.equal(entitlement(state(),trialEnd).canceling,true);
});
test('full refund and replay, cancellation and stale update cannot reopen a membership',async()=>{
  const token = (await post(activate,{key:memberKey(sub)})).body.session;
  await apply('invoice_payment.paid',{invoice:invoice.id,payment:{payment_intent:'pi_demo'}});
  await apply('charge.refunded',{refunded:true,payment_intent:'pi_demo'},trialEnd+10);
  await apply('invoice.paid',invoice,trialEnd);
  assert.equal(entitlement(state(),trialEnd+20),null);
  await apply('customer.subscription.deleted',{...active,status:'canceled'},paidEnd);
  await apply('customer.subscription.updated',active,trialEnd);
  assert.equal(state().ended,true);
  assert.equal((await post(verify,{session:token})).code,401);
});
test('issued legacy keys keep their original signed format',()=>{
  const {key,jti}=generateKey(3);
  assert.equal(verifyKey(key).jti,jti);
  assert.equal(verifyKey(key.replace('BTHG-','BTHG-X')),null);
});

test('an interrupted account link retries on delayed payment success', async () => {
  const { setSqlForTests } = await import('../lib/db.js');
  const paid = {...checkout, id:session+'A', subscription:'sub_async', client_reference_id:'u_'+'1'.repeat(24), payment_status:'paid'};
  const delivery = event('checkout.session.async_payment_succeeded', paid);
  setSqlForTests(async () => {throw new Error('temporary database outage')});
  assert.equal((await send(delivery)).code,503);
  let linked = false;
  setSqlForTests(async (parts,...values) => {
    if (parts[0].includes('INSERT INTO user_memberships')) {
      linked = values[0] === paid.client_reference_id && values[1] === memberId(memberKey(paid.subscription));
    }
    return [{id:paid.client_reference_id}];
  });
  assert.equal((await send(delivery)).code,200);
  assert.ok(linked);
});
