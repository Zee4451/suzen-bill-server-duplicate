import express from 'express';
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
import { protect, requireAdmin, requireOwner } from '../middleware/auth.js';
import { decryptBackupPayload, encryptBackupPayload } from '../utils/backupCrypto.js';
import { executeSafeRestore, validateBackupCollections } from '../utils/backupRestore.js';
import { getScheduledBackupStatus } from '../services/scheduledBackup.js';
import { logAudit } from '../utils/auditLogger.js';

const router = express.Router();
router.use(protect, requireAdmin, requireOwner);

// GET /api/backup/status
router.get('/status', async (req, res) => {
  try {
    const status = await getScheduledBackupStatus();
    return res.json(status);
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Failed to read backup status' });
  }
});

// POST /api/backup/export
router.post('/export', async (req, res) => {
  try {
    const { passphrase } = req.body;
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
      req.user.role === 'super_admin' ? ReceivablePayable.find().lean() : Promise.resolve([]),
    ]);

    const snapshot = {
      version: 1,
      exportedAt: new Date().toISOString(),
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
        ...(req.user.role === 'super_admin' ? { receivablePayables } : {}),
      },
    };

    const encrypted = encryptBackupPayload(snapshot, passphrase);
    await logAudit({
      user: req.user,
      action: 'CREATE',
      entityType: 'Settings',
      entityId: 'encrypted_backup',
      entityLabel: 'Encrypted Backup',
      summary: `Exported AES-256-GCM encrypted backup (${invoices.length} invoices, ${customers.length} customers)`,
    });

    return res.json(encrypted);
  } catch (error) {
    return res.status(400).json({ message: error.message || 'Failed to create encrypted backup' });
  }
});

// POST /api/backup/restore
router.post('/restore', async (req, res) => {
  try {
    const { backupData, passphrase } = req.body;
    const decrypted = decryptBackupPayload(backupData, passphrase);
    const cols = validateBackupCollections(decrypted);

    // Preserve live owner lock PIN credentials since backups intentionally omit ownerPinHash
    const currentSettings = await Settings.findOne({ key: 'company_settings' })
      .select('ownerPinHash ownerPinVersion')
      .lean();
    const sanitizedSettingsDocs = Array.isArray(cols.settings)
      ? cols.settings.map((doc) => ({
          ...doc,
          ...(doc.key === 'company_settings' && !doc.ownerPinHash && currentSettings?.ownerPinHash
            ? {
                ownerPinHash: currentSettings.ownerPinHash,
                ownerPinVersion: currentSettings.ownerPinVersion ?? 0,
              }
            : {}),
        }))
      : undefined;

    await executeSafeRestore([
      { name: 'settings', Model: Settings, docs: sanitizedSettingsDocs },
      { name: 'customers', Model: Customer, docs: cols.customers },
      { name: 'suppliers', Model: Supplier, docs: cols.suppliers },
      { name: 'products', Model: Product, docs: cols.products },
      { name: 'invoices', Model: Invoice, docs: cols.invoices },
      { name: 'purchases', Model: Purchase, docs: cols.purchases },
      { name: 'expenses', Model: Expense, docs: cols.expenses },
      { name: 'payments', Model: Payment, docs: cols.payments },
      { name: 'stockValuations', Model: StockValuation, docs: cols.stockValuations },
      ...(req.user.role === 'super_admin' && Array.isArray(cols.receivablePayables)
        ? [
            {
              name: 'receivablePayables',
              Model: ReceivablePayable,
              docs: cols.receivablePayables,
            },
          ]
        : []),
    ]);

    await logAudit({
      user: req.user,
      action: 'RESTORE',
      entityType: 'Settings',
      entityId: 'encrypted_restore',
      entityLabel: 'Encrypted Restore',
      summary: `Restored encrypted backup (${cols.invoices.length} invoices, ${cols.customers?.length || 0} customers)`,
    });

    return res.json({
      message: 'Encrypted backup restored successfully',
      counts: {
        invoices: cols.invoices.length,
        customers: cols.customers?.length || 0,
        suppliers: cols.suppliers?.length || 0,
        purchases: cols.purchases?.length || 0,
        expenses: cols.expenses?.length || 0,
        payments: cols.payments?.length || 0,
      },
    });
  } catch (error) {
    return res.status(400).json({ message: error.message || 'Failed to restore backup' });
  }
});

export default router;

