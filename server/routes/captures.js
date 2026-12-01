'use strict';

const express = require('express');
const router = express.Router();
const multer = require('multer');
const { db, getSetting, audit } = require('../db');
const auth = require('../services/auth');
const { parseNote } = require('../../src/lib/notes');
const {
  plaudText, uploadTextProblem, contentTextProblem, webhookTextProblem,
} = require('../../src/lib/captureText');
const tasks = require('../services/tasks');
const { createLimiter } = require('../services/rateLimit');
const memUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// The webhook is public (shared-secret auth), so bound how many captures one
// source can write per hour. 0 disables for a trusted single-device install.
const rawWebhookCap = process.env.CAPTURE_WEBHOOK_PER_HOUR;
const parsedWebhookCap = rawWebhookCap == null ? 120 : Number(rawWebhookCap);
const WEBHOOK_CAP = Number.isFinite(parsedWebhookCap) && parsedWebhookCap >= 0 ? Math.floor(parsedWebhookCap) : 120;
const webhookLimiter = createLimiter({ max: WEBHOOK_CAP || Number.MAX_SAFE_INTEGER, windowMs: 60 * 60 * 1000 });

// Meeting naming convention (brief section 15):
//   CUSTOMERCODE-YYYYMMDD-STAFF  (e.g. CUST42-20261010-AL)
// Staff member and date are validated; unknown is flagged, never rejected.
const MEETING_RE = /^([A-Z0-9]+)-(\d{8})-([A-Z]{2,})$/i;
function meetingCheck(title) {
  const t = String(title || '').trim();
  const m = t.match(MEETING_RE);
  if (m) return { ok: true, customerCode: m[1], date: m[2], staff: m[3], reason: null };
  return { ok: false, customerCode: null, date: null, staff: null, reason: 'title should be CUSTOMER-YYYYMMDD-STAFF (e.g. CUST42-20261010-AL)' };
}

// Plaud exports are transcript + summary; SRT/VTT arrive as plain text.
// Extraction lives in src/lib/captureText.js so the text-only rules can be
// unit-tested without a database or HTTP server.

function insertCapture({ source, title, text, createdBy }) {
  const parsed = parseNote(text);
  const info = db.prepare(
    'INSERT INTO captures(source, title, raw_text, parsed_json, created_by) VALUES(?,?,?,?,?)'
  ).run(source || 'manual', title || null, text || '', JSON.stringify(parsed), createdBy || 'system');
  const id = Number(info.lastInsertRowid);
  // A note that contains a real lead signal gets an open follow-up task so it
  // cannot sit in the inbox unworked (brief section 15).
  const taskId = tasks.taskForCapture({ id, source, title }, parsed, createdBy);
  return { id, taskId };
}

// ---- Public webhook (device -> platform). Auth via shared secret. ----
// Plaud / reMarkable / Zapier / IFTTT can POST here.
router.post('/captures/webhook', (req, res) => {
  const secret = getSetting('capture_secret', '');
  const provided = (req.headers['x-capture-secret']) || (req.body && req.body.secret);
  if (!secret || provided !== secret) return res.status(401).json({ error: 'invalid capture secret' });
  const b = req.body || {};
  const text = b.text || b.transcript || b.content || b.note || '';
  if (!text) return res.status(400).json({ error: 'no text/transcript provided' });
  const rejected = webhookTextProblem(text);
  if (rejected) return res.status(rejected.status).json({ error: rejected.error });
  // Consume only on a valid, about-to-be-written capture: malformed bursts are
  // cheap, while each successful note writes a capture and may open a task.
  if (WEBHOOK_CAP > 0 && !webhookLimiter.consume(req.ip || 'unknown')) {
    res.setHeader('Retry-After', '3600');
    return res.status(429).json({ error: 'Capture webhook limit reached for this hour. Try again later.' });
  }
  const { id, taskId } = insertCapture({ source: b.source || 'webhook', title: b.title, text, createdBy: 'webhook' });
  audit('webhook', 'capture-ingest', 'capture', id, b.source || 'webhook');
  res.json({ ok: true, id, taskId });
});

// ---- Authenticated capture endpoints ----
router.get('/captures', auth.requireAuth, (req, res) => {
  const status = req.query.status || null;
  let sql = 'SELECT * FROM captures';
  const params = [];
  if (status) { sql += ' WHERE status = ?'; params.push(status); }
  sql += ' ORDER BY captured_at DESC LIMIT 500';
  const rows = db.prepare(sql).all(...params).map((r) => ({ ...r, parsed: r.parsed_json ? JSON.parse(r.parsed_json) : null }));
  res.json(rows);
});

