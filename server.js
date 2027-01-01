import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import connectDB from './config/db.js';
import { seedDefaults } from './utils/seedDefaults.js';
import authRoutes from './routes/authRoutes.js';
import settingsRoutes from './routes/settingsRoutes.js';
import customerRoutes from './routes/customerRoutes.js';
import productRoutes from './routes/productRoutes.js';
import invoiceRoutes from './routes/invoiceRoutes.js';
import dashboardRoutes from './routes/dashboardRoutes.js';
import supplierRoutes from './routes/supplierRoutes.js';
import accountsRoutes from './routes/accountsRoutes.js';
import backupRoutes from './routes/backupRoutes.js';
import receivablePayableRoutes from './routes/receivablePayableRoutes.js';
import { getJwtSecret } from './middleware/auth.js';
import { startScheduledBackups } from './services/scheduledBackup.js';

const app = express();
const PORT = process.env.PORT || 5000;
app.disable('x-powered-by');
if (
  process.env.TRUST_PROXY === '1' ||
  process.env.NODE_ENV === 'production' ||
  Boolean(process.env.RENDER)
) {
  app.set('trust proxy', 1);
}

function stripUnsafeMongoKeys(val) {
  if (Array.isArray(val)) return val.map(stripUnsafeMongoKeys);
  if (val && typeof val === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(val)) {
      if (k.startsWith('$') || k.includes('.')) continue;
      clean[k] = stripUnsafeMongoKeys(v);
    }
    return clean;
  }
  return val;
}

const allowedOrigins = (
  process.env.CLIENT_URL || 'http://localhost:5173,http://127.0.0.1:5173'
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
  })
);
app.use((req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'");
  next();
});
app.use('/api/backup/restore', express.json({ limit: '25mb' }));
app.use(express.json({ limit: '5mb' }));
app.use((req, res, next) => {
  if (req.body) req.body = stripUnsafeMongoKeys(req.body);
  if (req.query) req.query = stripUnsafeMongoKeys(req.query);
  if (req.params) req.params = stripUnsafeMongoKeys(req.params);
  next();
});

app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send('User-agent: *\nDisallow: /\n');
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'suzen-invoice-api' });
});

app.use('/api/auth', authRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/customers', customerRoutes);
app.use('/api/products', productRoutes);
app.use('/api/invoices', invoiceRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/suppliers', supplierRoutes);
app.use('/api/accounts', accountsRoutes);
app.use('/api/backup', backupRoutes);
app.use('/api/receivables-payables', receivablePayableRoutes);

app.use((req, res) => {
  res.status(404).json({ message: `Route not found: ${req.method} ${req.originalUrl}` });
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ message: 'Internal server error' });
});

async function startServer() {
  // Validate JWT secret upfront (fails fast in production if missing)
  getJwtSecret();
  await connectDB();
  await seedDefaults();
  startScheduledBackups();

  // Bind strictly to 127.0.0.1 so the API & database are never exposed to the internet
  const HOST = process.env.HOST || '127.0.0.1';
  app.listen(PORT, HOST, () => {
    console.log(`Suzen Invoice API running locally on http://${HOST}:${PORT}`);
  });
}

startServer();
