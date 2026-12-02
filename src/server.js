'use strict';
// Dashboard + scheduler. Start with: npm start
// Open: http://localhost:3000/?token=ADMIN_TOKEN
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { config, validate, getSettings, updateSettings, overridesActive } = require('./config');
const shopify = require('./shopify');
const pickup = require('./pickup');
const acpairs = require('./acpairs');
// Dashboard tab names that are also valid URL paths (e.g. /products, /ac) for shareable, refresh-safe links.
const TAB_PATHS = new Set(['overview', 'products', 'ac', 'reports', 'pickup', 'alerts', 'logs', 'settings', 'users', 'manual']);
const MANUAL_DIR = path.join(__dirname, '..', 'manual'); // optional folder for user-manual screenshots, served at /manual/<file>
const { logger, readLogFile, listLogDates, cleanupOldLogs } = require('./logger');
const { runSync, isRunning, loadState, readPartsList, listReports, readReport } = require('./sync');

try {
  validate({ needShopify: true, needServer: true });
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

// ---------- Scheduler ----------
function localParts(tz) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(f.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hhmm: `${p.hour === '24' ? '00' : p.hour}:${p.minute}` };
}

// Pickup order polling (no public URL needed). Independent of AUTO_SYNC: it only reads stock and tags/alerts short orders.
let lastPollRun = 0;
setInterval(() => {
  const m = config.pickupPollMinutes;
  if (!config.pickupRecheck || !m || m <= 0) return;
  if (Date.now() - lastPollRun < m * 60000 - 5000) return;
  lastPollRun = Date.now();
  pickup.pollNewOrders().catch((e) => logger.error('pickup_poll_failed', { error: e.message }));
}, 30000);

let nextScheduledAt = null;
let scheduleTimer = null;
function scheduleNext() {
  if (scheduleTimer) clearTimeout(scheduleTimer);
  const ms = config.sync.intervalMinutes * 60000;
  nextScheduledAt = new Date(Date.now() + ms).toISOString();
  scheduleTimer = setTimeout(async () => {
    if (!config.sync.autoSync) logger.skip('scheduled_run_skipped', { reason: 'AUTO_SYNC is off' });
    else await runSync({ mode: 'scheduled', trigger: 'schedule' }).catch((e) => logger.error('scheduled_run_crash', { error: e.message }));
    scheduleNext();
  }, ms);
}

// Nightly reconciliation (checks every minute; runs once per local day at/after RECONCILIATION_TIME).
// On the very first start, mark today as done so it doesn't fire immediately (startup sync covers it).
{
  const st = loadState();
  if (!st.lastReconciliationDate) {
    st.lastReconciliationDate = localParts(config.sync.timezone).date;
    require('./sync').saveState(st);
  }
}
setInterval(async () => {
  const { date, hhmm } = localParts(config.sync.timezone);
  const state = loadState();
  if (config.sync.autoSync && hhmm >= config.sync.reconciliationTime && state.lastReconciliationDate !== date && !isRunning()) {
    const s = await runSync({ mode: 'reconciliation', trigger: 'nightly' }).catch((e) => ({ aborted: true, error: e.message }));
    // Mark today done unless the run threw. NOTE: summary.skipped is a COUNT, not a boolean -
    // do not test s.skipped here or reconciliation re-fires every minute.
    if (!s.aborted) {
      const st = loadState();
      st.lastReconciliationDate = date;
      require('./sync').saveState(st);
    }
    cleanupOldLogs();
  }
}, 60000);