// Plaud transcript/summary file import (brief section 15).
// Title defaults to the filename without extension; the meeting naming
// convention is validated and reported but never blocks ingest — an
// unconfirmed customer must not silently attach (flagged in the reply).
router.post('/captures/import-plaud', auth.requireRole('analyst'), memUpload.single('file'), (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Provide a transcript/summary file (field "file"): .txt, .md, .srt, .vtt or .json' });
    const rejected = uploadTextProblem(req.file.buffer, req.file.originalname);
    if (rejected) return res.status(rejected.status).json({ error: rejected.error });
    const title = (req.body && req.body.title) || req.file.originalname.replace(/\.[^.]+$/, '');
    const text = plaudText(req.file.buffer, req.file.originalname);
    if (!text.trim()) return res.status(400).json({ error: 'No readable text in that file — export the transcript (not just audio)' });
    const junk = contentTextProblem(text);
    if (junk) return res.status(junk.status).json({ error: junk.error });
    const check = meetingCheck(title);
    const products = parseNote(text);
    const { id, taskId } = insertCapture({ source: 'plaud-import', title, text, createdBy: req.user.username });
    audit(req.user.username, 'capture-plaud-import', 'capture', id, `${req.file.originalname} (${check.ok ? check.customerCode : 'unconfirmed customer'})`);
    res.json({
      ok: true, id, taskId,
      title, meeting: check,
      parsed: { productHints: (products.productHints || []).length, quantities: (products.quantities || []).length, prices: (products.prices || []).length, barcodes: (products.barcodes || []).length },
      hint: check.ok ? null : 'Confirm the customer before promoting this note to a demand.',
    });
  } catch (e) { next(e); }
});

router.post('/captures', auth.requireRole('analyst'), (req, res, next) => {
  try {
    const b = req.body || {};
    if (!b.text) return res.status(400).json({ error: 'text required' });
    const { id, taskId } = insertCapture({ source: b.source || 'manual', title: b.title, text: b.text, createdBy: req.user.username });
    audit(req.user.username, 'capture-create', 'capture', id, b.source || 'manual');
    res.json({ ok: true, id, taskId, capture: db.prepare('SELECT * FROM captures WHERE id = ?').get(id) });
  } catch (e) { next(e); }
});

router.get('/captures/:id', auth.requireAuth, (req, res) => {
  const r = db.prepare('SELECT * FROM captures WHERE id = ?').get(Number(req.params.id));
  if (!r) return res.status(404).json({ error: 'not found' });
  res.json({ ...r, parsed: r.parsed_json ? JSON.parse(r.parsed_json) : null });
});

// Promote a capture into a real demand.
router.post('/captures/:id/promote', auth.requireRole('buyer'), (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const cap = db.prepare('SELECT * FROM captures WHERE id = ?').get(id);
    if (!cap) return res.status(404).json({ error: 'capture not found' });
    const b = req.body || {};
    const parsed = cap.parsed_json ? JSON.parse(cap.parsed_json) : {};
    if (!b.customerId || !b.productId) return res.status(400).json({ error: 'customerId and productId required' });
    const quantity = Number(b.quantity != null ? b.quantity : (parsed.suggestedQuantity || 0)) || 0;
    const targetPrice = b.targetPrice != null ? Number(b.targetPrice) : (parsed.suggestedPrice != null ? Number(parsed.suggestedPrice) : null);
    const currency = b.currency || parsed.suggestedCurrency || 'USD';
    const neededBy = b.neededBy || (parsed.deadlines && parsed.deadlines[0]) || null;
    const info = db.prepare(
      `INSERT INTO demands(customer_id, product_id, status, quantity, unit, target_price, currency, needed_by, source, approved, notes,
         packaging_requirement, delivery_basis, destination, owner, evidence_link)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      Number(b.customerId), Number(b.productId), 'open', quantity,
      b.unit || null, targetPrice, currency, neededBy, 'note', b.approved ? 1 : 0,
      `From ${cap.source} capture #${id}: ${cap.title || ''}`,
      b.packagingRequirement || null, b.deliveryBasis || null, b.destination || null,
      b.owner || null, `capture:${id}`
    );
    const demandId = Number(info.lastInsertRowid);
    db.prepare("UPDATE captures SET status = 'promoted', demand_id = ? WHERE id = ?").run(demandId, id);
    // The note has now been actioned, so its follow-up task is done.
    tasks.closeForCapture(id, req.user.username, `Promoted to demand #${demandId}`);
    audit(req.user.username, 'capture-promote', 'capture', id, `demand ${demandId}`);
    res.json({ ok: true, demandId });
  } catch (e) { next(e); }
});

router.post('/captures/:id/ignore', auth.requireRole('analyst'), (req, res) => {
  const id = Number(req.params.id);
  db.prepare("UPDATE captures SET status = 'ignored' WHERE id = ?").run(id);
  tasks.closeForCapture(id, req.user.username, 'Capture ignored');
  audit(req.user.username, 'capture-ignore', 'capture', id);
  res.json({ ok: true });
});

router.delete('/captures/:id', auth.requireRole('buyer'), (req, res) => {
  const id = Number(req.params.id);
  db.prepare('DELETE FROM captures WHERE id = ?').run(id);
  audit(req.user.username, 'capture-delete', 'capture', id);
  res.json({ ok: true });
});

module.exports = router;
