import { randomUUID } from 'node:crypto';
import { getSql } from './db.js';
import { isUserId } from './accounts.js';
import { recordSystem } from './analytics.js';
import { getStripe } from './stripe.js';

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
  const validPack = budget === 30n * million;
  const available = !!(validPack && env.OPENAI_API_KEY?.trim() && model && input && output);
  let paymentUrl = null;
  const minimumCents = monthlyMinimum();
  if (available && minimumCents && env.BTHG_AI_PAYMENT_LINK_ID?.trim() && env.BTHG_AI_PRICE_ID?.trim()) {
    try {
      const url = new URL(env.BTHG_AI_PAYMENT_URL);
      const local = fakeResponse && env.BTHG_DEV_SERVER === '1' && url.hostname === '127.0.0.1';
      const stripe = url.origin === 'https://buy.stripe.com' && env.STRIPE_SECRET_KEY?.trim();
      if ((local || stripe) && url.pathname.length > 1 && !url.username && !url.password && !url.search && !url.hash) paymentUrl = url;
    } catch { /* No checkout until the link is set. */ }
  }
  return { available, model, input, output, budget, validPack, paymentUrl, minimumCents };
}

// Prices are millionths of a dollar per million tokens. Round only the final
// sum up to a whole micro-dollar if the configured rates have fractions.
export function quote(config, input, output) {
  const amount = config.input * BigInt(input) + config.output * BigInt(output);
  return { cost: (amount + million - 1n) / million, tokens: input + output };
}

// Find the lowest whole-cent subtotal that retains $100. Round both tax
// and processing fees up to include the fee on the tax itself.
export function monthlyMinimum() {
  const vars = ['BTHG_AI_FEE_BPS', 'BTHG_AI_FIXED_FEE_CENTS', 'BTHG_AI_MAX_TAX_BPS'];
  const values = vars.map(name => process.env[name]?.trim());
  if (!values.every(value => /^\d{1,5}$/.test(value))) return null;
  const [bps, fixed, tax] = values.map(BigInt);
  if (tax > 10000n || bps * (10000n + tax) >= 100000000n) return null;
  const up = (amount, rate) => (amount * rate + 9999n) / 10000n;
  let cents = 10000n + fixed;
  while (cents <= 99999999n) {
    const required = 10000n + fixed + up(cents + up(cents, tax), bps);
    if (cents >= required) return Number(cents);
    cents = required;
  }
  return null;
}

let testStripe;
export function setBillingForTests(client) {
  testStripe = client;
}

function billing() {
  if (testStripe) return testStripe;
  if (process.env.BTHG_DEV_SERVER === '1' || process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test') {
    throw new Error('Local billing disabled');
  }
  return getStripe();
}

const objectId = value => value?.id || value;
const priceId = () => process.env.BTHG_AI_PRICE_ID?.trim();
const linkId = () => process.env.BTHG_AI_PAYMENT_LINK_ID?.trim();

export async function hasUpgrade(userId) {
  const [row] = await getSql()`SELECT EXISTS (
    SELECT 1 FROM ai_subscriptions WHERE user_id = ${userId} AND ended_at IS NULL
    UNION ALL SELECT 1 FROM ai_credits WHERE user_id = ${userId} AND status <> 'refunded' AND period_end > NOW()
  ) AS present`;
  return row.present;
}

// A Payment Link has a fixed price. Never redirect to an unchecked amount.
export async function checkoutReady(settings) {
  if (!settings.paymentUrl) return false;
  if (process.env.BTHG_DEV_SERVER === '1' && settings.paymentUrl.hostname === '127.0.0.1') return true;
  try {
    const link = await billing().paymentLinks.retrieve(linkId(), { expand: ['line_items'] });
    const items = link.line_items;
    const item = items?.data?.[0];
    const price = item?.price;
    return !!(link.livemode && link.active && link.url === settings.paymentUrl.href &&
      link.automatic_tax?.enabled && !link.allow_promotion_codes && !link.subscription_data?.trial_period_days &&
      !items?.has_more && items?.data?.length === 1 && item.quantity === 1 && !item.adjustable_quantity?.enabled &&
      price?.id === priceId() && price.currency === 'usd' && price.tax_behavior === 'exclusive' &&
      price.recurring?.interval === 'month' && price.recurring.interval_count === 1 &&
      price.unit_amount >= settings.minimumCents);
  } catch {
    return false;
  }
}

