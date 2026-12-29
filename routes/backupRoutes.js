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
import { protect, requireOwner } from '../middleware/auth.js';
import { decryptBackupPayload, encryptBackupPayload } from '../utils/backupCrypto.js';
import { logAudit } from '../utils/auditLogger.js';

const router = express.Router();
router.use(protect, requireOwner);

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
    const cols = decrypted?.collections;
    if (!cols || !Array.isArray(cols.invoices)) {
      return res.status(400).json({ message: 'Backup payload is missing required collections' });
    }

    const restoreCollection = async (Model, docs) => {
      if (!Array.isArray(docs)) return;
      await Model.deleteMany({});
      if (docs.length > 0) {
        await Model.insertMany(docs, { ordered: false });
      }
    };

    await Promise.all([
      restoreCollection(Settings, cols.settings),
      restoreCollection(Customer, cols.customers),
      restoreCollection(Supplier, cols.suppliers),
      restoreCollection(Product, cols.products),
      restoreCollection(Invoice, cols.invoices),
      restoreCollection(Purchase, cols.purchases),
      restoreCollection(Expense, cols.expenses),
      restoreCollection(Payment, cols.payments),
      restoreCollection(StockValuation, cols.stockValuations),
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

