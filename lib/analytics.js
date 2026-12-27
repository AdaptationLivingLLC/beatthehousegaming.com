// ============================================================
// lib/analytics.js — the site's own visit and event log
//
// Feeds the admin portal. One row per page view ("view") or milestone
// ("event": signup, email_confirmed, login, trial_start,
// membership_linked). No cookies and no stored IP address: unique
// visitors are counted with a one-way fingerprint that changes every
// day, so a person cannot be followed from one day to the next.
// Recording never throws; analytics must not break a page or a login.
// ============================================================

import { createHmac } from 'node:crypto';
import { getSql } from './db.js';
import { getClientIp } from './security.js';

const BOT = /bot|crawl|spider|slurp|preview|monitor|headless|lighthouse|curl|wget|python|scrapy|facebookexternalhit|pingdom|uptime/i;
const clip = (value, max) => (typeof value === 'string' && value ? value.slice(0, max) : null);

function describe(ua) {
  const device = /ipad|tablet|(android(?!.*mobile))/i.test(ua) ? 'Tablet' : /mobi|iphone|android/i.test(ua) ? 'Phone' : 'Computer';
  const browser = /edg\//i.test(ua) ? 'Edge' : /opr\/|opera/i.test(ua) ? 'Opera' : /firefox|fxios/i.test(ua) ? 'Firefox'
    : /chrome|crios/i.test(ua) ? 'Chrome' : /safari/i.test(ua) ? 'Safari' : 'Other';
  return { device, browser };
}

function referrerHost(raw, ownHost) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const host = new URL(raw).hostname.replace(/^www\./, '').toLowerCase();
    if (!host || host === String(ownHost || '').replace(/^www\./, '').split(':')[0]) return null;
    return host.slice(0, 100);
  } catch { return null; }
}

export async function record(req, kind, name, { referrer = null, source = null } = {}) {
  try {
    const ua = String(req.headers['user-agent'] || '');
    if (!ua || BOT.test(ua)) return;
    const day = new Date().toISOString().slice(0, 10);
    const visitor = createHmac('sha256', process.env.BTHG_HMAC_SECRET || 'bthg')
      .update(day + '|' + getClientIp(req) + '|' + ua).digest('hex').slice(0, 20);
    const { device, browser } = describe(ua);
    const country = clip(String(req.headers['x-vercel-ip-country'] || '').toUpperCase().replace(/[^A-Z]/g, ''), 2);
    await getSql()`
      INSERT INTO site_events (kind, name, referrer, source, country, device, browser, visitor)
      VALUES (${kind}, ${String(name).slice(0, 200)}, ${referrerHost(referrer, req.headers.host)}, ${clip(source, 60)},
              ${country}, ${device}, ${browser}, ${visitor})`;
  } catch (error) {
    console.error('[analytics] not recorded', error.name);
  }
}

/** A milestone with no browser behind it (for example a Stripe webhook). */
export async function recordSystem(name) {
  try {
    await getSql()`INSERT INTO site_events (kind, name) VALUES ('event', ${String(name).slice(0, 200)})`;
  } catch (error) {
    console.error('[analytics] not recorded', error.name);
  }
}

/** Page view sent by js/track.js. */
export async function recordView(req) {
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  if (!body || typeof body.p !== 'string' || !/^\/[\w\-./]{0,199}$/.test(body.p)) return;
  const path = body.p === '/index.html' ? '/' : body.p;
  await record(req, 'view', path, { referrer: body.r, source: typeof body.s === 'string' ? body.s.replace(/[^\w\-.]/g, '') : null });
}

// ---- Reports for the admin portal ----

const TZ = 'America/Phoenix';
const num = (rows, key = 'n') => rows.map(r => ({ ...r, [key]: Number(r[key]), ...(r.visitors !== undefined ? { visitors: Number(r.visitors) } : {}) }));

