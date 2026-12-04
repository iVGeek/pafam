'use strict';

const { db, getSetting, audit } = require('../db');
const trends = require('./trends');
const thresholds = require('./alertThresholds');

function toInt(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

// Insert an alert unless an identical one (same dedupe key) was raised within
// the dedupe window. Keeps a recurring condition from spamming the inbox.
function insertAlert(a, dedupeDays) {
  if (a.dedupeKey) {
    const recent = db.prepare(
      `SELECT id FROM alerts WHERE dedupe_key = ? AND created_at >= datetime('now', ?)`
    ).get(a.dedupeKey, `-${dedupeDays} days`);
    if (recent) return false;
  }
  db.prepare(
    `INSERT INTO alerts(type, severity, title, detail, product_id, supplier_code, dedupe_key)
     VALUES (?,?,?,?,?,?,?)`
  ).run(a.type, a.severity || 'info', a.title, a.detail || null,
    a.productId != null ? Number(a.productId) : null, a.supplierCode || null, a.dedupeKey || null);
  return true;
}

// Price movements beyond the configured threshold (per-brand/SKU aware, §13).
function priceChangeAlerts(globalThreshold, dedupeDays) {
  let created = 0;
  for (const m of trends.allTrends({ onlyChanged: true })) {
    const eff = thresholds.thresholdFor({ brand: m.brand, productId: m.productId, supplierCode: m.supplierCode }).priceChangePct;
    if (m.changePct == null || Math.abs(m.changePct) < eff) continue;
    const dir = m.changePct > 0 ? 'up' : 'down';
    const name = m.displayName || m.gtin;
    const ok = insertAlert({
      type: 'price_change',
      severity: trends.severityForChange(m.changePct, eff),
      title: `${m.supplierCode} price ${dir} ${Math.abs(m.changePct).toFixed(1)}% — ${name}`,
      detail: `Per-bottle cost moved from ${m.previous.unitCostBase} to ${m.latest.unitCostBase} (base ccy). List date ${m.latest.listDate || 'n/a'}. Threshold ${eff}% (${thresholds.thresholdFor({ brand: m.brand, productId: m.productId, supplierCode: m.supplierCode }).source}).`,
      productId: m.productId,
      supplierCode: m.supplierCode,
      dedupeKey: `price_change:${m.supplierCode}:${m.gtin}`,
    }, dedupeDays);
    if (ok) created++;
  }
  return created;
}

// Offers whose validity has lapsed.
function expiredOfferAlerts(dedupeDays) {
  const rows = db.prepare(
    `SELECT o.id, o.supplier_code, o.gtin_canonical, o.valid_until, o.product_id, p.display_name
     FROM offers o LEFT JOIN products p ON p.id = o.product_id
     WHERE o.valid_until IS NOT NULL AND o.valid_until != '' AND o.valid_until < date('now')
       AND o.status != 'ignored'`
  ).all();
  let created = 0;
  for (const o of rows) {
    const ok = insertAlert({
      type: 'offer_expired',
      severity: 'warning',
      title: `Offer expired ${o.valid_until} — ${o.supplier_code}`,
      detail: `${o.display_name || o.gtin_canonical || 'offer #' + o.id} was valid until ${o.valid_until}.`,
      productId: o.product_id,
      supplierCode: o.supplier_code,
      dedupeKey: `offer_expired:${o.id}`,
    }, dedupeDays);
    if (ok) created++;
  }
  return created;
}

// Matched offers with available stock at or below the low-stock threshold.
// Per-brand/SKU aware: an offer alerts if its quantity is at/below its own
// effective threshold (that needs a wider candidate set than one global cut).
function lowStockAlerts(globalThreshold, dedupeDays, cap = 100) {
  const rows = db.prepare(
    `SELECT o.id, o.supplier_code, o.gtin_canonical, o.available_quantity, o.product_id, p.display_name, p.brand
     FROM offers o JOIN products p ON p.id = o.product_id
     WHERE o.available_quantity IS NOT NULL
       AND o.available_quantity <= 500
       AND o.status != 'ignored'
     ORDER BY o.available_quantity ASC LIMIT ?`
  ).all(Math.max(cap, 500));
  let created = 0;
  for (const o of rows) {
    const eff = thresholds.thresholdFor({ brand: o.brand, productId: o.product_id, supplierCode: o.supplier_code }).lowStock;
    if (Number(o.available_quantity) > eff) continue;
    if (created >= cap) break;
    const ok = insertAlert({
      type: 'low_stock',
      severity: Number(o.available_quantity) <= 0 ? 'warning' : 'info',
      title: `Low stock (${o.available_quantity}) — ${o.supplier_code}`,
      detail: `${o.display_name || o.gtin_canonical || 'offer #' + o.id} has ${o.available_quantity} units available.`,
      productId: o.product_id,
      supplierCode: o.supplier_code,
      dedupeKey: `low_stock:${o.id}`,
    }, dedupeDays);
    if (ok) created++;
  }
  return created;
}

// The cheapest supplier for a product when the winner has changed between the
// previous and latest observations.
function newBestSupplierAlerts(dedupeDays) {
  const productIds = db.prepare(
    `SELECT DISTINCT product_id FROM price_history WHERE product_id IS NOT NULL`
  ).all().map((r) => r.product_id);
  let created = 0;
  for (const pid of productIds) {
    const perSupplier = trends.productTrends(pid).filter((t) => t.latest && t.previous);
    if (perSupplier.length < 2) continue;
    const bestOf = (key) => perSupplier
      .filter((t) => t[key])
      .sort((a, b) => a[key].unitCostBase - b[key].unitCostBase)[0];
    const nowBest = bestOf('latest');
    const wasBest = bestOf('previous');
    if (!nowBest || !wasBest || nowBest.supplierCode === wasBest.supplierCode) continue;
    const name = db.prepare('SELECT display_name FROM products WHERE id = ?').get(pid);
    const ok = insertAlert({
      type: 'new_best_supplier',
      severity: 'info',
      title: `New best supplier for ${name ? name.display_name : 'product #' + pid}`,
      detail: `Cheapest per-bottle cost moved from ${wasBest.supplierCode} to ${nowBest.supplierCode}.`,
      productId: pid,
      supplierCode: nowBest.supplierCode,
      dedupeKey: `new_best:${pid}:${nowBest.supplierCode}`,
    }, dedupeDays);
    if (ok) created++;
  }
  return created;
}

// Offers whose last stock confirmation is stale.
function staleConfirmationAlerts(dedupeDays) {
  const rows = db.prepare(
    `SELECT o.id, o.supplier_code, o.gtin_canonical, o.last_confirmed_at, o.product_id, p.display_name
     FROM offers o LEFT JOIN products p ON p.id = o.product_id
     WHERE o.last_confirmed_at IS NOT NULL AND o.last_confirmed_at != ''
       AND o.last_confirmed_at < date('now', '-30 days')
       AND o.status != 'ignored'`
  ).all();
  let created = 0;
  for (const o of rows) {
    const ok = insertAlert({
      type: 'stale_confirmation',
      severity: 'warning',
      title: `Stale stock confirmation - ${o.supplier_code}`,
      detail: `${o.display_name || o.gtin_canonical || 'offer #' + o.id} last confirmed ${o.last_confirmed_at}.`,
      productId: o.product_id,
      supplierCode: o.supplier_code,
      dedupeKey: `stale_confirmation:${o.id}`,
    }, dedupeDays);
    if (ok) created++;
  }
  return created;
}

// Inventory lots expiring within 30 days.
function expiringLotAlerts(dedupeDays) {
  const rows = db.prepare(
    `SELECT id, product_id, lot_reference, expiry_date, warehouse FROM inventory_lots
     WHERE expiry_date IS NOT NULL AND expiry_date != ''
       AND expiry_date <= date('now', '+30 days')`
  ).all();
  let created = 0;
  for (const l of rows) {
    const ok = insertAlert({
      type: 'expiring_lot',
      severity: 'warning',
      title: `Lot expiring ${l.expiry_date}`,
      detail: `Lot ${l.lot_reference || l.id} (${l.warehouse || 'warehouse'}) expires ${l.expiry_date}.`,
      productId: l.product_id,
      dedupeKey: `expiring_lot:${l.id}`,
    }, dedupeDays);
    if (ok) created++;
  }
  return created;
}

// Orders with outstanding balance past the customer due date.
function overdueCollectionAlerts(dedupeDays) {
  const rows = db.prepare(
    `SELECT id, ref, customer_id, customer_due_date, status FROM orders
     WHERE customer_due_date IS NOT NULL AND customer_due_date != ''
       AND customer_due_date < date('now')
       AND status NOT IN ('paid','cancelled')`
  ).all();
  let created = 0;
  for (const o of rows) {
    const ok = insertAlert({
      type: 'overdue_collection',
      severity: 'warning',
      title: `Overdue collection ${o.ref}`,
      detail: `Order ${o.ref} was due ${o.customer_due_date} and is still ${o.status}.`,
      dedupeKey: `overdue_collection:${o.id}`,
    }, dedupeDays);
    if (ok) created++;
  }
  return created;
}

// Demands expiring within 7 days.
function expiringWishlistAlerts(dedupeDays) {
  const rows = db.prepare(
    `SELECT id, product_id, customer_id, expiry_date, status FROM demands
     WHERE expiry_date IS NOT NULL AND expiry_date != ''
       AND expiry_date <= date('now', '+7 days')
       AND status IN ('wishlist','active request','quote')`
  ).all();
  let created = 0;
  for (const d of rows) {
    const ok = insertAlert({
      type: 'expiring_wishlist',
      severity: 'info',
      title: `Demand expiring ${d.expiry_date}`,
      detail: `Demand #${d.id} expires ${d.expiry_date}.`,
      productId: d.product_id,
      dedupeKey: `expiring_wishlist:${d.id}`,
    }, dedupeDays);
    if (ok) created++;
  }
  return created;
}

// Scan the catalogue and raise fresh alerts. Returns per-type counts.
function generateAlerts(opts = {}) {
  const threshold = toInt(getSetting('price_change_alert_pct', '10'), 10);
  const lowStockThreshold = toInt(getSetting('low_stock_threshold', '10'), 10);
  const dedupeDays = toInt(getSetting('alert_dedupe_days', '7'), 7);

  const result = {
    priceChange: priceChangeAlerts(threshold, dedupeDays),
    expired: expiredOfferAlerts(dedupeDays),
    lowStock: lowStockAlerts(lowStockThreshold, dedupeDays),
    newBest: newBestSupplierAlerts(dedupeDays),
    staleConfirmation: staleConfirmationAlerts(dedupeDays),
    expiringLot: expiringLotAlerts(dedupeDays),
    overdueCollection: overdueCollectionAlerts(dedupeDays),
    expiringWishlist: expiringWishlistAlerts(dedupeDays),
  };
  result.created = result.priceChange + result.expired + result.lowStock + result.newBest
    + result.staleConfirmation + result.expiringLot + result.overdueCollection + result.expiringWishlist;
  audit(opts.actor || 'system', 'alerts-refresh', 'alerts', null,
    `${result.created} raised (price ${result.priceChange}, expired ${result.expired}, low-stock ${result.lowStock}, new-best ${result.newBest}, stale ${result.staleConfirmation}, expiring-lot ${result.expiringLot}, overdue ${result.overdueCollection}, expiring-wishlist ${result.expiringWishlist})`);
  return result;
}

function listAlerts(opts = {}) {
  const limit = Math.min(toInt(opts.limit, 200), 1000);
  const where = opts.unreadOnly ? 'WHERE a.read = 0' : '';
  return db.prepare(
    `SELECT a.*, p.display_name
     FROM alerts a LEFT JOIN products p ON p.id = a.product_id
     ${where} ORDER BY a.read ASC, a.created_at DESC, a.id DESC LIMIT ?`
  ).all(limit);
}

function counts() {
  const total = db.prepare('SELECT COUNT(*) n FROM alerts').get().n;
  const unread = db.prepare('SELECT COUNT(*) n FROM alerts WHERE read = 0').get().n;
  const bySeverity = db.prepare("SELECT severity, COUNT(*) n FROM alerts WHERE read = 0 GROUP BY severity").all();
  const byType = db.prepare('SELECT type, COUNT(*) n FROM alerts GROUP BY type ORDER BY n DESC').all();
  return { total, unread, bySeverity, byType };
}

function markRead(id) {
  db.prepare('UPDATE alerts SET read = 1 WHERE id = ?').run(Number(id));
  return { ok: true };
}

function markAllRead() {
  const info = db.prepare('UPDATE alerts SET read = 1 WHERE read = 0').run();
  return { ok: true, updated: Number(info.changes) };
}

module.exports = { generateAlerts, listAlerts, counts, markRead, markAllRead };
