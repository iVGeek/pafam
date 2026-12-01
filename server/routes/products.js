'use strict';

const express = require('express');
const router = express.Router();
const { db, getSetting, audit } = require('../db');
const { compareProduct } = require('../services/comparison');
const auth = require('../services/auth');

router.get('/products', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 500);
  const offset = Number(req.query.offset) || 0;
  const where = [];
  const params = [];
  if (req.query.q) {
    where.push('(p.display_name LIKE ? OR p.canonical_gtin LIKE ? OR p.category LIKE ?)');
    const like = '%' + req.query.q + '%';
    params.push(like, like, like);
  }
  if (req.query.multi === '1') {
    where.push(`p.id IN (SELECT product_id FROM offers WHERE product_id IS NOT NULL GROUP BY product_id HAVING COUNT(DISTINCT supplier_code) > 1)`);
  }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = db.prepare(`SELECT COUNT(*) n FROM products p ${whereSql}`).get(...params).n;
  const rows = db.prepare(
    `SELECT p.*,
       (SELECT COUNT(*) FROM offers o WHERE o.product_id = p.id) AS offer_count,
       (SELECT COUNT(DISTINCT supplier_code) FROM offers o WHERE o.product_id = p.id) AS supplier_count
     FROM products p ${whereSql}
     ORDER BY supplier_count DESC, offer_count DESC, p.id
     LIMIT ? OFFSET ?`
  ).all(...params, limit, offset);
  res.json({ total, limit, offset, rows });
});

router.get('/products/:id', (req, res) => {
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(Number(req.params.id));
  if (!product) return res.status(404).json({ error: 'not found' });
  res.json(product);
});

router.get('/products/:id/compare', (req, res) => {
  const id = Number(req.params.id);
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
  if (!product) return res.status(404).json({ error: 'not found' });
  const result = compareProduct(id, { baseCurrency: req.query.base || getSetting('base_currency', 'USD') });
  res.json({ product, ...result });
});

// Alias management (staff brief §6): internal SKU / barcode aliases resolve to
// the same product. Analysts can add or remove aliases; every change is audited.
router.get('/products/:id/aliases', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'invalid product id' });
  const product = db.prepare('SELECT id FROM products WHERE id = ?').get(id);
  if (!product) return res.status(404).json({ error: 'product not found' });
  const rows = db.prepare(
    'SELECT id, product_id, alias_type, alias_value, packaging_level, units_per_case, source, verified, created_at FROM product_aliases WHERE product_id = ? ORDER BY id'
  ).all(id);
  res.json(rows);
});

