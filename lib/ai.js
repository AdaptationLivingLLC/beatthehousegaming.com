import { randomUUID } from 'node:crypto';
import { getSql } from './db.js';
import { isUserId } from './accounts.js';
import { recordSystem } from './analytics.js';

const million = 1000000n;

function micros(value) {
  const match = /^(\d{1,7})(?:\.(\d{1,6}))?$/.exec(value?.trim());
  return match ? BigInt(match[1]) * million + BigInt((match[2] || '').padEnd(6, '0')) : 0n;
}

export function dollars(amount) {
  const n = BigInt(amount);
  if (n < 0n) return '-' + dollars(-n);
  return String(n / million) + '.' + String(n % million).padStart(6, '0');
}

export function percent(part, total) {
  return BigInt(total) > 0n ? Number(BigInt(part) * 10000n / BigInt(total)) / 100 : null;
}

export function aiConfig() {
  const env = process.env;
  const model = env.BTHG_AI_MODEL?.trim();
  const input = micros(env.BTHG_AI_PRICE_INPUT_PER_MTOK);
  const output = micros(env.BTHG_AI_PRICE_OUTPUT_PER_MTOK);
  const budget = micros(env.BTHG_AI_BUDGET_USD || '30');
  const cap = Number(env.BTHG_AI_TOKEN_CAP || '250000');
  const validPack = budget > 0n && Number.isSafeInteger(cap) && cap > 0;
  const available = !!(validPack && env.OPENAI_API_KEY?.trim() && model && input && output);
  let paymentUrl = null;
  if (available && env.BTHG_AI_PAYMENT_LINK_ID?.trim()) {
    try {
      const url = new URL(env.BTHG_AI_PAYMENT_URL);
      const local = fakeResponse && env.BTHG_DEV_SERVER === '1' && url.hostname === '127.0.0.1';
      if ((local || url.origin === 'https://buy.stripe.com') && url.pathname.length > 1 && !url.username && !url.password) paymentUrl = url;
    } catch { /* No checkout until the link is set. */ }
  }
  return { available, model, input, output, budget, cap, validPack, paymentUrl };
}

// Prices are millionths of a dollar per million tokens. Round only the final
// sum up to a whole micro-dollar if the configured rates have fractions.
export function quote(config, input, output) {
  const amount = config.input * BigInt(input) + config.output * BigInt(output);
  return { cost: (amount + million - 1n) / million, tokens: input + output };
}

export async function grantPack(userId, session, source) {
  const { budget, cap, validPack } = aiConfig();
  if (!isUserId(userId) || !validPack) throw new Error('Invalid allowance');
  const admin = source === 'admin';
  const reference = admin ? 'admin_' + randomUUID() : session?.id;
  const intent = admin ? null : session?.payment_intent?.id || session?.payment_intent;
  if (!reference || (!admin && !intent)) throw new Error('Missing payment reference');
  const sql = getSql();
  const [user] = await sql`SELECT id FROM users WHERE id = ${userId}`;
  if (!user) return null;
  const [credit] = await sql`
    INSERT INTO ai_credits (id, user_id, stripe_session_id, stripe_payment_intent, budget_micros, token_cap, source)
    VALUES (${randomUUID()}, ${userId}, ${reference}, ${intent}, ${String(budget)}, ${cap}, ${source})
    ON CONFLICT (stripe_session_id) DO NOTHING RETURNING id`;
  if (credit && !admin) await recordSystem('ai_purchase');
  return credit || { duplicate: true };
}

export function isPackCheckout(session) {
  const link = process.env.BTHG_AI_PAYMENT_LINK_ID?.trim();
  return !!link && (session.payment_link?.id || session.payment_link) === link;
}

export async function handlePackEvent(event) {
  const obj = event.data.object;
  if (event.type === 'checkout.session.completed' && isPackCheckout(obj)) {
    if (obj.mode === 'payment' && obj.payment_status === 'paid') {
      if (!await grantPack(obj.client_reference_id, obj, 'stripe')) throw new Error('Unknown account');
    }
    return true;
  }
  if (event.type === 'charge.refunded' && obj.payment_intent &&
      (process.env.BTHG_AI_PAYMENT_LINK_ID?.trim() || process.env.DATABASE_URL?.trim())) {
    const intent = obj.payment_intent.id || obj.payment_intent;
    const rows = await getSql()`UPDATE ai_credits SET status = 'refunded'
      WHERE stripe_payment_intent = ${intent} RETURNING id`;
    return rows.length > 0;
  }
  return false;
}

export function allowance(pack) {
  if (!pack) return null;
  const money = BigInt(pack.budget_micros) - BigInt(pack.spent_micros) - BigInt(pack.reserved_micros);
  const tokens = Number(pack.token_cap) - Number(pack.tokens_used) - Number(pack.tokens_reserved);
  return { dollarsLeft: dollars(money), tokensLeft: tokens,
    dollarsPercent: percent(money, pack.budget_micros), tokensPercent: percent(tokens, pack.token_cap) };
}

// Release an abandoned hold and close its run together. A late completion
// must still own the reservation to settle it.
export async function currentPack(userId) {
  const sql = getSql();
  await sql`WITH expired AS (
      UPDATE ai_credits SET reservation_id = NULL, reserved_at = NULL, reserved_micros = 0, tokens_reserved = 0
      WHERE user_id = ${userId} AND reserved_at < NOW() - INTERVAL '2 minutes' RETURNING id
    ) UPDATE ai_runs SET status = 'failed', error_code = 'expired', finished_at = NOW()
      WHERE credit_id IN (SELECT id FROM expired) AND status = 'reserved'`;
  const [pack] = await sql`SELECT * FROM ai_credits WHERE user_id = ${userId} AND status = 'active'
    ORDER BY purchased_at, id LIMIT 1`;
  return pack;
}

