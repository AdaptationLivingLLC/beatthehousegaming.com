import { getUser, resolveAccess } from '../lib/accounts.js';
import { getSql } from '../lib/db.js';
import { enforceRateLimit } from '../lib/ratelimit.js';
import { aiConfig, allowance, analyze, checkoutReady, currentPack, dollars, hasUpgrade, reserve, settle } from '../lib/ai.js';
import { estimate, menu, modelRequest, prompts, validateRun } from '../lib/ai-prompts.js';

export const config = { api: { bodyParser: false } };
const limit = 4 * 1024 * 1024;
const title = id => prompts.find(p => p.id === id)?.title || id;
const fail = (res, code, error) => res.status(code).json({ error });

function sameOrigin(req) {
  // Browsers state where a request came from; trust that when present.
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' || site === 'none';
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

async function readRun(req) {
  if (Number(req.headers['content-length']) >= limit) return null;
  if (req.body !== undefined) return Buffer.byteLength(JSON.stringify(req.body)) < limit ? req.body : null;
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size >= limit) return null;
    chunks.push(Buffer.from(chunk));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return {}; }
}

async function run(req, res, user, pack, settings) {
  if (!settings.available) return fail(res, 503, 'Analysis is unavailable.');
  if (!pack) return fail(res, 402, 'You need an active allowance.');
  const body = await readRun(req);
  if (body === null) return fail(res, 413, 'Send less than 4 MB.');
  const prompt = prompts.find(p => p.id === body?.promptId);
  const invalid = validateRun(body, prompt);
  if (invalid) return fail(res, 400, invalid);
  if (pack.reservation_id) return fail(res, 409, 'An analysis is already in progress.');
  if (!enforceRateLimit(req, res, 'ai:' + user.id, 6, 60000)) return;
  const request = modelRequest(settings, prompt, body);
  const hold = estimate(prompt, settings);
  const pending = await reserve(user.id, pack.id, prompt.id, body.frames.length, hold);
  if (!pending) {
    const current = await currentPack(user.id);
    if (current?.reservation_id) return fail(res, 409, 'An analysis is already in progress.');
    return fail(res, 402, 'Your allowance cannot cover this prompt.');
  }
  const { usage, result, error } = await analyze(request, prompt.maxInput);
  const minimum = estimate(prompts.find(p => p.id === 'video'), settings);
  if (!await settle(pending.id, hold, minimum, usage, settings, result, error)) {
    return fail(res, 409, 'This run expired. Check your history.');
  }
  const balance = allowance(await currentPack(user.id));
  if (error) {
    const message = error === 'timeout' ? 'The analysis timed out.' :
      error === 'count' ? 'Could not confirm the input size. Try less data.' :
      error === 'refused' ? 'The analysis was declined.' : 'The analysis could not be completed.';
    return res.status(error === 'timeout' ? 504 : 502).json({ id: pending.id, error: message, allowance: balance });
  }
  return res.status(200).json({ id: pending.id, result, allowance: balance });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const action = req.query?.action;
  if (!['status', 'prompts', 'buy', 'run', 'history', 'result'].includes(action)) return fail(res, 404, 'Unknown action.');
  if (req.method !== (action === 'run' ? 'POST' : 'GET')) return fail(res, 405, 'Method not allowed.');
  if (req.method === 'POST' && !sameOrigin(req)) return fail(res, 403, 'Use this site to start an analysis.');
  try {
    const user = await getUser(req);
    if (!user && action === 'buy') {
      res.setHeader('Location', '/login.html');
      return res.status(302).end();
    }
    if (!user) return fail(res, 401, 'Sign in first.');
    if (!await resolveAccess(user)) return fail(res, 403, 'App access is required.');
    const settings = aiConfig();
    if (action === 'buy') {
      const url = settings.paymentUrl;
      if (!url) return fail(res, 503, 'Purchases are unavailable.');
      if (await hasUpgrade(user.id)) return fail(res, 409, 'This account already has an upgrade.');
      if (!await checkoutReady(settings)) return fail(res, 503, 'Purchases are unavailable.');
      url.searchParams.set('client_reference_id', user.id);
      url.searchParams.set('prefilled_email', user.email);
      res.setHeader('Location', url.toString());
      return res.status(302).end();
    }
    const pack = await currentPack(user.id);
    if (action === 'status') return res.status(200).json({
      available: settings.available, purchasable: !!settings.paymentUrl && !await hasUpgrade(user.id) && await checkoutReady(settings),
      allowance: allowance(pack), inProgress: !!pack?.reservation_id,
    });
    if (action === 'prompts') return res.status(200).json({ prompts: menu(settings, pack) });
    if (action === 'run') return await run(req, res, user, pack, settings);
    const sql = getSql();
    if (action === 'history') {
      const rows = await sql`SELECT id, prompt_id, created_at, cost_micros, status FROM ai_runs
        WHERE user_id = ${user.id} ORDER BY created_at DESC, id DESC`;
      return res.status(200).json({ runs: rows.map(r => ({ id: r.id, title: title(r.prompt_id),
        date: r.created_at, costDollars: dollars(r.cost_micros), status: r.status })) });
    }
    const id = typeof req.query.id === 'string' ? req.query.id : '';
    const [row] = await sql`SELECT id, result_text FROM ai_runs WHERE user_id = ${user.id} AND id = ${id} AND status = 'done'`;
    if (!row) return fail(res, 404, 'Result not found.');
    return res.status(200).json({ id: row.id, result: row.result_text });
  } catch {
    return fail(res, 503, 'Analysis is unavailable. Check your history before trying again.');
  }
}