router.post('/products/:id/aliases', auth.requireRole('analyst'), (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'invalid product id' });
  const product = db.prepare('SELECT id FROM products WHERE id = ?').get(id);
  if (!product) return res.status(404).json({ error: 'product not found' });
  const b = req.body || {};
  const aliasType = String(b.aliasType || '').trim();
  const aliasValue = String(b.aliasValue || '').trim();
  const allowedTypes = new Set(['gtin', 'case_gtin', 'sku', 'text']);
  if (!allowedTypes.has(aliasType)) return res.status(400).json({ error: 'aliasType must be gtin, case_gtin, sku or text' });
  if (!aliasValue) return res.status(400).json({ error: 'aliasValue is required' });
  const packagingLevel = b.packagingLevel ? String(b.packagingLevel).trim() : null;
  const unitsPerCase = b.unitsPerCase === undefined || b.unitsPerCase === null || b.unitsPerCase === ''
    ? null : Number(b.unitsPerCase);
  if (unitsPerCase !== null && (!Number.isFinite(unitsPerCase) || unitsPerCase <= 0)) {
    return res.status(400).json({ error: 'unitsPerCase must be a positive number' });
  }
  const verified = b.verified === true || b.verified === 1 || b.verified === '1' ? 1 : 0;
  try {
    const info = db.prepare(
      `INSERT INTO product_aliases (product_id, alias_type, alias_value, packaging_level, units_per_case, source, verified)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(id, aliasType, aliasValue, packagingLevel, unitsPerCase, 'manual', verified);
    audit(req.user.username, 'add-alias', 'product', id, `${aliasType}:${aliasValue}`);
    res.status(201).json({ id: Number(info.lastInsertRowid), productId: id, aliasType, aliasValue, packagingLevel, unitsPerCase, verified });
  } catch (e) {
    if (/UNIQUE/i.test(e.message)) return res.status(409).json({ error: 'alias already exists for this product' });
    throw e;
  }
});

router.delete('/products/:id/aliases/:aliasId', auth.requireRole('analyst'), (req, res) => {
  const id = Number(req.params.id);
  const aliasId = Number(req.params.aliasId);
  if (!Number.isInteger(id) || !Number.isInteger(aliasId)) return res.status(400).json({ error: 'invalid id' });
  const row = db.prepare('SELECT id FROM product_aliases WHERE id = ? AND product_id = ?').get(aliasId, id);
  if (!row) return res.status(404).json({ error: 'alias not found' });
  db.prepare('DELETE FROM product_aliases WHERE id = ?').run(aliasId);
  audit(req.user.username, 'remove-alias', 'product', id, `alias ${aliasId}`);
  res.json({ ok: true });
});

// Quick "find cheapest" by barcode.
router.get('/compare', (req, res) => {
  const raw = req.query.gtin;
  if (!raw) return res.status(400).json({ error: 'gtin required' });
  const gtin = require('../../src/lib/gtin');
  const g = gtin.analyse(raw);
  const product = g.valid
    ? db.prepare('SELECT * FROM products WHERE canonical_gtin = ?').get(g.canonical14)
    : null;
  if (!product) return res.json({ found: false, query: raw, analysis: g });
  const result = compareProduct(product.id, { baseCurrency: req.query.base || getSetting('base_currency', 'USD') });
  res.json({ found: true, query: raw, analysis: g, product, ...result });
});

// Merge two products (dedupe resolution). Reassigns every reference to the
// source before deleting it, all in one transaction: several dependent tables
// have product_id FKs with no cascade (quotes/orders/purchase_order_lines), so
// leaving one behind made the DELETE fail *after* the other moves had committed
// — a half-merged product with no source row to retry against.
const MERGE_TABLES = [
  'offers', 'product_aliases', 'inventory_lots', 'demands',
  'quotes', 'orders', 'price_history', 'purchase_order_lines',
  'alerts', 'shipment_allocations',
];
router.post('/products/merge', auth.requireRole('admin'), (req, res) => {
  const { from, to } = req.body || {};
  if (!from || !to) return res.status(400).json({ error: 'from and to required' });
  const srcId = Number(from);
  const dstId = Number(to);
  if (!Number.isInteger(srcId) || !Number.isInteger(dstId)) {
    return res.status(400).json({ error: 'from and to must be product ids' });
  }
  if (srcId === dstId) return res.status(400).json({ error: 'from and to must be different products' });
  const src = db.prepare('SELECT * FROM products WHERE id = ?').get(srcId);
  const dst = db.prepare('SELECT * FROM products WHERE id = ?').get(dstId);
  if (!src || !dst) return res.status(404).json({ error: 'product not found' });

  try {
    db.exec('BEGIN IMMEDIATE');
    for (const table of MERGE_TABLES) {
      db.prepare(`UPDATE ${table} SET product_id = ? WHERE product_id = ?`).run(dstId, srcId);
    }
    db.prepare('DELETE FROM products WHERE id = ?').run(srcId);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* already rolled back */ }
    return res.status(409).json({ error: 'merge failed; no changes applied: ' + e.message });
  }
  audit('user', 'merge-products', 'product', dstId, `merged ${srcId} -> ${dstId}`);
  res.json({ ok: true, merged: { from: srcId, to: dstId } });
});

module.exports = router;
