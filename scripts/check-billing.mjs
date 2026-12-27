// Run inside the deployment environment. Read-only and safe for private build logs.
// Only booleans and status codes are logged. No credentials or customer records.
import { getStripe } from '../lib/stripe.js';
import { getSql } from '../lib/db.js';

const flag = (name, value) => console.info('[billing]', name, value);
async function check(name, test) {
  try {
    flag(name, await test());
  } catch (error) {
    const code = error.code || error.sourceError?.cause?.code;
    const reason = /password authentication/i.test(error.message) ? 'database authentication'
      : /connection string|invalid url/i.test(error.message) ? 'connection format'
      : /endpoint.*(disabled|not found)|project.*disabled/i.test(error.message) ? 'inactive endpoint'
      : /fetch/i.test(error.message) ? 'network' : 'configuration';
    flag(name, 'unavailable ' + (Number(error.statusCode) || (/^[A-Z0-9_]{4,20}$/.test(code) ? code : reason)));
  }
}
flag('webhookSecretPresent', !!process.env.STRIPE_WEBHOOK_SECRET?.trim());
flag('resendConfigured', !!process.env.RESEND_API_KEY?.trim());
flag('neonHost', /[.]neon[.]tech$/i.test((() => { try { return new URL(process.env.DATABASE_URL.trim()).hostname; } catch { return ''; } })()));
flag('liveMode', /^[rs]k_live_/.test(process.env.STRIPE_SECRET_KEY || ''));
await Promise.all([
  check('database', async () => {
    const [schema] = await getSql()`SELECT to_regclass('public.access_keys') IS NOT NULL AS keys,
      to_regclass('public.revoked_sessions') IS NOT NULL AS revocations`;
    return { reachable: true, ...schema };
  }),
  check('mailDomain', async () => {
    const result = await fetch('https://api.resend.com/domains', {
      headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY.trim() },
    });
    if (!result.ok) return { readStatus: result.status };
    const data = await result.json();
    return { verified: data.data.some(d => d.name === 'beatthehousegaming.com' && d.status === 'verified') };
  }),
  check('account', async () => {
    const account = await getStripe().accounts.retrieveCurrent();
    return {
      charges: account.charges_enabled, payouts: account.payouts_enabled,
      cardPayments: account.capabilities?.card_payments === 'active',
      restricted: !!account.requirements?.disabled_reason,
      brandMatches: /beatthehousegaming|beat the house gaming|adaptationliving|adaptation living/i.test(
        [account.business_profile?.url, account.business_profile?.name,account.settings?.dashboard?.display_name].join(' '))
    };
  }),
  check('paymentLinks', async () => {
    const links = await getStripe().paymentLinks.list({limit:100});
    return { legacyLinkFound: links.data.some(l => l.url.endsWith('/28E14n41m1e9eCxeia9MY0d')) };
  }),
  check('portal', async () => {
    const configs = await getStripe().billingPortal.configurations.list({active:true, limit:100});
    return { configured: configs.data.some(c => c.login_page.enabled && c.features.subscription_cancel.enabled) };
  }),
  check('webhook', async () => {
    const endpoints = await getStripe().webhookEndpoints.list({limit:100});
    const endpoint = endpoints.data.find(e => e.url === 'https://beatthehousegaming.com/api/stripe-webhook');
    return { enabled: endpoint?.status === 'enabled',
      subscriptionEvents: !!endpoint?.enabled_events.some(e => e === '*' || e === 'customer.subscription.updated') };
  }),
]);