export async function grantPack(userId, payment, source) {
  const { budget, validPack } = aiConfig();
  if (!isUserId(userId) || !validPack) throw new Error('Invalid allowance');
  const sql = getSql();
  if (source === 'admin') {
    if (await hasUpgrade(userId)) return { duplicate: true };
    await sql`UPDATE ai_credits SET status = 'used_up' WHERE user_id = ${userId}
      AND source = 'admin' AND status = 'active' AND period_end <= NOW()`;
    const [credit] = await sql`INSERT INTO ai_credits (id, user_id, budget_micros, source)
      SELECT ${randomUUID()}, id, ${String(budget)}, 'admin' FROM users WHERE id = ${userId}
      ON CONFLICT DO NOTHING RETURNING id`;
    return credit || (await hasUpgrade(userId) ? { duplicate: true } : null);
  }
  const { subscription, invoice, intent, start, end, gross, tax, fee } = payment;
  const [credit] = await sql`
    INSERT INTO ai_credits (id, user_id, subscription_id, stripe_invoice_id, stripe_payment_intent,
      period_start, period_end, gross_cents, tax_cents, fee_cents, budget_micros, source)
    SELECT ${randomUUID()}, ${userId}, ${subscription}, ${invoice}, ${intent},
      to_timestamp(${start}), to_timestamp(${end}), ${gross}, ${tax}, ${fee}, ${String(budget)}, 'stripe'
    WHERE NOT EXISTS (SELECT 1 FROM ai_credits WHERE user_id = ${userId}
      AND period_start < to_timestamp(${end}) AND period_end > to_timestamp(${start}))
    ON CONFLICT DO NOTHING RETURNING id`;
  if (credit) await recordSystem('ai_purchase');
  else {
    const [existing] = await sql`SELECT id FROM ai_credits WHERE stripe_invoice_id = ${invoice}`;
    if (!existing) throw new Error('Overlapping allowance');
  }
  return credit || { duplicate: true };
}

export function isPackCheckout(session) {
  return !!linkId() && objectId(session.payment_link) === linkId();
}

const linePrice = line => objectId(line.pricing?.price_details?.price || line.price);
const subscriptionOf = invoice => objectId(invoice.parent?.subscription_details?.subscription || invoice.subscription);

async function applyInvoice(id, subscription) {
  if (!id || !subscription) throw new Error('Missing invoice reference');
  const sql = getSql();
  const [existing] = await sql`SELECT id FROM ai_credits WHERE stripe_invoice_id = ${id}`;
  if (existing) return;
  const [account] = await sql`SELECT * FROM ai_subscriptions WHERE id = ${subscription}`;
  // Invoice delivery can precede checkout. Ask Stripe to retry after binding.
  if (!account) throw new Error('Checkout pending');
  const stripe = billing();
  const inv = await stripe.invoices.retrieve(id, { expand: ['payments'] });
  const line = inv.lines?.data?.[0];
  const period = line?.period;
  const gross = inv.amount_paid;
  const subtotal = inv.total_excluding_tax;
  if (!inv.livemode || inv.id !== id || subscriptionOf(inv) !== subscription || objectId(inv.customer) !== account.customer_id ||
      inv.status !== 'paid' || inv.currency !== 'usd' || inv.amount_remaining !== 0 || gross !== inv.total ||
      !Number.isSafeInteger(gross) || !Number.isSafeInteger(subtotal) || subtotal < 10000 || gross < subtotal ||
      !['subscription_create', 'subscription_cycle'].includes(inv.billing_reason) ||
      inv.lines.has_more || inv.lines.data.length !== 1 || linePrice(line) !== priceId() || line.quantity !== 1 ||
      !Number.isSafeInteger(period?.start) || !Number.isSafeInteger(period?.end) ||
      (account.ended_at && period.start * 1000 >= new Date(account.ended_at).getTime()) ||
      period.end - period.start < 27 * 86400 || period.end - period.start > 32 * 86400) {
    throw new Error('Unexpected monthly invoice');
  }
  const paid = inv.payments?.data?.filter(p => p.status === 'paid') || [];
  const intent = objectId(paid[0]?.payment?.payment_intent);
  if (!intent || paid.length !== 1 || inv.payments.has_more || paid[0].amount_paid !== gross) throw new Error('Payment pending');
  const pi = await stripe.paymentIntents.retrieve(intent, { expand: ['latest_charge.balance_transaction'] });
  const charge = pi.latest_charge;
  const balance = charge?.balance_transaction;
  if (charge?.refunded || charge?.amount_refunded > 0) return;
  if (pi.status !== 'succeeded' || pi.currency !== 'usd' || pi.amount_received !== gross ||
      balance?.currency !== 'usd' || balance.amount !== gross || !Number.isSafeInteger(balance.fee) ||
      balance.fee < 0 || balance.net !== gross - balance.fee) throw new Error('Settlement details pending');
  // Honor paid months even if actual fees exceed the configured estimate.
  // The owner report shows any shortfall, never a reduced customer allowance.
  await grantPack(account.user_id, { subscription, invoice: id, intent, start: period.start,
    end: period.end, gross, tax: gross - subtotal, fee: balance.fee }, 'stripe');
}

