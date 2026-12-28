import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { setSqlForTests } from '../lib/db.js';

import { newUserId, startSession } from '../lib/accounts.js';
import { aiConfig, quote, dollars, grantPack, currentPack, reserve, settle, setAIForTests } from '../lib/ai.js';

for (const name of ['BTHG_JWT_SECRET', 'BTHG_HMAC_SECRET', 'STRIPE_WEBHOOK_SECRET', 'BTHG_STRIPE_WEBHOOK_SECRET',
  'STRIPE_SECRET_KEY', 'OPENAI_API_KEY']) process.env[name] = randomBytes(32).toString('hex');
delete process.env.DATABASE_URL;
Object.assign(process.env, {
  BTHG_DEV_SERVER: '1', BTHG_MEMBER_STORE: 'postgres', BTHG_AI_MODEL: 'local-test',
  BTHG_AI_PRICE_INPUT_PER_MTOK: '2.50', BTHG_AI_PRICE_OUTPUT_PER_MTOK: '11',
  BTHG_AI_PAYMENT_URL: 'https://buy.stripe.com/test_pack', BTHG_AI_PAYMENT_LINK_ID: 'plink_pack',
  BTHG_AI_BUDGET_USD: '30', BTHG_AI_TOKEN_CAP: '250000', BTHG_AI_ALLOW_PREDICTIONS: '0',
});

const pg = new PGlite();
for (const file of readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()) {
  let statement = '';
  for (const line of readFileSync('migrations/' + file, 'utf8').split('\n')) {
    if (!line.trim() || line.trim().startsWith('--')) continue;
    statement += line + '\n';
    if (line.trim().endsWith(';')) {
      await pg.query(statement);
      statement = '';
    }
  }
  assert.equal(statement, '');
}
async function sql(strings, ...values) {
  let text = strings[0];
  for (let i = 0; i < values.length; i++) text += '$' + (i + 1) + strings[i + 1];
  return (await pg.query(text, values)).rows;
}
setSqlForTests(sql);
const mail = [];
globalThis.__BTHG_DEV_MAIL__ = m => mail.push(m);

async function member(role = 'owner') {
  const id = newUserId();
  const [user] = await sql`INSERT INTO users (id, email, role, email_verified_at)
    VALUES (${id}, ${id + '@example.org'}, ${role}, NOW()) RETURNING *`;
  let cookie;
  await startSession({ getHeader() {}, setHeader(k, v) { cookie = String(v).split(';')[0]; } }, user);
  return { id, cookie, email: user.email };
}

async function funded() {
  const user = await member();
  const credit = await grantPack(user.id, null, 'admin');
  return { ...user, credit: credit.id };
}

test('migration 004 runs with the production splitter and fractional rates use integer math', async () => {
  assert.equal((await sql`SELECT * FROM ai_runs`).length, 0);
  assert.equal(dollars(quote(aiConfig(), 3, 1).cost), '0.000019');
  assert.equal(dollars(-30000000n), '-30.000000');
});

test('the database checks both limits, holds once, and releases a crashed run without double settlement', async () => {
  const { id, credit } = await funded();
  const hold = (cost, tokens) => reserve(id, credit, 'video', 1, { cost, tokens });
  assert.ok(!await hold(30000001n, 1));
  assert.ok(!await hold(1n, 250001));
  const first = await hold(30000000n, 250000);
  assert.ok(first);
  assert.ok(!await hold(1n, 1));
  await sql`UPDATE ai_credits SET reserved_at = NOW() - INTERVAL '121 seconds' WHERE id = ${credit}`;
  assert.equal(Number((await currentPack(id)).reserved_micros), 0);
  const next = await hold(30000000n, 250000);
  const charge = run => settle(run.id, { cost: 30000000n, tokens: 250000 }, { cost: 1n, tokens: 1 },
    { input_tokens: 100, output_tokens: 10 }, aiConfig(), 'Done.', null);
  assert.equal(await charge(first), false);
  assert.equal(await charge(next), true);
  assert.equal(await charge(next), false);
  const pack = await currentPack(id);
  assert.equal(Number(pack.spent_micros), 360);
  assert.equal(Number(pack.tokens_used), 110);
  assert.equal((await sql`SELECT error_code FROM ai_runs WHERE id = ${first.id}`)[0].error_code, 'expired');
});
