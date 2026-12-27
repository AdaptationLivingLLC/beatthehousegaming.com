// Run in a production build before enabling the subscription gate.
import { members, memberStoreKind } from '../lib/member-store.js';
import { entitlement, memberId, memberKey } from '../lib/members.js';
import { issueSessionToken, verifySessionToken } from '../lib/auth.js';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';

const status=async()=>{
  for(const name of ['BTHG_STRIPE_WEBHOOK_SECRET','BTHG_STRIPE_PAYMENT_URL','BTHG_HMAC_SECRET','BTHG_JWT_SECRET']) {
    if (!process.env[name]?.trim()) throw new Error('Missing production setting '+name);
  }
  // Memberships need somewhere to live: the Blob store or the Postgres database.
  if (!memberStoreKind()) throw new Error('Missing production setting DATABASE_URL (or BLOB_READ_WRITE_TOKEN)');
  const nonce=randomBytes(24).toString('hex');
  const jti=memberId(memberKey('probe-'+nonce));
  const token=await issueSessionToken({jti,role:'member',exp:Date.now()+60000});
  assert.equal((await verifySessionToken(token)).jti,jti);
  const record={nonce,verified:false};
  await members.change('probe',()=>record);
  const probe=await members.read('probe');
  assert.equal(probe?.nonce,nonce);
  assert.equal(entitlement(probe),null);
  await members.change('probe',prev=>({...prev,verified:true}));
  assert.ok((await members.read('probe'))?.verified);
  await members.change('ready',()=>({verified:true}));
  console.log('Membership storage and session checks passed.');
};
try { await status(); } catch(error){
  console.error('Subscription launch blocked.',error.message.startsWith('Missing production setting ')?error.message:error.name);
  process.exitCode=1;
}