// ---------- HTTP ----------
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
// ---------- Sign-in (see auth.js) ----------
const auth = require('./auth');
const loginOn = () => auth.enabled();
const clientIp = (req) => auth.clientIp(req);
// Who is asking: { user, role } for a signed-in user, { user: 'admin-token', role: 'admin' } for scripts with the header.
// A request that reached the Node process directly from the same machine (loopback), judged by the RAW socket
// address only - never x-forwarded-for, which a client can fake. Used to keep the admin-token header internal.
function isLocalRequest(req) {
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  return ip === '127.0.0.1' || ip === '::1';
}
function whoami(req, url) {
  const headerOk = safeEqual(req.headers['x-admin-token'], config.server.adminToken);
  if (loginOn()) {
    // Login is active: the admin-token header still works for local scripts/cron on the server, but never from
    // outside, so a leaked token cannot bypass login over the internet. The ?token= URL is ignored entirely.
    if (headerOk && isLocalRequest(req)) return { user: 'admin-token', role: 'admin' };
    return auth.currentUser(req);
  }
  // No dashboard users set up yet (first run / dev): the token is the only lock, via header or ?token=.
  if (headerOk) return { user: 'admin-token', role: 'admin' };
  return safeEqual(url.searchParams.get('token'), config.server.adminToken) ? { user: 'admin-token', role: 'admin' } : null;
}
function ipAllowed(req) {
  const list = config.server.allowedIps;
  return !list.length || list.includes(clientIp(req));
}
// Security headers applied to every response (VAPT YKA-C-006). CSP allows the dashboard's own inline
// script/style and the Poppins webfont; HSTS is only sent once the app is served over HTTPS (HSTS flag).
const SEC_HEADERS = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: https://cdn.shopify.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
  ...(config.server.hsts ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
};
function redirect(res, to) {
  res.writeHead(303, { Location: to, 'Cache-Control': 'no-store', ...SEC_HEADERS });
  res.end();
}
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 5e6) req.destroy(); else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } });
  });
}
// Mask PII and server file paths before sending log entries to the dashboard (VAPT YKA-C-005 / C-007).
function maskString(s) {
  return String(s)
    .replace(/\/(?:home|root|var|opt|usr|tmp|mnt|srv|etc)\/[^\s"']*\/([^\s"'/]+)/g, '$1') // abs server path -> file name
    .replace(/([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '$1***@$2') // email -> a***@domain
    .replace(/\b(\d{1,3}\.\d{1,3})\.\d{1,3}\.\d{1,3}\b/g, '$1.x.x'); // IPv4 -> keep first two octets
}
function maskValue(v) {
  if (typeof v === 'string') return maskString(v);
  if (Array.isArray(v)) return v.map(maskValue);
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = maskValue(v[k]); return o; }
  return v;
}
function maskLogEntry(e) {
  const { ts, level, event, ...rest } = e;
  return { ts, level, event, ...maskValue(rest) };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/health') return send(res, 200, { ok: true });

  // Shopify webhook: orders/create -> pickup re-check. Verified by HMAC, not by ADMIN_TOKEN.
  if (req.method === 'POST' && url.pathname === '/webhooks/orders-create') {
    const raw = await readRaw(req).catch(() => Buffer.alloc(0));
    if (!pickup.verifyWebhook(raw, req.headers['x-shopify-hmac-sha256'])) {
      logger.warn('webhook_rejected', { reason: config.shopify.webhookSecret ? 'bad signature' : 'SHOPIFY_WEBHOOK_SECRET not set' });
      return send(res, 401, { error: 'invalid signature' });
    }
    send(res, 200, { ok: true }); // answer Shopify fast, work afterwards
    if (!config.pickupRecheck) return;
    let id = null;
    try { id = JSON.parse(raw.toString('utf8')).admin_graphql_api_id; } catch {}
    if (id) pickup.recheckOrder(id, { trigger: 'webhook' }).catch((e) => logger.error('pickup_recheck_failed', { orderId: id, error: e.message }));
    return;
  }

  if (!ipAllowed(req)) {
    logger.warn('access_blocked_ip', { ip: clientIp(req), path: url.pathname });
    return send(res, 403, url.pathname.startsWith('/api/') ? { error: 'forbidden' } : '<h3>Access denied</h3>', url.pathname.startsWith('/api/') ? 'application/json' : 'text/html');
  }

  if (loginOn() && (await auth.handlePages(req, res, url))) return;

  const me = whoami(req, url);
  if (!me) {
    if (loginOn() && req.method === 'GET' && !url.pathname.startsWith('/api/')) return redirect(res, '/login');
    if (url.pathname === '/') return send(res, 401, '<h3>Unauthorized. Open /?token=YOUR_ADMIN_TOKEN</h3>', 'text/html');
    return send(res, 401, { error: 'unauthorized' });
  }
  if (me.mustChange) {
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return redirect(res, '/change-password');
    return send(res, 403, { error: 'Set your own password first' });
  }
  // Viewers can look, not change anything
  if (req.method === 'POST' && me.role !== 'admin') return send(res, 403, { error: 'Your account is read-only. Ask an admin.' });
  try {
    // Dashboard is served at "/" and at a path per tab (/products, /ac, ...) so tab URLs are shareable.
    if (req.method === 'GET' && (url.pathname === '/' || TAB_PATHS.has(url.pathname.slice(1)))) return send(res, 200, dashboardHtml(), 'text/html');

    if (req.method === 'GET' && url.pathname === '/api/users') {
      if (me.role !== 'admin') return send(res, 403, { error: 'Admins only' });
      return send(res, 200, { users: auth.listUsers(), otp: auth.otpOn(), smtp: auth.smtpReady() });
    }
    if (req.method === 'POST' && url.pathname === '/api/users') {
      const r = await auth.userAction(me.user === 'admin-token' ? null : me, await readBody(req), req);
      return send(res, r.error ? 400 : 200, r);
    }

    if (req.method === 'GET' && url.pathname === '/api/settings') {
      return send(res, 200, { settings: getSettings(), running: !!isRunning() });
    }

    if (req.method === 'POST' && url.pathname === '/api/settings') {
      if (isRunning()) return send(res, 409, { error: 'A sync is running. Please save again in a minute.' });
      const body = await readBody(req);
      let changes;
      try {
        changes = updateSettings(body.values || {}, Array.isArray(body.reset) ? body.reset : []);
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
      if (Object.keys(changes).length) {
        shopify.resetCaches();
        if (changes.SYNC_INTERVAL_MINUTES) scheduleNext();
        logger.info('settings_changed', { by: 'dashboard', changes });
      }
      return send(res, 200, { ok: true, changes, settings: getSettings() });
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
      const state = loadState();
      let list = [];
      let listError = null;
      if (config.partsSource === 'csv') { try { list = readPartsList(); } catch (e) { listError = e.message; } }
      else list = Object.values(state.parts).map((p) => ({ sku: p.sku, partNumber: p.partNumber })); // tag / csv_tag: show synced snapshots
      return send(res, 200, {
        user: me.user === 'admin-token' ? null : me.user, role: me.role, loginOn: loginOn(),
        now: new Date().toISOString(),
        running: isRunning(),
        nextScheduledAt,
        config: {
          store: config.shopify.store, rooftopId: config.autoline.rooftopId, stockSource: config.stockSource,
          intervalMinutes: config.sync.intervalMinutes, reconciliationTime: config.sync.reconciliationTime,
          timezone: config.sync.timezone, dryRun: config.sync.dryRun, descriptionSync: config.descriptionSync,
          priceMode: config.priceMode, locationStockMap: config.locationStockMap, outletRooftops: config.outletRooftops,
          partsSource: config.partsSource, syncTag: config.syncTag, blockSaleAction: config.blockSaleAction,
          deliveryOnlyAction: config.deliveryOnlyAction, statusMetafields: config.statusMetafields, autoSync: config.sync.autoSync,
          overrides: overridesActive(), pickupRecheck: config.pickupRecheck, webhookSecretSet: !!config.shopify.webhookSecret, pickupPollMinutes: config.pickupPollMinutes, pickupPoll: pickup.pollInfo(),
          alertEmail: !!(config.alerts.emailTo.length && config.alerts.smtp.host),
        },
        autoline: { lastSuccessAt: state.autolineLastSuccessAt, downSince: state.autolineDownSince, outageAlertSent: state.outageAlertSent },
        lastRun: state.lastRun,
        lastReconciliation: state.lastReconciliation,
        draftedByApp: state.draftedByApp,
        listError,
        lastReport: state.lastReport ? { at: state.lastReport.at, mode: state.lastReport.mode, counts: state.lastReport.counts } : null,
        reports: listReports().slice(0, 30),
        pickupChecks: pickup.recentChecks(100),
        parts: list.map((p) => ({ ...p, ...(state.parts[p.sku] || {}) })),
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/logs') {
      // Security (VAPT YKA-C-003): audit logs are for admins only, enforced server-side.
      if (me.role !== 'admin') return send(res, 403, { error: 'Admins only' });
      const date = url.searchParams.get('date');
      // Security (VAPT YKA-C-003): bound the limit parameter.
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 300, 1), 500);
      const level = url.searchParams.get('level');
      const pick = level
        ? (date ? readLogFile(date, 1e6) : logger.recent(1e6)).filter((e) => e.level === level).slice(0, limit)
        : (date ? readLogFile(date, limit) : logger.recent(limit));
      // Security (VAPT YKA-C-005 / C-007): mask emails and IPs and hide absolute server paths in the dashboard view.
      return send(res, 200, { dates: listLogDates(), entries: pick.map(maskLogEntry) });
    }

    if (req.method === 'GET' && url.pathname === '/api/report') {
      const name = url.searchParams.get('name') || '';
      if (name === 'last') {
        const st = loadState();
        return send(res, 200, st.lastReport || { rows: [] });
      }
      const csv = readReport(name);
      if (!csv) return send(res, 404, { error: 'report not found' });
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store', ...SEC_HEADERS });
      return res.end('\uFEFF' + csv);
    }

    if (req.method === 'GET' && url.pathname === '/api/ac-pairs') {
      const { source, savedAt, pairs } = acpairs.list();
      const state = loadState();
      const vat = Number(config.priceVatPercent) || 0;
      const norm = (s) => String(s || '').trim().toUpperCase();
      const rows = [];
      const syncedFirstParts = new Set();
      // Index non-bundle component products by their Autoline part number, so each part in a bundle can be
      // enriched with the component product's name and image (all from existing snapshots, no extra calls).
      const compByPart = {};
      for (const s of Object.values(state.parts || {})) {
        if (s && s.partNumber && !(Array.isArray(s.bundle) && s.bundle.length >= 2)) {
          compByPart[norm(s.partNumber)] = { title: s.title || null, sku: s.sku || null, image: s.image || null };
        }
      }
      const partLabel = (pn) => (/-(?:O|ODU|OUT|OUTDOOR)$/i.test(pn) ? 'Outdoor' : /-(?:I|IDU|IN|INDOOR)$/i.test(pn) ? 'Indoor' : null);
      // 1) Every synced combined product (snapshot that carries a bundle of 2+ Autoline parts). Works for both
      //    modes and for any number of parts (indoor + outdoor, or more).
      for (const snap of Object.values(state.parts || {})) {
        if (!snap || !Array.isArray(snap.bundle) || snap.bundle.length < 2) continue;
        syncedFirstParts.add(norm(snap.bundle[0].partNumber));
        const parts = snap.bundle.map((b, i) => {
          const pn = norm(b.partNumber);
          const comp = compByPart[pn] || {};
          return {
            part: pn, stock: b.totalStockQty, price: b.price1,
            label: partLabel(pn) || (snap.bundle.length === 2 ? (i === 0 ? 'Indoor' : 'Outdoor') : 'Part ' + (i + 1)),
            productTitle: comp.title || null, productSku: comp.sku || null, image: comp.image || null,
          };
        });
        const install = Number(snap.installationCharge) || 0;
        const allPriced = parts.every((p) => Number(p.price) > 0);
        const partsSum = parts.reduce((a, p) => a + (Number(p.price) || 0), 0);
        const sub = partsSum + install;
        rows.push({
          sku: snap.sku, title: snap.title || null, image: snap.image || null,
          via: snap.keyVia || (snap.acList ? 'AC list' : 'combined'),
          combined: !snap.acList,
          parts,
          partsSum: Number(partsSum.toFixed(3)), installCharge: install || null, vatPercent: vat,
          subtotal: Number(sub.toFixed(3)),
          combinedStock: Math.min(...parts.map((p) => Number(p.stock) || 0)),
          combinedPrice: allPriced && sub > 0 ? Number((sub * (1 + vat / 100)).toFixed(3)) : null,
          vatAmount: allPriced && sub > 0 ? Number((sub * (vat / 100)).toFixed(3)) : null,
          status: snap.result === 'skipped' ? 'skipped' : (allPriced ? 'ok' : 'part_missing'),
          note: snap.note || '',
        });
      }
      // 2) AC pairs from the list that have not synced yet (pair mode), so they are visible before a run.
      for (const p of pairs) {
        if (syncedFirstParts.has(norm(p.indoor))) continue;
        rows.push({
          sku: p.sku || null, title: p.indoorName || p.name || null, image: null, via: 'AC list', combined: false,
          parts: [
            { part: norm(p.indoor), stock: null, price: null, label: 'Indoor', productTitle: p.indoorName || null, image: null },
            { part: norm(p.outdoor), stock: null, price: null, label: 'Outdoor', productTitle: p.outdoorName || null, image: null },
          ],
          partsSum: null, installCharge: null, vatPercent: vat, subtotal: null,
          combinedStock: null, combinedPrice: null, vatAmount: null, status: 'not_synced', note: 'not synced yet',
        });
      }
      return send(res, 200, { acMode: config.acMode, configuredPairs: pairs.length, source, savedAt, vatPercent: vat, installPart: config.installationPart, rows });
    }

    if (req.method === 'POST' && url.pathname === '/api/pickup-recheck') {
      const body = await readBody(req);
      const name = String(body.order || '').trim();
      if (!name) return send(res, 400, { error: 'order number missing' });
      const id = name.startsWith('gid://') ? name : await shopify.findOrderIdByName(name);
      if (!id) return send(res, 404, { error: `Order ${name} not found` });
      const r = await pickup.recheckOrder(id, { trigger: 'dashboard', force: true });
      return send(res, 200, r);
    }

    if (req.method === 'POST' && url.pathname === '/api/sync') {
      if (isRunning()) return send(res, 409, { error: 'A sync is already running' });
      const body = await readBody(req);
      const sku = body.sku ? String(body.sku).trim() : null;
      runSync({ mode: 'manual', trigger: 'dashboard', onlySku: sku }).catch((e) => logger.error('manual_run_crash', { error: e.message }));
      return send(res, 202, { started: true, sku });
    }

    // ---- Parts list CSV (for PARTS_SOURCE = csv or csv_tag) ----
    if (req.method === 'GET' && url.pathname === '/api/parts-list/example') {
      const csv = [
        'shopify_sku,autoline_part_number,delivery_only',
        'UHD65SLEDT,NKUHD65SLEDT,N',
        'NB202ST,,N',
        'AC18INOUT,PARTA+PARTB,N',
      ].join('\r\n') + '\r\n';
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="parts-list-example.csv"', 'Cache-Control': 'no-store', ...SEC_HEADERS });
      return res.end('﻿' + csv);
    }
    if (req.method === 'GET' && url.pathname === '/api/parts-list') {
      let count = 0, exists = false, error = null;
      try { count = readPartsList().length; exists = true; } catch (e) { error = e.message; }
      return send(res, 200, { exists, count, error, name: path.basename(config.sync.partsListFile) });
    }
    if (req.method === 'POST' && url.pathname === '/api/parts-list') {
      let raw = (await readRaw(req)).toString('utf8').replace(/^﻿/, '');
      const firstLine = (raw.split(/\r?\n/)[0] || '').toLowerCase();
      if (!firstLine.includes('shopify_sku'))
        return send(res, 400, { error: 'CSV first line (header) must include "shopify_sku". Columns: shopify_sku[,autoline_part_number][,delivery_only]' });
      if (!raw.endsWith('\n')) raw += '\n';
      const tmp = config.sync.partsListFile + '.tmp';
      fs.writeFileSync(tmp, raw);
      fs.renameSync(tmp, config.sync.partsListFile);
      let count = 0; try { count = readPartsList().length; } catch (e) {}
      logger.info('parts_list_uploaded', { by: me.user, count });
      return send(res, 200, { ok: true, count });
    }

    // ---- User manual ----
    if (req.method === 'GET' && url.pathname === '/api/manual') {
      return send(res, 200, manualDoc());
    }
    if (req.method === 'GET' && url.pathname.startsWith('/manual/')) {
      const name = url.pathname.slice('/manual/'.length);
      if (!/^[A-Za-z0-9._-]+\.(png|jpe?g|gif|webp|svg)$/i.test(name)) return send(res, 404, { error: 'not found' });
      const file = path.join(MANUAL_DIR, name);
      if (!fs.existsSync(file)) return send(res, 404, '', 'text/plain');
      const ext = name.split('.').pop().toLowerCase();
      const ct = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'no-store', ...SEC_HEADERS });
      return res.end(fs.readFileSync(file));
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    logger.error('http_error', { path: url.pathname, error: e.message });
    return send(res, 500, { error: e.message });
  }
});

server.listen(config.server.port, config.server.host, () => {
  logger.info('server_started', {
    url: `http://${config.server.host === '0.0.0.0' ? 'localhost' : config.server.host}:${config.server.port}/?token=****`,
    intervalMinutes: config.sync.intervalMinutes, dryRun: config.sync.dryRun,
  });
  if (overridesActive().length) logger.info('settings_overrides_active', { keys: overridesActive(), note: 'set from dashboard (settings.json), these win over .env' });
  cleanupOldLogs();
  setTimeout(() => {
    if (!config.sync.autoSync) return logger.skip('startup_run_skipped', { reason: 'AUTO_SYNC is off' });
    runSync({ mode: 'scheduled', trigger: 'startup' }).catch(() => {});
  }, 5000);
  scheduleNext();
});

// ---------- Dashboard page (src/dashboard.html) ----------
const DASHBOARD_FILE = path.join(__dirname, 'dashboard.html');
let dashCache = null;
function dashboardHtml() {
  if (!dashCache || process.env.NODE_ENV !== 'production') dashCache = fs.readFileSync(DASHBOARD_FILE, 'utf8');
  return dashCache;
}

// ---------- User manual (src/manual.json) ----------
const MANUAL_FILE = path.join(__dirname, 'manual.json');
let manualCache = null;
function manualDoc() {
  if (!manualCache || process.env.NODE_ENV !== 'production') {
    try { manualCache = JSON.parse(fs.readFileSync(MANUAL_FILE, 'utf8')); }
    catch (e) { manualCache = { sections: [{ id: 'error', title: 'Manual', body: '<p>Manual file not found.</p>' }] }; }
  }
  return manualCache;
}
