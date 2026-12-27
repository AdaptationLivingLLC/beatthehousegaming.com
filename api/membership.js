import { members } from '../lib/member-store.js';
import { entitlement, memberKey, memberId, pathFor } from '../lib/members.js';
import { issueSessionToken } from '../lib/auth.js';
import { enforceRateLimit } from '../lib/ratelimit.js';
import { requireMethod, getClientIp } from '../lib/security.js';

export default async function handler(req,res) {
  if (!requireMethod(req,res,'POST')) return;
  if (!enforceRateLimit(req,res,'join:'+getClientIp(req),30,60000)) return;
  try {
    const {checkout,key} = req.body || {};
    let code;
    if (typeof checkout === 'string' && /^cs_live_[a-zA-Z0-9]{16,220}$/.test(checkout)) {
      const match = await members.read(pathFor('checkout',checkout));
      if (!match) return res.status(202).json({pending:true});
      if (Date.now()/1000 - match.at > 86400) return res.status(403).json({error:'The activation link has expired. Use your saved access key or contact support.'});
      code = memberKey(match.sub);
    } else if (typeof key === 'string' && /^BTHG-M-[0-9a-f]{40}$/.test(key)) {
      code = key;
    } else {
      return res.status(400).json({error:'Invalid activation details.'});
    }
    const jti = memberId(code);
    const access = entitlement(await members.read(jti));
    if (!access) {
      if (checkout) return res.status(202).json({pending:true});
      return res.status(403).json({error:'Membership inactive or key invalid. Check your billing status.'});
    }
    // The session identifies a membership. Every protected request verifies current
    // entitlement, even if the signed session outlasts a renewal or cancellation.
    const session = await issueSessionToken({jti,role:'member',exp:Date.now()+90*86400000});
    return res.status(200).json({session,...access,...(checkout ? {key:code} : {})});
  } catch (error) {
    console.error('[membership] Lookup unavailable',error.name);
    return res.status(503).json({error:'Could not verify access. Try again shortly. Do not purchase again.'});
  }
}
