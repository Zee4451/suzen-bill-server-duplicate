import fs from 'fs/promises';
import path from 'path';
import Settings from '../models/Settings.js';
import Customer from '../models/Customer.js';
import Supplier from '../models/Supplier.js';
import Product from '../models/Product.js';
import Invoice from '../models/Invoice.js';
import Purchase from '../models/Purchase.js';
import Expense from '../models/Expense.js';
import Payment from '../models/Payment.js';
import StockValuation from '../models/StockValuation.js';
import AuditLog from '../models/AuditLog.js';
import ReceivablePayable from '../models/ReceivablePayable.js';
import { encryptBackupPayload } from '../utils/backupCrypto.js';

const DEFAULT_BACKUP_DIR = path.resolve(process.cwd(), 'backups');

export function getScheduledBackupConfig() {
  const passphrase = String(process.env.AUTO_BACKUP_PASSPHRASE || '').trim();
  const dir = process.env.AUTO_BACKUP_DIR
    ? path.resolve(process.env.AUTO_BACKUP_DIR)
    : DEFAULT_BACKUP_DIR;
  const intervalHours = Math.max(1, Number(process.env.AUTO_BACKUP_INTERVAL_HOURS) || 24);
  const keepCount = Math.max(1, Number(process.env.AUTO_BACKUP_KEEP) || 14);
  return {
    enabled: passphrase.length >= 8,
    passphrase,
    dir,
    intervalHours,
    keepCount,
  };
}

export async function runEncryptedBackupToDisk() {
  const cfg = getScheduledBackupConfig();
  if (!cfg.enabled) return { skipped: true, reason: 'AUTO_BACKUP_PASSPHRASE not configured (min 8 chars)' };

  await fs.mkdir(cfg.dir, { recursive: true });

  const [
    settings,
    customers,
    suppliers,
    products,
    invoices,
    purchases,
    expenses,
    payments,
    stockValuations,
    auditLogs,
    receivablePayables,
  ] = await Promise.all([
    Settings.find().select('-ownerPinHash').lean(),
    Customer.find().lean(),
    Supplier.find().lean(),
    Product.find().lean(),
    Invoice.find().lean(),
    Purchase.find().lean(),
    Expense.find().lean(),
    Payment.find().lean(),
    StockValuation.find().lean(),
    AuditLog.find().sort({ createdAt: -1 }).limit(1000).lean(),
    ReceivablePayable.find().lean(),
  ]);

  const snapshot = {
    version: 1,
    exportedAt: new Date().toISOString(),
    source: 'scheduled_backup',
    collections: {
      settings,
      customers,
      suppliers,
      products,
      invoices,
      purchases,
      expenses,
      payments,
      stockValuations,
      auditLogs,
      receivablePayables,
    },
  };

  const encrypted = encryptBackupPayload(snapshot, cfg.passphrase);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `suzen-auto-backup-${stamp}.json`;
  const fullPath = path.join(cfg.dir, filename);
  await fs.writeFile(fullPath, JSON.stringify(encrypted), 'utf8');

  // Rotate older backups
  const files = (await fs.readdir(cfg.dir))
    .filter((f) => f.startsWith('suzen-auto-backup-') && f.endsWith('.json'))
    .sort();
  while (files.length > cfg.keepCount) {
    const oldest = files.shift();
    await fs.unlink(path.join(cfg.dir, oldest)).catch(() => {});
  }

  return { skipped: false, file: filename, invoiceCount: invoices.length };
}

export async function getScheduledBackupStatus() {
  const cfg = getScheduledBackupConfig();
  let files = [];
  try {
    const entries = await fs.readdir(cfg.dir);
    const matching = entries
      .filter((f) => f.startsWith('suzen-auto-backup-') && f.endsWith('.json'))
      .sort();
    files = matching;
  } catch {
    files = [];
  }
  return {
    enabled: cfg.enabled,
    intervalHours: cfg.intervalHours,
    keepCount: cfg.keepCount,
    backupCount: files.length,
    latestBackupFile: files.length > 0 ? files[files.length - 1] : null,
  };
}

let backupTimer = null;

export function startScheduledBackups() {
  const cfg = getScheduledBackupConfig();
  if (!cfg.enabled || backupTimer) return;

  const intervalMs = cfg.intervalHours * 60 * 60 * 1000;
  backupTimer = setInterval(() => {
    runEncryptedBackupToDisk()
      .then((res) => {
        if (!res.skipped) {
          console.log(`Scheduled encrypted backup created: ${res.file} (${res.invoiceCount} invoices)`);
        }
      })
      .catch((err) => {
        console.error('Scheduled encrypted backup failed:', err.message);
      });
  }, intervalMs);

  // Don't keep Node alive solely for the backup timer
  if (typeof backupTimer.unref === 'function') {
    backupTimer.unref();
  }
  console.log(`Scheduled encrypted backups enabled (every ${cfg.intervalHours}h, keep ${cfg.keepCount})`);
}