export async function reserve(userId, creditId, promptId, frames, estimate) {
  const id = randomUUID();
  try {
    const [run] = await getSql()`WITH held AS (
      UPDATE ai_credits SET reservation_id = ${id}, reserved_at = NOW(),
        reserved_micros = ${String(estimate.cost)}, tokens_reserved = ${estimate.tokens}
      WHERE id = ${creditId} AND user_id = ${userId} AND status = 'active'
        AND reservation_id IS NULL
        AND budget_micros - spent_micros >= ${String(estimate.cost)}
        AND token_cap - tokens_used >= ${estimate.tokens}
      RETURNING id, user_id
    ) INSERT INTO ai_runs (id, credit_id, user_id, prompt_id, frame_count, status, reserved_micros, reserved_tokens)
      SELECT ${id}, id, user_id, ${promptId}, ${frames}, 'reserved', ${String(estimate.cost)}, ${estimate.tokens}
      FROM held RETURNING id`;
    return run;
  } catch (error) {
    // A refund or support action could switch the active pack mid-request.
    if (error.constraint === 'ai_runs_one_pending') return null;
    throw error;
  }
}

export async function settle(id, estimate, minimum, usage, config, result, error) {
  const input = usage?.input_tokens ?? 0;
  const output = usage?.output_tokens ?? 0;
  const { cost, tokens } = quote(config, input, output);
  if (cost > estimate.cost || tokens > estimate.tokens) console.warn('[ai] Usage exceeded reservation');
  const [run] = await getSql()`WITH charged AS (
    UPDATE ai_credits SET
      spent_micros = LEAST(budget_micros, spent_micros + ${String(cost)}),
      tokens_used = LEAST(token_cap, tokens_used + ${tokens}),
      tokens_reserved = 0, reserved_micros = 0, reservation_id = NULL, reserved_at = NULL,
      status = CASE WHEN status <> 'active' THEN status
        WHEN budget_micros - spent_micros - ${String(cost)} < ${String(minimum.cost)}
          OR token_cap - tokens_used - ${tokens} < ${minimum.tokens} THEN 'used_up' ELSE 'active' END
    WHERE reservation_id = ${id} RETURNING id
  ) UPDATE ai_runs SET status = ${error ? 'failed' : 'done'}, input_tokens = ${input}, output_tokens = ${output},
      cost_micros = ${String(cost)}, result_text = ${result}, error_code = ${error}, finished_at = NOW()
    WHERE id = ${id} AND status = 'reserved' AND credit_id IN (SELECT id FROM charged) RETURNING id`;
  return !!run;
}

let fakeResponse, fakeFetch;
export function setAIForTests(fn, transport) {
  fakeResponse = fn;
  fakeFetch = transport;
}

// Local servers and tests never send images, keys or prompts to OpenAI.
async function requestResponse(request, maxInput, signal) {
  if (fakeResponse) return fakeResponse(request, signal);
  const local = process.env.BTHG_DEV_SERVER === '1' || process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test';
  if (local && !fakeFetch) {
    throw new Error('Local model disabled');
  }
  const send = fakeFetch || fetch;
  const post = async (path, body) => {
    const response = await send('https://api.openai.com/v1/responses' + path, {
      method: 'POST', signal, redirect: 'error',
      headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY.trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    return response.ok ? data : { status: 'failed', usage: data.usage };
  };
  const { model, input, instructions } = request;
  const count = await post('/input_tokens', { model, input, instructions });
  if (!Number.isSafeInteger(count.input_tokens) || count.input_tokens < 1 || count.input_tokens > maxInput) {
    return { status: 'failed', countFailed: true };
  }
  return post('', request);
}

export async function analyze(request, maxInput) {
  const signal = AbortSignal.timeout(40000);
  try {
    const response = await requestResponse(request, maxInput, signal);
    const { usage } = response;
    const valid = n => Number.isSafeInteger(n) && n >= 0;
    const measured = { input_tokens: valid(usage?.input_tokens) ? usage.input_tokens : 0,
      output_tokens: valid(usage?.output_tokens) ? usage.output_tokens : 0 };
    const failure = { result: null, usage: measured, error: 'provider' };
    if (response.countFailed) return { ...failure, error: 'count' };
    if (!measured.input_tokens || !valid(usage?.output_tokens) || response.status !== 'completed' || !Array.isArray(response.output)) return failure;
    const parts = response.output.filter(o => o?.type === 'message' && Array.isArray(o.content)).flatMap(o => o.content);
    if (parts.some(p => p?.type === 'refusal')) return { ...failure, error: 'refused' };
    const result = parts.filter(p => p?.type === 'output_text' && typeof p.text === 'string').map(p => p.text).join('\n').trim();
    if (!result || result.includes(process.env.OPENAI_API_KEY.trim()) || /data:image|\/9j\//i.test(result) ||
        request.instructions.split('\n').some(line => line && result.includes(line))) return failure;
    return { result, usage, error: null };
  } catch (error) {
    const timeout = signal.aborted || ['TimeoutError', 'AbortError'].includes(error?.name);
    return { result: null, usage: null, error: timeout ? 'timeout' : 'provider' };
  }
}
