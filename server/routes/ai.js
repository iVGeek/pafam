'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const XLSX = require('xlsx');
const router = express.Router();
const ai = require('../services/ai');
const auth = require('../services/auth');
const { createLimiter } = require('../services/rateLimit');

const UPLOAD_DIR = path.join(process.cwd(), 'data', 'uploads');
try { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); } catch (_) { /* exists */ }
const upload = multer({ dest: UPLOAD_DIR, limits: { fileSize: 15 * 1024 * 1024 } });

// Cap paid AI turns per signed-in user so a single session (or a stuck client
// retry loop) cannot run up the provider bill. Generous by default; set
// AI_RATE_LIMIT_PER_HOUR=0 to disable for a trusted single-user install.
const rawLimit = process.env.AI_RATE_LIMIT_PER_HOUR;
const parsedLimit = rawLimit == null ? 60 : Number(rawLimit);
const AI_LIMIT_PER_HOUR = Number.isFinite(parsedLimit) && parsedLimit >= 0 ? Math.floor(parsedLimit) : 60;
const chatLimiter = createLimiter({ max: AI_LIMIT_PER_HOUR, windowMs: 60 * 60 * 1000 });
function chatGuard(req, res, next) {
  if (AI_LIMIT_PER_HOUR === 0 || chatLimiter.consume(req.user.id)) return next();
  res.setHeader('Retry-After', '3600');
  return res.status(429).json({ error: 'AI request limit reached for this hour. Try again later.' });
}

// Is the assistant configured? The UI reads this to show or hide itself.
router.get('/ai/status', (req, res) => {
  res.json(ai.status());
});

// Live health check: provider reachable, configured models still exist and
// support tool calls, key credit, and free models that could replace a dead
// one. It makes outbound provider calls and returns account/credit details, so
// it is admin-only and rate-limited (1 per 5 minutes per admin).
const diagnoseLimiter = createLimiter({ max: 1, windowMs: 5 * 60 * 1000 });
router.get('/ai/diagnose', auth.requireRole('admin'), (req, res, next) => {
  if (!diagnoseLimiter.consume(req.user.id)) {
    res.setHeader('Retry-After', '300');
    return res.status(429).json({ error: 'AI diagnostics may be run once every 5 minutes.' });
  }
  Promise.resolve(ai.diagnose()).then((r) => res.json(r)).catch(next);
});

// One turn of the conversation. The model may call read tools and draft tools;
// drafts come back as proposals for the human to apply. Nothing is written here.
router.post('/ai/chat', chatGuard, async (req, res, next) => {
  try {
    const messages = (req.body && req.body.messages) || [];
    res.json(await ai.chat({ messages, role: req.user.role }));
  } catch (e) { next(e); }
});

function extractFileText(filePath, originalName) {
  const ext = String(path.extname(originalName || filePath) || '').toLowerCase();
  const textExt = new Set(['.txt', '.md', '.csv', '.tsv', '.json', '.xml', '.html', '.htm', '.log', '.yaml', '.yml']);
  if (textExt.has(ext)) {
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw.length > 60000 ? raw.slice(0, 60000) + '\n…[truncated]' : raw;
  }
  if (ext === '.xlsx' || ext === '.xls' || ext === '.xlsm' || ext === '.xlsb') {
    const wb = XLSX.readFile(filePath, { cellDates: false });
    const parts = [];
    const maxSheets = Math.min(wb.SheetNames.length, 3);
    for (let i = 0; i < maxSheets; i++) {
      const name = wb.SheetNames[i];
      const ws = wb.Sheets[name];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false });
      const limit = Math.min(rows.length, 120);
      parts.push(`Sheet: ${name} (showing ${limit} of ${rows.length} rows)`);
      for (let r = 0; r < limit; r++) {
        const row = (rows[r] || []).map((v) => String(v == null ? '' : v).replace(/\t|\n/g, ' ').trim());
        if (row.some((c) => c !== '')) parts.push(row.join('\t'));
      }
    }
    if (wb.SheetNames.length > maxSheets) parts.push(`… (${wb.SheetNames.length - maxSheets} more sheet(s) not shown)`);
    const text = parts.join('\n');
    return text.length > 60000 ? text.slice(0, 60000) + '\n…[truncated]' : text;
  }
  return null;
}

// Extract readable text from an attached file so the assistant can reason about it.
// Supports spreadsheets (xlsx/xls/csv) and text files. Never imports data.
router.post('/ai/read-file', chatGuard, upload.single('file'), async (req, res, next) => {
  const file = req.file;
  if (!file) return res.status(400).json({ error: 'No file uploaded.' });
  try {
    const text = extractFileText(file.path, file.originalname);
    if (text == null) {
      return res.json({
        ok: true,
        name: file.originalname,
        size: file.size,
        text: null,
        note: 'This file type cannot be read as text. The file name and size were provided to the assistant.',
      });
    }
    res.json({ ok: true, name: file.originalname, size: file.size, text });
  } catch (e) { next(e); }
  finally { try { fs.unlinkSync(file.path); } catch (_) { /* ignore */ } }
});

// The same turn, streamed as Server-Sent Events so the browser can paint the
// answer as it arrives: tool = a tool is running, delta = a text fragment,
// done = the finished reply plus proposals, error = something went wrong.
router.post('/ai/chat/stream', chatGuard, async (req, res) => {
  const messages = (req.body && req.body.messages) || [];
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event, data) => {
    if (closed || res.writableEnded) return;
    res.write('event: ' + event + '\n' + 'data: ' + JSON.stringify(data) + '\n\n');
  };
  let closed = false;
  // res 'close' = the client went away. req 'close' fires when the request
  // body has been read (much earlier), which would swallow every event.
  res.on('close', () => { closed = true; });
  try {
    const out = await ai.chat({
      messages,
      role: req.user.role,
      onEvent: (e) => {
        if (e.type === 'delta') send('delta', { text: e.text });
        else if (e.type === 'tool') send('tool', { name: e.name });
      },
    });
    send('done', { reply: out.reply, proposals: out.proposals, model: out.model });
  } catch (e) {
    send('error', { message: e.message, status: e.status || 500, code: e.code || null, failures: e.failures || null });
  }
  if (!res.writableEnded) res.end();
});

module.exports = router;
