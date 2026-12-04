'use strict';

const express = require('express');
const router = express.Router();
const { db, getSetting, setSetting, audit, settingsFor, isSensitiveSetting } = require('../db');
const { listSuppliers } = require('../services/suppliers');
const fx = require('../services/fx');
const analytics = require('../services/analytics');
const auth = require('../services/auth');

router.get('/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

let _dashCache = { at: 0, data: null };
function dashboardPayload() {
  const now = Date.now();
  if (_dashCache.data && (now - _dashCache.at) < 30000) return _dashCache.data;
  const summary = analytics.dashboardSummary(15);
  const data = {
    overview: analytics.overview(),
    opportunities: summary.opportunities.plausible,
    reviewItems: summary.opportunities.review,
    supplierStats: analytics.supplierStats(),
    wins: summary.wins,
  };
  _dashCache = { at: now, data };
  return data;
}

router.get('/dashboard', (req, res) => {
  res.json(dashboardPayload());
});

router.get('/suppliers', (req, res) => res.json(listSuppliers()));

const poolsSvc = require('../services/pools');
// Observed (deduplicated) supply pools (brief section 11). Viewer+.
router.get('/pools', (req, res) => res.json(poolsSvc.observedSupply({ limit: req.query.limit })));

const scorecardSvc = require('../services/supplierScorecard');
// Supplier scorecards (brief section 18): fill, on-time, claims, evidence, terms.
router.get('/supplier-scorecards', (req, res) => {
  if (req.query.code) {
    const r = scorecardSvc.scorecard(String(req.query.code));
    if (r.error) return res.status(404).json(r);
    return res.json(r);
  }
  res.json(scorecardSvc.scorecards());
});

router.post('/suppliers/:code', auth.requireRole('admin'), (req, res) => {
  const code = req.params.code;
  const b = req.body || {};
  const current = db.prepare('SELECT * FROM suppliers WHERE code = ?').get(code);
  if (!current) return res.status(404).json({ error: 'supplier not found' });
  const numOr = (v, fallback) => (v === undefined ? fallback : (v === null || v === '' ? null : Number(v)));
  db.prepare(
    `UPDATE suppliers SET name = ?, currency = ?, incoterm = ?, incoterm_place = ?,
       price_type = ?, default_discount_pct = ?, stock_country = ?, payment_terms = ?, active = ?,
       origin_country = ?, duty_pct = ?, freight_per_unit = ?, insurance_pct = ?,
       brokerage_per_unit = ?, handling_per_unit = ?, other_tax_pct = ?, recoverable_tax_pct = ?
     WHERE code = ?`
  ).run(
    b.name != null ? b.name : current.name,
    b.currency != null ? b.currency : current.currency,
    b.incoterm !== undefined ? b.incoterm : current.incoterm,
    b.incotermPlace !== undefined ? b.incotermPlace : current.incoterm_place,
    b.priceType != null ? b.priceType : current.price_type,
    b.defaultDiscount != null ? Number(b.defaultDiscount) : current.default_discount_pct,
    b.stockCountry !== undefined ? b.stockCountry : current.stock_country,
    b.paymentTerms !== undefined ? b.paymentTerms : current.payment_terms,
    b.active != null ? (b.active ? 1 : 0) : current.active,
    b.originCountry !== undefined ? b.originCountry : current.origin_country,
    numOr(b.dutyPct, current.duty_pct),
    numOr(b.freightPerUnit, current.freight_per_unit),
    numOr(b.insurancePct, current.insurance_pct),
    numOr(b.brokeragePerUnit, current.brokerage_per_unit),
    numOr(b.handlingPerUnit, current.handling_per_unit),
    numOr(b.otherTaxPct, current.other_tax_pct),
    numOr(b.recoverableTaxPct, current.recoverable_tax_pct),
    code
  );
  audit('user', 'update-supplier', 'supplier', code, JSON.stringify(b));
  res.json(db.prepare('SELECT * FROM suppliers WHERE code = ?').get(code));
});

router.post('/suppliers/:code/confirm-duty', auth.requireRole('analyst'), (req, res) => {
  const code = req.params.code;
  const current = db.prepare('SELECT * FROM suppliers WHERE code = ?').get(code);
  if (!current) return res.status(404).json({ error: 'supplier not found' });
  const b = req.body || {};
  const source = String(b.source || '').trim();
  if (!source) return res.status(400).json({ error: 'duty source (broker/adviser reference) is required' });
  db.prepare(
    `UPDATE suppliers SET duty_confirmed_by = ?, duty_confirmed_at = datetime('now'), duty_source = ? WHERE code = ?`
  ).run(req.user.username, source, code);
  audit(req.user.username, 'confirm-duty', 'supplier', code, source);
  res.json(db.prepare('SELECT * FROM suppliers WHERE code = ?').get(code));
});

router.get('/uploads', (req, res) => {
  res.json(db.prepare('SELECT * FROM uploads ORDER BY uploaded_at DESC').all());
});

router.get('/exceptions/summary', (req, res) => {
  // Counts by type + supplier for triage (dashboard chips + bulk filters).
  const open = db.prepare('SELECT COUNT(*) n FROM exceptions WHERE resolved = 0').get().n;
  const resolved = db.prepare('SELECT COUNT(*) n FROM exceptions WHERE resolved = 1').get().n;
  const byType = db.prepare(
    'SELECT type, COUNT(*) n FROM exceptions WHERE resolved = 0 GROUP BY type ORDER BY n DESC'
  ).all();
  const bySupplier = db.prepare(
    `SELECT COALESCE(o.supplier_code, '(unknown)') supplier, COUNT(*) n
       FROM exceptions e LEFT JOIN offers o ON o.id = e.offer_id
      WHERE e.resolved = 0 GROUP BY supplier ORDER BY n DESC`
  ).all();
  res.json({ open, resolved, byType, bySupplier });
});

router.get('/exceptions', (req, res) => {
  const resolved = req.query.resolved === '1' ? 1 : 0;
  const supplier = req.query.supplier;
  const type = req.query.type;
  const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
  const offset = Math.max(0, Number(req.query.offset) || 0);
  // Carry the source filename so a row number alone cannot be confused with
  // the same row in another upload from the same supplier.
  let sql = `SELECT e.*, o.description, o.gtin_source, o.source_row, o.supplier_code,
                    u.filename AS source_file, u.uploaded_at AS source_uploaded_at,
                    u.list_date AS source_list_date
             FROM exceptions e
             LEFT JOIN offers o ON o.id = e.offer_id
             LEFT JOIN uploads u ON u.id = o.upload_id
             WHERE e.resolved = ?`;
  const params = [resolved];
  if (supplier) { sql += ' AND o.supplier_code = ?'; params.push(supplier); }
  if (type) { sql += ' AND e.type = ?'; params.push(type); }
  sql += ' ORDER BY e.created_at DESC LIMIT ? OFFSET ?';
  res.json(db.prepare(sql).all(...params, limit, offset));
});

router.post('/exceptions/:id/resolve', auth.requireRole('analyst'), (req, res) => {
  const id = Number(req.params.id);
  // The sign-off name must come from the session, never the request body —
  // otherwise a caller can attribute a resolution to the client PO.
  const actor = req.user.username;
  db.prepare('UPDATE exceptions SET resolved = 1, resolved_by = ?, resolved_at = datetime(\'now\') WHERE id = ?')
    .run(actor, id);
  audit(actor, 'resolve-exception', 'exception', id);
  res.json({ ok: true });
});

// Bulk triage: resolve many at once (selected ids, or all matching
// supplier+type). Capped at 500. Analyst+.
router.post('/exceptions/resolve-many', auth.requireRole('analyst'), (req, res) => {
  const b = req.body || {};
  const actor = req.user.username;
  let ids = Array.isArray(b.ids) ? b.ids.map(Number).filter((n) => n > 0).slice(0, 500) : [];
  if (!ids.length && (b.supplier || b.type)) {
    const where = ['resolved = 0'];
    const params = [];
    if (b.supplier) { where.push('o.supplier_code = ?'); params.push(String(b.supplier)); }
    if (b.type) { where.push('e.type = ?'); params.push(String(b.type)); }
    ids = db.prepare(
      `SELECT e.id FROM exceptions e LEFT JOIN offers o ON o.id = e.offer_id
        WHERE ${where.join(' AND ')} LIMIT 500`
    ).all(...params).map((r) => r.id);
  }
  if (!ids.length) return res.status(400).json({ error: 'No open exceptions match (pass ids, or supplier/type)' });
  const stmt = db.prepare('UPDATE exceptions SET resolved = 1, resolved_by = ?, resolved_at = datetime(\'now\') WHERE id = ?');
  let n = 0;
  for (const id of ids) { stmt.run(actor, id); n += 1; }
  audit(actor, 'resolve-exceptions-bulk', 'exception', null, `${n} resolved` + (b.supplier ? ` (${b.supplier})` : '') + (b.type ? ` (${b.type})` : ''));
  res.json({ ok: true, resolved: n });
});

// Acceptance state is managed only through /api/acceptance so every change is
// validated and gets a dedicated audit entry. Keep it out of the generic
// settings round-trip (including the Settings screen's save-all form).
function isAcceptanceKey(key) { return String(key).startsWith('acceptance_'); }

router.get('/settings', (req, res) => {
  // Admins need the real webhook secret to configure devices; everyone else
  // gets a redacted value so a viewer cannot write to the public capture webhook.
  const isAdmin = Boolean(req.user && req.user.role === 'admin');
  const settings = settingsFor(isAdmin);
  for (const key of Object.keys(settings)) if (isAcceptanceKey(key)) delete settings[key];
  res.json(settings);
});

router.post('/settings', auth.requireRole('admin'), (req, res) => {
  const body = req.body || {};
  const managed = [];
  for (const [k, v] of Object.entries(body)) {
    if (isAcceptanceKey(k)) { managed.push(k); continue; }
    setSetting(k, v);
  }
  // The Settings screen round-trips every field, including the real
  // capture_secret. Never copy a secret into the audit trail: a later
  // /api/audit or AI list_audit read would disclose it to a viewer.
  const safe = {};
  for (const [k, v] of Object.entries(body)) {
    if (isAcceptanceKey(k)) continue;
    if (isSensitiveSetting(k)) { safe[k] = '[redacted]'; continue; }
    safe[k] = v;
  }
  if (managed.length) safe.acceptance_managed = 'use /api/acceptance: ' + managed.join(', ');
  audit(req.user.username, 'update-settings', 'settings', null, JSON.stringify(safe));
  res.json({ ok: true, ignoredAcceptanceKeys: managed });
});

router.get('/fx', (req, res) => res.json(fx.listRates()));
router.post('/fx', auth.requireRole('buyer'), (req, res) => {
  const { base, quote, rate, rateDate, source, booked } = req.body || {};
  if (!base || !quote || !rate) return res.status(400).json({ error: 'base, quote, rate required' });
  fx.setRate(base, quote, Number(rate), { rateDate, source, booked });
  res.json({ ok: true });
});

// The UI gates the audit route to admins; enforce the same rule on the API so
// a viewer cannot read it with a direct call even though the nav item is hidden.
router.get('/audit', auth.requireRole('admin'), (req, res) => {
  // Defence in depth: any legacy row written before this fix may still hold a
  // secret in its detail. Redact on read as well as on write.
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT 200').all();
  res.json(rows.map((r) => (
    r.action === 'update-settings' ? { ...r, detail: '[redacted]' } : r
  )));
});

module.exports = router;