export async function overview(days) {
  const sql = getSql();
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const before = new Date(Date.now() - 2 * days * 86400000).toISOString();
  const [totals, previous, daily, pages, referrers, sources, countries, devices, browsers, events] = await Promise.all([
    sql`SELECT COUNT(*) AS views, COUNT(DISTINCT visitor) AS visitors FROM site_events WHERE kind = 'view' AND ts >= ${since}`,
    sql`SELECT COUNT(*) AS views, COUNT(DISTINCT visitor) AS visitors FROM site_events WHERE kind = 'view' AND ts >= ${before} AND ts < ${since}`,
    sql`SELECT to_char((ts AT TIME ZONE ${TZ})::date, 'YYYY-MM-DD') AS day, COUNT(*) AS n, COUNT(DISTINCT visitor) AS visitors
          FROM site_events WHERE kind = 'view' AND ts >= ${since} GROUP BY 1 ORDER BY 1`,
    sql`SELECT name AS label, COUNT(*) AS n, COUNT(DISTINCT visitor) AS visitors FROM site_events
         WHERE kind = 'view' AND ts >= ${since} GROUP BY 1 ORDER BY n DESC LIMIT 50`,
    sql`SELECT COALESCE(referrer, 'Direct / typed in') AS label, COUNT(*) AS n, COUNT(DISTINCT visitor) AS visitors FROM site_events
         WHERE kind = 'view' AND ts >= ${since} GROUP BY 1 ORDER BY n DESC LIMIT 50`,
    sql`SELECT source AS label, COUNT(*) AS n, COUNT(DISTINCT visitor) AS visitors FROM site_events
         WHERE kind = 'view' AND ts >= ${since} AND source IS NOT NULL AND source <> '' GROUP BY 1 ORDER BY n DESC LIMIT 50`,
    sql`SELECT COALESCE(country, 'Unknown') AS label, COUNT(*) AS n, COUNT(DISTINCT visitor) AS visitors FROM site_events
         WHERE kind = 'view' AND ts >= ${since} GROUP BY 1 ORDER BY n DESC LIMIT 50`,
    sql`SELECT COALESCE(device, 'Unknown') AS label, COUNT(*) AS n, COUNT(DISTINCT visitor) AS visitors FROM site_events
         WHERE kind = 'view' AND ts >= ${since} GROUP BY 1 ORDER BY n DESC`,
    sql`SELECT COALESCE(browser, 'Unknown') AS label, COUNT(*) AS n, COUNT(DISTINCT visitor) AS visitors FROM site_events
         WHERE kind = 'view' AND ts >= ${since} GROUP BY 1 ORDER BY n DESC`,
    sql`SELECT name AS label, COUNT(*) AS n FROM site_events WHERE kind = 'event' AND ts >= ${since} GROUP BY 1 ORDER BY n DESC`,
  ]);
  return {
    days,
    views: Number(totals[0].views), visitors: Number(totals[0].visitors),
    previousViews: Number(previous[0].views), previousVisitors: Number(previous[0].visitors),
    daily: num(daily), pages: num(pages), referrers: num(referrers), sources: num(sources),
    countries: num(countries), devices: num(devices), browsers: num(browsers), events: num(events),
  };
}

const DIMENSIONS = new Set(['page', 'referrer', 'source', 'country', 'device', 'browser', 'event', 'day']);

/** Everything about one page, source, country, device, browser or event. */
export async function detail(dim, value, days) {
  if (!DIMENSIONS.has(dim)) return null;
  const sql = getSql();
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const v = String(value).slice(0, 200);
  const nil = v === 'Direct / typed in' || v === 'Unknown';
  // One fixed filter, chosen by parameters (column names are never built from input).
  const rows = await sql`
    SELECT to_char((ts AT TIME ZONE ${TZ})::date, 'YYYY-MM-DD') AS day, to_char(ts AT TIME ZONE ${TZ}, 'YYYY-MM-DD HH24:MI') AS at,
           kind, name, referrer, source, country, device, browser, visitor
      FROM site_events
     WHERE ts >= ${since}
       AND ( (${dim} = 'page'     AND kind = 'view'  AND name = ${v})
          OR (${dim} = 'event'    AND kind = 'event' AND name = ${v})
          OR (${dim} = 'referrer' AND kind = 'view'  AND ((${nil} AND referrer IS NULL) OR referrer = ${v}))
          OR (${dim} = 'source'   AND kind = 'view'  AND source = ${v})
          OR (${dim} = 'day'      AND kind = 'view'  AND to_char((ts AT TIME ZONE ${TZ})::date, 'YYYY-MM-DD') = ${v})
          OR (${dim} = 'country'  AND kind = 'view'  AND ((${nil} AND country IS NULL) OR country = ${v}))
          OR (${dim} = 'device'   AND kind = 'view'  AND ((${nil} AND device IS NULL) OR device = ${v}))
          OR (${dim} = 'browser'  AND kind = 'view'  AND ((${nil} AND browser IS NULL) OR browser = ${v})) )
     ORDER BY ts DESC
     LIMIT 20000`;
  const tally = (key, fallback) => {
    const map = new Map();
    for (const r of rows) { const k = r[key] || fallback; map.set(k, (map.get(k) || 0) + 1); }
    return [...map].map(([label, n]) => ({ label, n })).sort((a, b) => b.n - a.n).slice(0, 15);
  };
  const byDay = new Map();
  for (const r of rows) {
    const d = byDay.get(r.day) || { day: r.day, n: 0, seen: new Set() };
    d.n++; d.seen.add(r.visitor); byDay.set(r.day, d);
  }
  return {
    dim, value: v, days, total: rows.length, visitors: new Set(rows.map(r => r.visitor)).size,
    daily: [...byDay.values()].map(d => ({ day: d.day, n: d.n, visitors: d.seen.size })).sort((a, b) => a.day.localeCompare(b.day)),
    pages: tally('name', 'Unknown'), referrers: tally('referrer', 'Direct / typed in'), countries: tally('country', 'Unknown'),
    devices: tally('device', 'Unknown'), browsers: tally('browser', 'Unknown'),
    recent: rows.slice(0, 60).map(r => ({ at: r.at, name: r.name, referrer: r.referrer || '', country: r.country || '', device: r.device || '', browser: r.browser || '' })),
  };
}