export async function handlePackEvent(event) {
  const obj = event.data.object;
  if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type) && isPackCheckout(obj)) {
    if (obj.mode !== 'subscription' || obj.payment_status !== 'paid') return true;
    const user = obj.client_reference_id;
    const sub = objectId(obj.subscription);
    const customer = objectId(obj.customer);
    if (!isUserId(user) || !sub || !customer || !obj.id || !priceId()) throw new Error('Invalid checkout');
    const [bound] = await getSql()`INSERT INTO ai_subscriptions (id, user_id, stripe_session_id, customer_id)
      VALUES (${sub}, ${user}, ${obj.id}, ${customer})
      ON CONFLICT (id) DO UPDATE SET id = EXCLUDED.id
        WHERE ai_subscriptions.user_id = EXCLUDED.user_id AND ai_subscriptions.customer_id = EXCLUDED.customer_id
          AND ai_subscriptions.stripe_session_id = EXCLUDED.stripe_session_id RETURNING id`;
    if (!bound) throw new Error('Account mismatch');
    await applyInvoice(objectId(obj.invoice), sub);
    return true;
  }
  if (priceId() && ['invoice.paid', 'invoice.payment_failed'].includes(event.type) &&
      obj.lines?.data?.some(line => linePrice(line) === priceId())) {
    if (event.type === 'invoice.paid' && obj.status === 'paid' && obj.amount_paid > 0) {
      await applyInvoice(obj.id, subscriptionOf(obj));
    }
    return true;
  }
  if (priceId() && event.type === 'customer.subscription.deleted' &&
      obj.items?.data?.some(item => objectId(item.price) === priceId())) {
    const rows = await getSql()`UPDATE ai_subscriptions SET ended_at = COALESCE(ended_at, NOW()) WHERE id = ${obj.id} RETURNING id`;
    if (!rows.length) throw new Error('Checkout pending');
    return true;
  }
  if (event.type === 'charge.refunded' && obj.payment_intent && (linkId() || process.env.DATABASE_URL?.trim())) {
    const rows = await getSql()`UPDATE ai_credits SET status = 'refunded'
      WHERE stripe_payment_intent = ${objectId(obj.payment_intent)} RETURNING id`;
    return rows.length > 0;
  }
  return false;
}

export function allowance(pack) {
  if (!pack) return null;
  const money = BigInt(pack.budget_micros) - BigInt(pack.spent_micros) - BigInt(pack.reserved_micros);
  return { dollarsLeft: dollars(money), dollarsPercent: percent(money, pack.budget_micros),
    tokensUsed: Number(pack.tokens_used), periodEnd: pack.period_end };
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
    AND period_start <= NOW() AND period_end > NOW() ORDER BY period_start DESC, id LIMIT 1`;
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
        AND period_start <= NOW() AND period_end > NOW()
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
      tokens_used = tokens_used + ${tokens},
      tokens_reserved = 0, reserved_micros = 0, reservation_id = NULL, reserved_at = NULL,
      status = CASE WHEN status <> 'active' THEN status
        WHEN budget_micros - spent_micros - ${String(cost)} < ${String(minimum.cost)}
          THEN 'used_up' ELSE 'active' END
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
