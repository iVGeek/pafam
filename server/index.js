'use strict';

require('./env').load();

const path = require('path');
const fs = require('fs');
const express = require('express');
const auth = require('./services/auth');
const { db } = require('./db');

const app = express();
const PORT = process.env.PORT || 4173;
const HOST = process.env.HOST || '0.0.0.0';

// Behind a hosting proxy (Render) so req.secure / client IPs are correct.
app.set('trust proxy', 1);

app.use(express.json({ limit: '5mb' }));

// CSRF guard for cookie-authenticated writes: SameSite=Lax already blocks most
// cross-site posts, but reject explicitly cross-origin writes when the
// browser tells us where the request came from.
app.use((req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (!origin) return next();
  try {
    const o = new URL(origin);
    if (o.host !== req.headers.host) return res.status(403).json({ error: 'cross-origin request rejected' });
  } catch (_) {
    return res.status(403).json({ error: 'cross-origin request rejected' });
  }
  next();
});

app.use(auth.parseCookies);
app.use(auth.attachUser);

// static UI
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
app.use(express.static(PUBLIC_DIR, {
  etag: true,
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html') || filePath.endsWith('.js') || filePath.endsWith('.css')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));

// Public auth endpoints (login/logout/me) + device webhook.
app.use('/api', require('./routes/auth'));
app.use('/api', require('./routes/captures'));

// Everything else requires an authenticated user, and a generated bootstrap
// password must be changed before anything else is reachable.
app.use('/api', auth.requireAuth);
app.use('/api', auth.requirePasswordChanged);

app.use('/api', require('./routes/meta'));
app.use('/api', require('./routes/acceptance'));
app.use('/api', require('./routes/imports'));
app.use('/api', require('./routes/offers'));
app.use('/api', require('./routes/products'));
app.use('/api', require('./routes/sourcing'));
app.use('/api', require('./routes/trading'));
app.use('/api', require('./routes/reservations'));
app.use('/api', require('./routes/tasks'));
app.use('/api', require('./routes/shipments'));
app.use('/api', require('./routes/alerts'));
app.use('/api', require('./routes/orders'));
app.use('/api', require('./routes/recommend'));
app.use('/api', require('./routes/purchase-plan'));
app.use('/api', require('./routes/placements'));
app.use('/api', require('./routes/kpis'));
app.use('/api', require('./routes/forecast'));
app.use('/api', require('./routes/export'));
app.use('/api', require('./routes/ai'));

// SPA fallback
app.get(/^(?!\/api).*/, (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// error handler
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || 'internal error' });
});

if (require.main === module) {
  // On a fresh (empty) database — e.g. first deploy to a new host — load the
  // supplier lists and demo data automatically. Disable with PTP_AUTO_SEED=false.
  const products = db.prepare('SELECT COUNT(*) n FROM products').get().n;
  if (products === 0 && process.env.PTP_AUTO_SEED !== 'false') {
    console.log('Empty database detected — seeding sample data...');
    try {
      const { seedData } = require('./seedData');
      const counts = seedData({ log: (m) => console.log('  ' + m) });
      console.log(`Seeded: ${counts.products} products, ${counts.offers} offers, ${counts.users} users.`);
    } catch (e) {
      console.error('Auto-seed failed:', e.message);
    }
  }

  const boot = auth.ensureBootstrapAdmin();
  if (boot.created) {
    console.log('============================================================');
    console.log(' Created bootstrap admin account:');
    console.log('   username: ' + boot.username);
    console.log('   password: ' + boot.password);
    if (boot.generated) {
      console.log(' This password was GENERATED (no PTP_ADMIN_PASS was set).');
      console.log(' The rest of the API is locked until you change it via');
      console.log(' POST /api/auth/password (Account > Change password).');
    }
    console.log(' Store it in a secret manager; do not commit it to source.');
    console.log('============================================================');
  }

  app.listen(PORT, HOST, () => {
    console.log(`Perfumes running at http://${HOST}:${PORT}`);
  });
}

module.exports = app;
