import {readFileSync} from 'node:fs';
import {requireAdmin} from '../lib/auth.js';
import verifySession from './verify-session.js';
import { requireMethod } from '../lib/security.js';
import { getUser, resolveAccess } from '../lib/accounts.js';

const modules = [
  'machine-profile','wheel-verifier','trinity','pattern-engine','cycle-watch','timing-engine',
  'sector-logger','cycle-lock','intel-feed','physics-core','series-engine','prediction-engine',
  'calibration','bankroll','roulette-table','guide','app'
];
let bundle;
export default async function handler(req,res) {
  if (!requireMethod(req,res,'POST')) return;
  res.setHeader('Cache-Control','private, no-store');
  if (req.body?.admin === true) {
    if (!await requireAdmin(req,res)) return;
  } else if (req.body?.account === true) {
    // Signed-in account (cookie session). Being signed in is not enough:
    // the account must be the owner or hold an active membership.
    let access=null;
    try { access=await resolveAccess(await getUser(req)); }
    catch { return res.status(503).json({error:'Could not verify access'}); }
    if (!access) return res.status(403).json({error:'Access required'});
  } else {
    let granted=false;
    const verification={
      setHeader:(key,value)=>res.setHeader(key,value),
      status(code){this.code=code;return this},
      json(data){
        if (this.code===200 && data.valid===true) granted=true;
        else res.status(this.code||403).json({error:'Access required'});
      },
    };
    await verifySession(req,verification);
    if (!granted) return;
  }
  bundle ||= modules.map(name=>readFileSync('js/'+name+'.js','utf8')).join('\n;\n');
  res.setHeader('Content-Type','text/javascript; charset=utf-8');
  return res.status(200).send(bundle);
}
