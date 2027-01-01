import express from 'express';
import Invoice from '../models/Invoice.js';
import Customer from '../models/Customer.js';
import Supplier from '../models/Supplier.js';
import Purchase from '../models/Purchase.js';
import Expense from '../models/Expense.js';
import Payment from '../models/Payment.js';
import StockValuation from '../models/StockValuation.js';
import AuditLog from '../models/AuditLog.js';
import { protect, requireAdmin, requireOwner } from '../middleware/auth.js';
import { getIndianFinancialYear, getFinancialYearYmdBounds } from '../utils/financialYear.js';
import { diffDaysYmd, getYmdParts, normalizeYmd, todayYmd } from '../utils/dateUtils.js';
import { formatItemUnitCount, normalizeUnit } from '../utils/unitHelpers.js';
import {
  computeDueDate,
  computeStockSummary,
  recalculateInvoicePaymentStatus,
  recalculatePurchasePaymentStatus,
  resolvePaymentStatus,
  round2,
} from '../utils/accountingHelpers.js';
import { diffObjects, logAudit } from '../utils/auditLogger.js';

const router = express.Router();
router.use(protect, requireOwner);

const FY_MONTHS = [
  { month: 4, label: 'Apr' },
  { month: 5, label: 'May' },
  { month: 6, label: 'Jun' },
  { month: 7, label: 'Jul' },
  { month: 8, label: 'Aug' },
  { month: 9, label: 'Sep' },
  { month: 10, label: 'Oct' },
  { month: 11, label: 'Nov' },
  { month: 12, label: 'Dec' },
  { month: 1, label: 'Jan' },
  { month: 2, label: 'Feb' },
  { month: 3, label: 'Mar' },
];

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildDateFilter(field, from, to, fy) {
  const filter = {};
  const fromYmd = normalizeYmd(from);
  const toYmd = normalizeYmd(to);
  if (fromYmd || toYmd) {
    filter[field] = {};
    if (fromYmd) filter[field].$gte = fromYmd;
    if (toYmd) filter[field].$lte = toYmd;
  } else if (fy) {
    filter.financialYear = String(fy).trim();
  }
  return filter;
}

// ==================== RECEIVABLES & AGEING ====================

// GET /api/accounts/receivables?fy=&status=&q=
router.get('/receivables', protect, async (req, res) => {
  try {
    const { fy = '', status = '', q = '' } = req.query;
    const filter = {
      isDeleted: false,
      isCancelled: { $ne: true },
    };
    if (fy) filter.financialYear = String(fy).trim();
    if (q.trim()) {
      filter.$or = [
        { serialNumber: { $regex: escapeRegex(q.trim()), $options: 'i' } },
        { 'customer.name': { $regex: escapeRegex(q.trim()), $options: 'i' } },
      ];
    }

    const [rawInvoices, customers, advancePayments] = await Promise.all([
      Invoice.find(filter).sort({ financialYear: -1, serialNumeric: -1, invoiceDate: -1, createdAt: -1 }),
      Customer.find().select('name phone creditDays'),
      Payment.find({
        type: 'receipt',
        isDeleted: false,
        $or: [{ isAdvance: true }, { invoiceId: null }],
      }),
    ]);

    const customerById = new Map(customers.map((c) => [String(c._id), c]));
    const customerByName = new Map(
      customers.map((c) => [c.name.trim().toLowerCase(), c])
    );

    const today = todayYmd();
    const ageing = {
      bucket0_30: 0,
      bucket31_60: 0,
      bucket61_90: 0,
      bucket90Plus: 0,
      totalPending: 0,
      totalOverdue: 0,
      totalCollected: 0,
      totalAdvances: 0,
    };

    for (const adv of advancePayments) {
      ageing.totalAdvances = round2(ageing.totalAdvances + (Number(adv.amount) || 0));
    }

    const bills = [];
    for (const doc of rawInvoices) {
      const inv = doc.toObject();
      const cust =
        (inv.customerId && customerById.get(String(inv.customerId))) ||
        customerByName.get(String(inv.customer?.name || '').trim().toLowerCase());

      const creditDays = cust?.creditDays ?? 30;
      const invYmd = normalizeYmd(inv.invoiceDate);
      const dueDate = normalizeYmd(inv.dueDate) || computeDueDate(invYmd, creditDays);
      const resolved = resolvePaymentStatus({
        totalAmount: inv.grandTotal,
        paidAmount: inv.paidAmount || 0,
        dueDate,
        isCancelled: inv.isCancelled,
      });

      const ageDays = Math.max(0, diffDaysYmd(invYmd, today));
      const overdueDays = dueDate
        ? Math.max(0, diffDaysYmd(dueDate, today))
        : 0;

      ageing.totalCollected = round2(ageing.totalCollected + resolved.paidAmount);

      if (resolved.balanceDue > 0.005) {
        ageing.totalPending = round2(ageing.totalPending + resolved.balanceDue);
        if (resolved.paymentStatus === 'Overdue') {
          ageing.totalOverdue = round2(ageing.totalOverdue + resolved.balanceDue);
        }
        if (ageDays <= 30) {
          ageing.bucket0_30 = round2(ageing.bucket0_30 + resolved.balanceDue);
        } else if (ageDays <= 60) {
          ageing.bucket31_60 = round2(ageing.bucket31_60 + resolved.balanceDue);
        } else if (ageDays <= 90) {
          ageing.bucket61_90 = round2(ageing.bucket61_90 + resolved.balanceDue);
        } else {
          ageing.bucket90Plus = round2(ageing.bucket90Plus + resolved.balanceDue);
        }
      }

      if (status && resolved.paymentStatus !== status) {
        continue;
      }

      bills.push({
        ...inv,
        dueDate,
        creditDays,
        customerPhone: cust?.phone || '',
        paidAmount: resolved.paidAmount,
        balanceDue: resolved.balanceDue,
        paymentStatus: resolved.paymentStatus,
        ageDays,
        overdueDays,
      });
    }

    return res.json({ bills, ageing });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load receivables', error: error.message });
  }
});

// ==================== PAYMENTS & RECEIPTS ====================

// GET /api/accounts/payments
router.get('/payments', protect, async (req, res) => {
  try {
    const { type = '', partyType = '', mode = '', from = '', to = '', fy = '' } = req.query;
    const filter = {
      isDeleted: false,
      ...buildDateFilter('paymentDate', from, to, fy),
    };
    if (type) filter.type = type;
    if (partyType) filter.partyType = partyType;
    if (mode) filter.mode = mode;

    const payments = await Payment.find(filter)
      .sort({ paymentDate: -1, createdAt: -1 })
      .limit(500);
    return res.json(payments);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to fetch payments', error: error.message });
  }
});

// POST /api/accounts/payments
router.post('/payments', protect, async (req, res) => {
  try {
    const {
      type = 'receipt',
      paymentDate,
      partyType,
      customerId = null,
      supplierId = null,
      partyName,
      invoiceId = null,
      purchaseId = null,
      isAdvance = false,
      amount,
      mode = 'Cash',
      referenceNumber = '',
      note = '',
    } = req.body;

    const numAmount = round2(Number(amount) || 0);
    if (numAmount <= 0) {
      return res.status(400).json({ message: 'Payment amount must be greater than zero' });
    }

    const pDate = normalizeYmd(paymentDate) || todayYmd();
    const financialYear = getIndianFinancialYear(pDate);

    let resolvedPartyType = partyType || (type === 'payment' ? 'supplier' : 'customer');
    let resolvedPartyName = String(partyName || '').trim();
    let resolvedCustomerId = customerId || null;
    let resolvedSupplierId = supplierId || null;
    let invoiceSerial = '';
    let purchaseBillNumber = '';

    if (invoiceId) {
      const inv = await Invoice.findById(invoiceId);
      if (!inv || inv.isDeleted) {
        return res.status(404).json({ message: 'Linked invoice not found' });
      }
      if (inv.isCancelled) {
        return res.status(400).json({ message: 'Cannot record payment on a cancelled invoice' });
      }
      const currentBalance = round2(Math.max(0, (inv.grandTotal || 0) - (inv.paidAmount || 0)));
      if (numAmount > currentBalance + 0.01) {
        return res.status(400).json({
          message: `Amount exceeds invoice balance due (₹${currentBalance.toFixed(2)}). Record excess as a Customer Advance.`,
        });
      }
      resolvedPartyType = 'customer';
      resolvedCustomerId = inv.customerId || resolvedCustomerId;
      resolvedPartyName = resolvedPartyName || inv.customer?.name || '';
      invoiceSerial = inv.serialNumber;
    } else if (purchaseId) {
      const pur = await Purchase.findById(purchaseId);
      if (!pur || pur.isDeleted) {
        return res.status(404).json({ message: 'Linked purchase not found' });
      }
      if (pur.isCancelled) {
        return res.status(400).json({ message: 'Cannot record payment on a cancelled purchase' });
      }
      const currentBalance = round2(Math.max(0, (pur.totalAmount || 0) - (pur.paidAmount || 0)));
      if (numAmount > currentBalance + 0.01) {
        return res.status(400).json({
          message: `Amount exceeds purchase balance due (₹${currentBalance.toFixed(2)}). Record excess as a Supplier Advance.`,
        });
      }
      resolvedPartyType = 'supplier';
      resolvedSupplierId = pur.supplierId || resolvedSupplierId;
      resolvedPartyName = resolvedPartyName || pur.supplierName || '';
      purchaseBillNumber = pur.billNumber;
    }

    if (!resolvedPartyName && resolvedCustomerId) {
      const cust = await Customer.findById(resolvedCustomerId).select('name');
      if (cust) resolvedPartyName = cust.name;
    }
    if (!resolvedPartyName && resolvedSupplierId) {
      const sup = await Supplier.findById(resolvedSupplierId).select('name');
      if (sup) resolvedPartyName = sup.name;
    }

    if (!resolvedPartyName) {
      return res.status(400).json({ message: 'Customer or supplier is required' });
    }

    const payment = await Payment.create({
      type: type === 'payment' ? 'payment' : 'receipt',
      paymentDate: pDate,
      financialYear,
      partyType: resolvedPartyType,
      customerId: resolvedCustomerId,
      supplierId: resolvedSupplierId,
      partyName: resolvedPartyName,
      invoiceId: invoiceId || null,
      invoiceSerial,
      purchaseId: purchaseId || null,
      purchaseBillNumber,
      isAdvance: Boolean(isAdvance || (!invoiceId && !purchaseId)),
      amount: numAmount,
      mode,
      referenceNumber: String(referenceNumber || '').trim(),
      note: String(note || '').trim(),
    });

    if (payment.invoiceId) {
      await recalculateInvoicePaymentStatus(payment.invoiceId);
    }
    if (payment.purchaseId) {
      await recalculatePurchasePaymentStatus(payment.purchaseId);
    }

    await logAudit({
      user: req.user,
      action: 'CREATE',
      entityType: 'Payment',
      entityId: payment._id,
      entityLabel: `${payment.type === 'receipt' ? 'Receipt' : 'Payment'} ₹${numAmount.toFixed(2)}`,
      summary: `Recorded ${payment.mode} ${payment.type} of ₹${numAmount.toFixed(2)} (${resolvedPartyName}${
        invoiceSerial ? ` · Inv #${invoiceSerial}` : purchaseBillNumber ? ` · Pur #${purchaseBillNumber}` : ' · Advance'
      })`,
    });

    return res.status(201).json(payment);
  } catch (error) {
    return res.status(400).json({ message: 'Failed to record payment', error: error.message });
  }
});

// PUT /api/accounts/payments/:id
router.put('/payments/:id', protect, async (req, res) => {
  try {
    const existing = await Payment.findById(req.params.id);
    if (!existing || existing.isDeleted) {
      return res.status(404).json({ message: 'Payment record not found' });
    }

    const before = {
      amount: existing.amount,
      mode: existing.mode,
      paymentDate: existing.paymentDate,
      referenceNumber: existing.referenceNumber,
      note: existing.note,
    };

    const numAmount =
      req.body.amount !== undefined ? round2(Number(req.body.amount) || 0) : existing.amount;
    if (numAmount <= 0) {
      return res.status(400).json({ message: 'Amount must be greater than zero' });
    }

    const pDate = req.body.paymentDate ? normalizeYmd(req.body.paymentDate) || existing.paymentDate : existing.paymentDate;
    existing.paymentDate = pDate;
    existing.financialYear = getIndianFinancialYear(pDate);
    existing.amount = numAmount;
    if (req.body.mode) existing.mode = req.body.mode;
    if (req.body.referenceNumber !== undefined)
      existing.referenceNumber = String(req.body.referenceNumber || '').trim();
    if (req.body.note !== undefined) existing.note = String(req.body.note || '').trim();

    await existing.save();

    if (existing.invoiceId) await recalculateInvoicePaymentStatus(existing.invoiceId);
    if (existing.purchaseId) await recalculatePurchasePaymentStatus(existing.purchaseId);

    const changes = diffObjects(before, existing, [
      'amount',
      'mode',
      'paymentDate',
      'referenceNumber',
      'note',
    ]);

    await logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'Payment',
      entityId: existing._id,
      entityLabel: `${existing.type === 'receipt' ? 'Receipt' : 'Payment'} ₹${existing.amount.toFixed(2)}`,
      summary: `Updated ${existing.type} for ${existing.partyName} (₹${existing.amount.toFixed(2)})`,
      changes,
    });

    return res.json(existing);
  } catch (error) {
    return res.status(400).json({ message: 'Failed to update payment', error: error.message });
  }
});

// DELETE /api/accounts/payments/:id
router.delete('/payments/:id', protect, async (req, res) => {
  try {
    const payment = await Payment.findById(req.params.id);
    if (!payment || payment.isDeleted) {
      return res.status(404).json({ message: 'Payment not found' });
    }

    payment.isDeleted = true;
    await payment.save();

    if (payment.invoiceId) await recalculateInvoicePaymentStatus(payment.invoiceId);
    if (payment.purchaseId) await recalculatePurchasePaymentStatus(payment.purchaseId);

    await logAudit({
      user: req.user,
      action: 'DELETE',
      entityType: 'Payment',
      entityId: payment._id,
      entityLabel: `${payment.type === 'receipt' ? 'Receipt' : 'Payment'} ₹${payment.amount.toFixed(2)}`,
      summary: `Deleted ${payment.type} of ₹${payment.amount.toFixed(2)} (${payment.partyName})`,
    });

    return res.json({ message: 'Payment deleted' });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to delete payment', error: error.message });
  }
});

// ==================== PURCHASES ====================

function computePurchaseNumbers(body) {
  const rawItems = Array.isArray(body.items) ? body.items : [];
  const items = rawItems
    .filter((i) => String(i.name || '').trim())
    .map((i) => {
      const quantity = Math.max(0, Number(i.quantity) || 0);
      const rate = Math.max(0, Number(i.rate) || 0);
      const amount = round2(quantity * rate);
      const rawUnitCount =
        i.unitCount !== null && i.unitCount !== undefined && i.unitCount !== ''
          ? Math.max(0, Number(i.unitCount) || 0)
          : null;
      const unitCount = rawUnitCount && rawUnitCount > 0 ? rawUnitCount : null;
      const packUnit = normalizeUnit(i.packUnit, '');
      return {
        productId: i.productId || null,
        name: String(i.name).trim(),
        hsnCode: String(i.hsnCode || '').trim(),
        quantity,
        unit: normalizeUnit(i.unit, 'LTR'),
        unitCount,
        packUnit,
        rate,
        amount,
      };
    });

  const taxableAmount =
    items.length > 0
      ? round2(items.reduce((sum, i) => sum + i.amount, 0))
      : round2(Math.max(0, Number(body.taxableAmount) || 0));

  const taxType = body.taxType === 'IGST' ? 'IGST' : 'CGST_SGST';
  const cgstRate = taxType === 'CGST_SGST' ? Math.max(0, Number(body.cgstRate) || 0) : 0;
  const sgstRate = taxType === 'CGST_SGST' ? Math.max(0, Number(body.sgstRate) || 0) : 0;
  const igstRate = taxType === 'IGST' ? Math.max(0, Number(body.igstRate) || 0) : 0;

  const cgstAmount = taxType === 'CGST_SGST' ? round2((taxableAmount * cgstRate) / 100) : 0;
  const sgstAmount = taxType === 'CGST_SGST' ? round2((taxableAmount * sgstRate) / 100) : 0;
  const igstAmount = taxType === 'IGST' ? round2((taxableAmount * igstRate) / 100) : 0;
  const totalAmount = round2(taxableAmount + cgstAmount + sgstAmount + igstAmount);

  return {
    items,
    taxableAmount,
    taxType,
    cgstRate,
    cgstAmount,
    sgstRate,
    sgstAmount,
    igstRate,
    igstAmount,
    itcEligible: body.itcEligible !== undefined ? Boolean(body.itcEligible) : true,
    totalAmount,
  };
}

// GET /api/accounts/purchases
router.get('/purchases', protect, async (req, res) => {
  try {
    const { fy = '', from = '', to = '', q = '' } = req.query;
    const filter = {
      isDeleted: false,
      ...buildDateFilter('purchaseDate', from, to, fy),
    };
    if (q.trim()) {
      filter.$or = [
        { billNumber: { $regex: escapeRegex(q.trim()), $options: 'i' } },
        { supplierName: { $regex: escapeRegex(q.trim()), $options: 'i' } },
        { description: { $regex: escapeRegex(q.trim()), $options: 'i' } },
      ];
    }

    const rawPurchases = await Purchase.find(filter).sort({ purchaseDate: -1, createdAt: -1 });
    const purchases = rawPurchases.map((doc) => {
      const obj = doc.toObject();
      if (!obj.isCancelled) {
        const resolved = resolvePaymentStatus({
          totalAmount: obj.totalAmount,
          paidAmount: obj.paidAmount || 0,
          dueDate: obj.dueDate,
          isCancelled: obj.isCancelled,
        });
        obj.paymentStatus = resolved.paymentStatus;
        obj.balanceDue = resolved.balanceDue;
      }
      return obj;
    });

    return res.json(purchases);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load purchases', error: error.message });
  }
});

// POST /api/accounts/purchases
router.post('/purchases', protect, async (req, res) => {
  try {
    const billNumber = String(req.body.billNumber || '').trim();
    if (!billNumber) {
      return res.status(400).json({ message: 'Supplier bill number is required' });
    }

    let supplier = req.body.supplierId
      ? await Supplier.findById(req.body.supplierId)
      : null;

    if (!supplier && req.body.supplierName) {
      const cleanName = String(req.body.supplierName).trim();
      if (cleanName) {
        supplier = await Supplier.findOne({
          name: new RegExp(`^${escapeRegex(cleanName)}$`, 'i'),
        });
        if (!supplier) {
          supplier = await Supplier.create({
            name: cleanName,
            gstin: String(req.body.supplierGstin || '').toUpperCase().trim(),
            phone: String(req.body.supplierPhone || '').trim(),
            creditDays: 30,
          });
        }
      }
    }

    if (!supplier) {
      return res.status(404).json({ message: 'Supplier is required' });
    }

    const purchaseDate = normalizeYmd(req.body.purchaseDate) || todayYmd();
    const financialYear = getIndianFinancialYear(purchaseDate);
    const dueDate = req.body.dueDate
      ? normalizeYmd(req.body.dueDate)
      : computeDueDate(purchaseDate, supplier.creditDays ?? 30);

    const calc = computePurchaseNumbers(req.body);
    if (calc.taxableAmount <= 0) {
      return res.status(400).json({ message: 'Taxable purchase amount must be greater than zero' });
    }

    const initStatus = resolvePaymentStatus({
      totalAmount: calc.totalAmount,
      paidAmount: 0,
      dueDate,
      isCancelled: false,
    });

    const purchase = await Purchase.create({
      billNumber,
      purchaseDate,
      dueDate,
      financialYear,
      supplierId: supplier._id,
      supplierName: supplier.name,
      supplierGstin: supplier.gstin || '',
      description: String(req.body.description || '').trim(),
      notes: String(req.body.notes || '').trim(),
      ...calc,
      paidAmount: 0,
      balanceDue: initStatus.balanceDue,
      paymentStatus: initStatus.paymentStatus,
    });

    const allowedModes = ['Cash', 'UPI', 'Bank', 'Cheque'];
    const payMode = allowedModes.includes(req.body.paymentMode) ? req.body.paymentMode : '';
    if (payMode) {
      await Payment.create({
        type: 'payment',
        paymentDate: purchaseDate,
        financialYear,
        partyType: 'supplier',
        supplierId: supplier._id,
        partyName: supplier.name,
        purchaseId: purchase._id,
        purchaseBillNumber: purchase.billNumber,
        isAdvance: false,
        amount: purchase.totalAmount,
        mode: payMode,
        referenceNumber: String(req.body.referenceNumber || '').trim(),
        note: `Paid with purchase #${purchase.billNumber}`,
      });
      await recalculatePurchasePaymentStatus(purchase._id);
    }

    const freshPurchase = await Purchase.findById(purchase._id).lean();

    await logAudit({
      user: req.user,
      action: 'CREATE',
      entityType: 'Purchase',
      entityId: purchase._id,
      entityLabel: `Purchase #${purchase.billNumber}`,
      summary: `Recorded purchase #${purchase.billNumber} from ${supplier.name} (₹${purchase.totalAmount.toFixed(2)}${
        payMode ? `, Paid via ${payMode}` : ''
      })`,
    });

    return res.status(201).json(freshPurchase || purchase);
  } catch (error) {
    return res.status(400).json({ message: 'Failed to create purchase', error: error.message });
  }
});

// PUT /api/accounts/purchases/:id
router.put('/purchases/:id', protect, async (req, res) => {
  try {
    const existing = await Purchase.findById(req.params.id);
    if (!existing || existing.isDeleted) {
      return res.status(404).json({ message: 'Purchase not found' });
    }

    const before = {
      billNumber: existing.billNumber,
      taxableAmount: existing.taxableAmount,
      totalAmount: existing.totalAmount,
      supplierName: existing.supplierName,
    };

    if (req.body.supplierId && String(req.body.supplierId) !== String(existing.supplierId)) {
      const sup = await Supplier.findById(req.body.supplierId);
      if (sup) {
        existing.supplierId = sup._id;
        existing.supplierName = sup.name;
        existing.supplierGstin = sup.gstin || '';
      }
    }

    if (req.body.billNumber) existing.billNumber = String(req.body.billNumber).trim();
    if (req.body.purchaseDate) {
      existing.purchaseDate = normalizeYmd(req.body.purchaseDate) || existing.purchaseDate;
      existing.financialYear = getIndianFinancialYear(existing.purchaseDate);
    }
    if (req.body.dueDate) existing.dueDate = normalizeYmd(req.body.dueDate);
    if (req.body.description !== undefined)
      existing.description = String(req.body.description || '').trim();
    if (req.body.notes !== undefined) existing.notes = String(req.body.notes || '').trim();

    const calc = computePurchaseNumbers(req.body);
    Object.assign(existing, calc);

    await existing.save();
    const updated = await recalculatePurchasePaymentStatus(existing._id);

    const changes = diffObjects(before, existing, [
      'billNumber',
      'taxableAmount',
      'totalAmount',
      'supplierName',
    ]);

    await logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'Purchase',
      entityId: existing._id,
      entityLabel: `Purchase #${existing.billNumber}`,
      summary: `Updated purchase #${existing.billNumber} (${existing.supplierName}, ₹${existing.totalAmount.toFixed(2)})`,
      changes,
    });

    return res.json(updated || existing);
  } catch (error) {
    return res.status(400).json({ message: 'Failed to update purchase', error: error.message });
  }
});

// POST /api/accounts/purchases/:id/cancel
router.post('/purchases/:id/cancel', protect, async (req, res) => {
  try {
    const purchase = await Purchase.findById(req.params.id);
    if (!purchase || purchase.isDeleted) {
      return res.status(404).json({ message: 'Purchase not found' });
    }
    purchase.isCancelled = true;
    purchase.cancelledAt = new Date();
    purchase.balanceDue = 0;
    await purchase.save();

    await logAudit({
      user: req.user,
      action: 'CANCEL',
      entityType: 'Purchase',
      entityId: purchase._id,
      entityLabel: `Purchase #${purchase.billNumber}`,
      summary: `Cancelled purchase #${purchase.billNumber} (${purchase.supplierName}) — removed from Ledger, Stock & P&L`,
    });

    return res.json(purchase);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to cancel purchase', error: error.message });
  }
});

// POST /api/accounts/purchases/:id/uncancel
router.post('/purchases/:id/uncancel', protect, async (req, res) => {
  try {
    const purchase = await Purchase.findById(req.params.id);
    if (!purchase || purchase.isDeleted) {
      return res.status(404).json({ message: 'Purchase not found' });
    }
    purchase.isCancelled = false;
    purchase.cancelledAt = null;
    await purchase.save();
    const updated = await recalculatePurchasePaymentStatus(purchase._id);

    await logAudit({
      user: req.user,
      action: 'RESTORE',
      entityType: 'Purchase',
      entityId: purchase._id,
      entityLabel: `Purchase #${purchase.billNumber}`,
      summary: `Re-activated cancelled purchase #${purchase.billNumber}`,
    });

    return res.json(updated || purchase);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to restore purchase', error: error.message });
  }
});

// DELETE /api/accounts/purchases/:id
router.delete('/purchases/:id', protect, async (req, res) => {
  try {
    const purchase = await Purchase.findByIdAndUpdate(
      req.params.id,
      { $set: { isDeleted: true } },
      { new: true }
    );
    if (!purchase) {
      return res.status(404).json({ message: 'Purchase not found' });
    }

    await logAudit({
      user: req.user,
      action: 'DELETE',
      entityType: 'Purchase',
      entityId: purchase._id,
      entityLabel: `Purchase #${purchase.billNumber}`,
      summary: `Deleted purchase #${purchase.billNumber} (${purchase.supplierName})`,
    });

    return res.json({ message: 'Purchase deleted' });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to delete purchase', error: error.message });
  }
});

// ==================== EXPENSES ====================

// GET /api/accounts/expenses
router.get('/expenses', protect, async (req, res) => {
  try {
    const { fy = '', category = '', from = '', to = '' } = req.query;
    const filter = {
      isDeleted: false,
      ...buildDateFilter('expenseDate', from, to, fy),
    };
    if (category) filter.category = category;

    const expenses = await Expense.find(filter).sort({ expenseDate: -1, createdAt: -1 });
    return res.json(expenses);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to fetch expenses', error: error.message });
  }
});

// POST /api/accounts/expenses
router.post('/expenses', protect, async (req, res) => {
  try {
    const {
      expenseDate,
      category = 'other',
      description,
      paidTo = '',
      amount,
      paymentMode = 'Cash',
      referenceNumber = '',
      notes = '',
    } = req.body;

    const numAmount = round2(Number(amount) || 0);
    if (!description || !String(description).trim() || numAmount <= 0) {
      return res.status(400).json({ message: 'Description and positive amount are required' });
    }

    const eDate = normalizeYmd(expenseDate) || todayYmd();
    const expense = await Expense.create({
      expenseDate: eDate,
      financialYear: getIndianFinancialYear(eDate),
      category,
      description: String(description).trim(),
      paidTo: String(paidTo || '').trim(),
      amount: numAmount,
      paymentMode,
      referenceNumber: String(referenceNumber || '').trim(),
      notes: String(notes || '').trim(),
    });

    await logAudit({
      user: req.user,
      action: 'CREATE',
      entityType: 'Expense',
      entityId: expense._id,
      entityLabel: `${expense.category} ₹${numAmount.toFixed(2)}`,
      summary: `Recorded ${expense.category} expense: ${expense.description} (₹${numAmount.toFixed(2)})`,
    });

    return res.status(201).json(expense);
  } catch (error) {
    return res.status(400).json({ message: 'Failed to create expense', error: error.message });
  }
});

// PUT /api/accounts/expenses/:id
router.put('/expenses/:id', protect, async (req, res) => {
  try {
    const existing = await Expense.findById(req.params.id);
    if (!existing || existing.isDeleted) {
      return res.status(404).json({ message: 'Expense not found' });
    }

    const before = {
      category: existing.category,
      description: existing.description,
      amount: existing.amount,
      paymentMode: existing.paymentMode,
    };

    if (req.body.expenseDate) {
      existing.expenseDate = normalizeYmd(req.body.expenseDate) || existing.expenseDate;
      existing.financialYear = getIndianFinancialYear(existing.expenseDate);
    }
    if (req.body.category) existing.category = req.body.category;
    if (req.body.description) existing.description = String(req.body.description).trim();
    if (req.body.paidTo !== undefined) existing.paidTo = String(req.body.paidTo || '').trim();
    if (req.body.amount !== undefined) existing.amount = round2(Number(req.body.amount) || 0);
    if (req.body.paymentMode) existing.paymentMode = req.body.paymentMode;
    if (req.body.referenceNumber !== undefined)
      existing.referenceNumber = String(req.body.referenceNumber || '').trim();
    if (req.body.notes !== undefined) existing.notes = String(req.body.notes || '').trim();

    await existing.save();

    const changes = diffObjects(before, existing, [
      'category',
      'description',
      'amount',
      'paymentMode',
    ]);

    await logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'Expense',
      entityId: existing._id,
      entityLabel: `${existing.category} ₹${existing.amount.toFixed(2)}`,
      summary: `Updated expense: ${existing.description} (₹${existing.amount.toFixed(2)})`,
      changes,
    });

    return res.json(existing);
  } catch (error) {
    return res.status(400).json({ message: 'Failed to update expense', error: error.message });
  }
});

// DELETE /api/accounts/expenses/:id
router.delete('/expenses/:id', protect, async (req, res) => {
  try {
    const expense = await Expense.findByIdAndUpdate(
      req.params.id,
      { $set: { isDeleted: true } },
      { new: true }
    );
    if (!expense) {
      return res.status(404).json({ message: 'Expense not found' });
    }

    await logAudit({
      user: req.user,
      action: 'DELETE',
      entityType: 'Expense',
      entityId: expense._id,
      entityLabel: `${expense.category} ₹${expense.amount.toFixed(2)}`,
      summary: `Deleted expense: ${expense.description} (₹${expense.amount.toFixed(2)})`,
    });

    return res.json({ message: 'Expense deleted' });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to delete expense', error: error.message });
  }
});

// ==================== STOCK VALUATION ====================

// GET /api/accounts/stock?fy=2026-27
router.get('/stock', protect, async (req, res) => {
  try {
    const fy = String(req.query.fy || getIndianFinancialYear(new Date())).trim();
    const summary = await computeStockSummary(fy);
    return res.json(summary);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load stock valuation', error: error.message });
  }
});

// PUT /api/accounts/stock
router.put('/stock', protect, async (req, res) => {
  try {
    const fy = String(req.body.financialYear || getIndianFinancialYear(new Date())).trim();
    const openingStockValue = Math.max(0, round2(Number(req.body.openingStockValue) || 0));
    const useAutoClosingStock = Boolean(req.body.useAutoClosingStock ?? true);
    const manualClosingStockValue =
      req.body.manualClosingStockValue !== null && req.body.manualClosingStockValue !== undefined && req.body.manualClosingStockValue !== ''
        ? Math.max(0, round2(Number(req.body.manualClosingStockValue) || 0))
        : null;

    const updated = await StockValuation.findOneAndUpdate(
      { financialYear: fy },
      {
        $set: {
          openingStockValue,
          useAutoClosingStock,
          manualClosingStockValue,
          notes: String(req.body.notes || '').trim(),
        },
      },
      { new: true, upsert: true }
    );

    await logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'Stock',
      entityId: updated._id,
      entityLabel: `Stock FY ${fy}`,
      summary: `Updated Stock Valuation for FY ${fy} (Opening: ₹${openingStockValue.toFixed(2)}, Mode: ${
        useAutoClosingStock ? 'Auto' : `Manual ₹${manualClosingStockValue ?? 0}`
      })`,
    });

    const summary = await computeStockSummary(fy);
    return res.json(summary);
  } catch (error) {
    return res.status(400).json({ message: 'Failed to update stock valuation', error: error.message });
  }
});

// ==================== LEDGER & CASH/BANK BOOK ====================

// GET /api/accounts/ledger?partyType=customer|supplier&partyId=...&fy=&from=&to=
router.get('/ledger', protect, async (req, res) => {
  try {
    const {
      partyType = 'customer',
      partyId,
      fy = '',
      from = '',
      to = '',
    } = req.query;

    if (!partyId) {
      return res.status(400).json({ message: 'partyId is required' });
    }

    let rangeStartYmd = null;
    let rangeEndYmd = null;
    if (from || to) {
      rangeStartYmd = from ? normalizeYmd(from) : null;
      rangeEndYmd = to ? normalizeYmd(to) : null;
    } else if (fy) {
      const bounds = getFinancialYearYmdBounds(fy);
      rangeStartYmd = bounds.startYmd;
      rangeEndYmd = bounds.endYmd;
    }

    let party = null;
    const rawEntries = [];

    if (partyType === 'customer') {
      party = await Customer.findById(partyId);
      if (!party) return res.status(404).json({ message: 'Customer not found' });

      const nameRegex = new RegExp(`^${escapeRegex(party.name)}$`, 'i');
      const [invoices, receipts] = await Promise.all([
        Invoice.find({
          isDeleted: false,
          isCancelled: { $ne: true },
          $or: [{ customerId: party._id }, { 'customer.name': nameRegex }],
        }).sort({ invoiceDate: 1, createdAt: 1 }),
        Payment.find({
          type: 'receipt',
          isDeleted: false,
          $or: [{ customerId: party._id }, { partyName: nameRegex }],
        }).sort({ paymentDate: 1, createdAt: 1 }),
      ]);

      const activeInvIds = new Set(invoices.map((inv) => String(inv._id)));
      for (const inv of invoices) {
        const itemsText = (inv.items || [])
          .map((i) => {
            const uTxt = formatItemUnitCount(i);
            const qTxt = `${i.quantity} ${normalizeUnit(i.unit, 'LTR')}`;
            return `${i.name} (${uTxt ? `${uTxt} · ${qTxt}` : qTxt})`;
          })
          .join(', ');
        rawEntries.push({
          id: `inv_${inv._id}`,
          date: normalizeYmd(inv.invoiceDate) || inv.invoiceDate,
          voucherType: 'Sales',
          voucherNo: `#${inv.serialNumber}`,
          particulars: `Sales — Tax Invoice #${inv.serialNumber}${itemsText ? ` · ${itemsText}` : ''}`,
          debit: round2(inv.grandTotal),
          credit: 0,
        });
      }

      for (const pay of receipts) {
        // Skip payments tied to a cancelled or deleted invoice
        if (pay.invoiceId && !activeInvIds.has(String(pay.invoiceId))) {
          continue;
        }
        rawEntries.push({
          id: `pay_${pay._id}`,
          date: normalizeYmd(pay.paymentDate) || pay.paymentDate,
          voucherType: 'Receipt',
          voucherNo: pay.referenceNumber || pay.mode,
          particulars: `Receipt (${pay.mode})${pay.referenceNumber ? ` Ref: ${pay.referenceNumber}` : ''}${
            pay.invoiceSerial ? ` against #${pay.invoiceSerial}` : ' (Advance)'
          }${pay.note ? ` — ${pay.note}` : ''}`,
          debit: 0,
          credit: round2(pay.amount),
        });
      }
    } else {
      party = await Supplier.findById(partyId);
      if (!party) return res.status(404).json({ message: 'Supplier not found' });

      const [purchases, payments] = await Promise.all([
        Purchase.find({
          isDeleted: false,
          isCancelled: { $ne: true },
          supplierId: party._id,
        }).sort({ purchaseDate: 1, createdAt: 1 }),
        Payment.find({
          type: 'payment',
          isDeleted: false,
          supplierId: party._id,
        }).sort({ paymentDate: 1, createdAt: 1 }),
      ]);

      const activePurIds = new Set(purchases.map((pur) => String(pur._id)));
      for (const pur of purchases) {
        const itemsText = (pur.items || [])
          .map((i) => {
            const uTxt = formatItemUnitCount(i);
            const qTxt = `${i.quantity} ${normalizeUnit(i.unit, 'LTR')}`;
            return `${i.name} (${uTxt ? `${uTxt} · ${qTxt}` : qTxt})`;
          })
          .join(', ');
        rawEntries.push({
          id: `pur_${pur._id}`,
          date: normalizeYmd(pur.purchaseDate) || pur.purchaseDate,
          voucherType: 'Purchase',
          voucherNo: `#${pur.billNumber}`,
          particulars: `Purchase — Bill #${pur.billNumber}${
            itemsText ? ` (${itemsText})` : pur.description ? ` (${pur.description})` : ''
          }`,
          debit: 0,
          credit: round2(pur.totalAmount),
        });
      }

      for (const pay of payments) {
        // Skip payments tied to a cancelled or deleted purchase
        if (pay.purchaseId && !activePurIds.has(String(pay.purchaseId))) {
          continue;
        }
        rawEntries.push({
          id: `pay_${pay._id}`,
          date: normalizeYmd(pay.paymentDate) || pay.paymentDate,
          voucherType: 'Payment',
          voucherNo: pay.referenceNumber || pay.mode,
          particulars: `Payment (${pay.mode})${pay.referenceNumber ? ` Ref: ${pay.referenceNumber}` : ''}${
            pay.purchaseBillNumber ? ` against #${pay.purchaseBillNumber}` : ' (Advance)'
          }${pay.note ? ` — ${pay.note}` : ''}`,
          debit: round2(pay.amount),
          credit: 0,
        });
      }
    }

    rawEntries.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));

    // Signed balance convention: positive = Dr, negative = Cr
    let runningSigned =
      party.openingBalanceType === 'Cr'
        ? -(Number(party.openingBalance) || 0)
        : Number(party.openingBalance) || 0;

    const visibleEntries = [];
    for (const entry of rawEntries) {
      const entryYmd = normalizeYmd(entry.date);
      if (rangeStartYmd && entryYmd < rangeStartYmd) {
        runningSigned = round2(runningSigned + entry.debit - entry.credit);
        continue;
      }
      if (rangeEndYmd && entryYmd > rangeEndYmd) {
        continue;
      }
      visibleEntries.push(entry);
    }

    const openingBalanceSigned = round2(runningSigned);
    let totalDebit = 0;
    let totalCredit = 0;

    const rows = visibleEntries.map((entry) => {
      runningSigned = round2(runningSigned + entry.debit - entry.credit);
      totalDebit = round2(totalDebit + entry.debit);
      totalCredit = round2(totalCredit + entry.credit);
      return {
        ...entry,
        runningBalance: Math.abs(runningSigned),
        balanceSide: runningSigned >= 0 ? 'Dr' : 'Cr',
      };
    });

    return res.json({
      partyType,
      party: {
        _id: party._id,
        name: party.name,
        gstin: party.gstin || '',
        phone: party.phone || '',
        creditDays: party.creditDays ?? 30,
      },
      openingBalance: Math.abs(openingBalanceSigned),
      openingBalanceSide: openingBalanceSigned >= 0 ? 'Dr' : 'Cr',
      totalDebit,
      totalCredit,
      closingBalance: Math.abs(runningSigned),
      closingBalanceSide: runningSigned >= 0 ? 'Dr' : 'Cr',
      entries: rows,
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to generate ledger', error: error.message });
  }
});

// GET /api/accounts/cash-bank-book?book=cash|bank&fy=&from=&to=
router.get('/cash-bank-book', protect, async (req, res) => {
  try {
    const { book = 'cash', fy = '', from = '', to = '' } = req.query;
    const isCash = book === 'cash';
    const modes = isCash ? ['Cash'] : ['UPI', 'Bank', 'Cheque'];

    let rangeStartYmd = null;
    let rangeEndYmd = null;
    if (from || to) {
      rangeStartYmd = from ? normalizeYmd(from) : null;
      rangeEndYmd = to ? normalizeYmd(to) : null;
    } else if (fy) {
      const bounds = getFinancialYearYmdBounds(fy);
      rangeStartYmd = bounds.startYmd;
      rangeEndYmd = bounds.endYmd;
    }

    const [payments, expenses, activeInvoices, activePurchases] = await Promise.all([
      Payment.find({ isDeleted: false, mode: { $in: modes } }).sort({
        paymentDate: 1,
        createdAt: 1,
      }),
      Expense.find({ isDeleted: false, paymentMode: { $in: modes } }).sort({
        expenseDate: 1,
        createdAt: 1,
      }),
      Invoice.find({ isDeleted: false, isCancelled: { $ne: true } }).select('_id'),
      Purchase.find({ isDeleted: false, isCancelled: { $ne: true } }).select('_id'),
    ]);

    const activeInvSet = new Set(activeInvoices.map((i) => String(i._id)));
    const activePurSet = new Set(activePurchases.map((p) => String(p._id)));

    const allEntries = [];
    for (const p of payments) {
      if (p.invoiceId && !activeInvSet.has(String(p.invoiceId))) continue;
      if (p.purchaseId && !activePurSet.has(String(p.purchaseId))) continue;
      const isIn = p.type === 'receipt';
      allEntries.push({
        id: `pay_${p._id}`,
        date: p.paymentDate,
        voucherType: isIn ? 'Receipt' : 'Supplier Payment',
        mode: p.mode,
        referenceNumber: p.referenceNumber || '',
        particulars: `${p.partyName}${
          p.invoiceSerial
            ? ` (Inv #${p.invoiceSerial})`
            : p.purchaseBillNumber
            ? ` (Pur #${p.purchaseBillNumber})`
            : ' (Advance)'
        }${p.note ? ` — ${p.note}` : ''}`,
        debit: isIn ? round2(p.amount) : 0,
        credit: isIn ? 0 : round2(p.amount),
      });
    }

    for (const exp of expenses) {
      allEntries.push({
        id: `exp_${exp._id}`,
        date: exp.expenseDate,
        voucherType: `Expense (${exp.category})`,
        mode: exp.paymentMode,
        referenceNumber: exp.referenceNumber || '',
        particulars: `${exp.description}${exp.paidTo ? ` — Paid to ${exp.paidTo}` : ''}`,
        debit: 0,
        credit: round2(exp.amount),
      });
    }

    allEntries.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));

    let runningBalance = 0;
    const filtered = [];
    for (const entry of allEntries) {
      const dYmd = normalizeYmd(entry.date);
      if (rangeStartYmd && dYmd < rangeStartYmd) {
        runningBalance = round2(runningBalance + entry.debit - entry.credit);
        continue;
      }
      if (rangeEndYmd && dYmd > rangeEndYmd) {
        continue;
      }
      filtered.push(entry);
    }

    const openingBalance = round2(runningBalance);
    let totalIn = 0;
    let totalOut = 0;

    const entries = filtered.map((entry) => {
      runningBalance = round2(runningBalance + entry.debit - entry.credit);
      totalIn = round2(totalIn + entry.debit);
      totalOut = round2(totalOut + entry.credit);
      return {
        ...entry,
        runningBalance: Math.abs(runningBalance),
        balanceSide: runningBalance >= 0 ? 'Dr' : 'Cr',
      };
    });

    return res.json({
      book: isCash ? 'Cash Book' : 'Bank Book',
      openingBalance: Math.abs(openingBalance),
      openingBalanceSide: openingBalance >= 0 ? 'Dr' : 'Cr',
      totalIn,
      totalOut,
      closingBalance: Math.abs(runningBalance),
      closingBalanceSide: runningBalance >= 0 ? 'Dr' : 'Cr',
      entries,
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load cash/bank book', error: error.message });
  }
});

// ==================== PROFIT & LOSS ====================

// GET /api/accounts/pnl?fy=2026-27&month=
router.get('/pnl', protect, async (req, res) => {
  try {
    const currentFY = getIndianFinancialYear(todayYmd());
    const fy = String(req.query.fy || currentFY).trim();
    const monthParam = req.query.month ? Number(req.query.month) : null;
    const { startYear, startYmd, endYmd } = getFinancialYearYmdBounds(fy);

    const [invoices, purchases, expenses, stockSummary] = await Promise.all([
      Invoice.find({
        isDeleted: false,
        isCancelled: { $ne: true },
        invoiceDate: { $gte: startYmd, $lte: endYmd },
      }),
      Purchase.find({
        isDeleted: false,
        isCancelled: { $ne: true },
        purchaseDate: { $gte: startYmd, $lte: endYmd },
      }),
      Expense.find({
        isDeleted: false,
        expenseDate: { $gte: startYmd, $lte: endYmd },
      }),
      computeStockSummary(fy),
    ]);

    // Monthly buckets (Apr - Mar)
    const monthStats = new Map(
      FY_MONTHS.map((m) => [
        m.month,
        {
          month: m.month,
          label: m.label,
          salesExclGst: 0,
          purchasesExclGst: 0,
          expenses: 0,
          outputCgst: 0,
          outputSgst: 0,
          outputIgst: 0,
          inputCgst: 0,
          inputSgst: 0,
          inputIgst: 0,
        },
      ])
    );

    const expensesByCategory = {
      freight: 0,
      hammali: 0,
      salary: 0,
      rent: 0,
      other: 0,
    };

    for (const inv of invoices) {
      const m = getYmdParts(inv.invoiceDate)?.month;
      const bucket = m ? monthStats.get(m) : null;
      if (bucket) {
        bucket.salesExclGst = round2(bucket.salesExclGst + (Number(inv.taxableValue) || 0));
        bucket.outputCgst = round2(bucket.outputCgst + (Number(inv.cgstAmount) || 0));
        bucket.outputSgst = round2(bucket.outputSgst + (Number(inv.sgstAmount) || 0));
        bucket.outputIgst = round2(bucket.outputIgst + (Number(inv.igstAmount) || 0));
      }
    }

    for (const pur of purchases) {
      const m = getYmdParts(pur.purchaseDate)?.month;
      const bucket = m ? monthStats.get(m) : null;
      if (bucket) {
        bucket.purchasesExclGst = round2(
          bucket.purchasesExclGst + (Number(pur.taxableAmount) || 0)
        );
        if (pur.itcEligible !== false) {
          bucket.inputCgst = round2(bucket.inputCgst + (Number(pur.cgstAmount) || 0));
          bucket.inputSgst = round2(bucket.inputSgst + (Number(pur.sgstAmount) || 0));
          bucket.inputIgst = round2(bucket.inputIgst + (Number(pur.igstAmount) || 0));
        }
      }
    }

    for (const exp of expenses) {
      const m = getYmdParts(exp.expenseDate)?.month;
      const bucket = m ? monthStats.get(m) : null;
      const amt = Number(exp.amount) || 0;
      if (bucket) {
        bucket.expenses = round2(bucket.expenses + amt);
      }
      if (!monthParam || m === monthParam) {
        const cat = expensesByCategory[exp.category] !== undefined ? exp.category : 'other';
        expensesByCategory[cat] = round2(expensesByCategory[cat] + amt);
      }
    }

    const monthlySeries = FY_MONTHS.map(({ month }) => {
      const b = monthStats.get(month);
      const outputGst = round2(b.outputCgst + b.outputSgst + b.outputIgst);
      const inputGst = round2(b.inputCgst + b.inputSgst + b.inputIgst);
      // Monthly operating approximation (exact yearly COGS uses Opening + Purchases - Closing)
      const netCashProfit = round2(b.salesExclGst - b.purchasesExclGst - b.expenses);
      return {
        ...b,
        outputGst,
        inputGst,
        netGstPayable: round2(outputGst - inputGst),
        netProfitApprox: netCashProfit,
      };
    });

    // Aggregate either selected month or full FY
    const targetBuckets = monthParam
      ? monthlySeries.filter((m) => m.month === monthParam)
      : monthlySeries;

    const salesExclGst = round2(
      targetBuckets.reduce((s, m) => s + m.salesExclGst, 0)
    );
    const purchasesExclGst = round2(
      targetBuckets.reduce((s, m) => s + m.purchasesExclGst, 0)
    );
    const totalExpenses = round2(
      targetBuckets.reduce((s, m) => s + m.expenses, 0)
    );

    let openingStock = stockSummary.openingStockValue;
    let closingStock = stockSummary.closingStockValue;

    if (monthParam) {
      const calYear = monthParam >= 4 ? startYear : startYear + 1;
      const lastDay = new Date(Date.UTC(calYear, monthParam, 0)).getUTCDate();
      const monthEndYmd = `${calYear}-${String(monthParam).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

      if (monthParam === 4) {
        openingStock = stockSummary.openingStockValue;
      } else {
        const prevMonth = monthParam === 1 ? 12 : monthParam - 1;
        const prevYear = monthParam === 1 ? calYear - 1 : calYear;
        const prevLastDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
        const prevEndYmd = `${prevYear}-${String(prevMonth).padStart(2, '0')}-${String(prevLastDay).padStart(2, '0')}`;
        const prevStock = await computeStockSummary(fy, prevEndYmd);
        openingStock = prevStock.closingStockValue;
      }
      const endStock = await computeStockSummary(fy, monthEndYmd);
      closingStock = endStock.closingStockValue;
    }

    const cogs = round2(openingStock + purchasesExclGst - closingStock);
    const grossProfit = round2(salesExclGst - cogs);
    const netProfit = round2(grossProfit - totalExpenses);

    const outputCgst = round2(targetBuckets.reduce((s, m) => s + m.outputCgst, 0));
    const outputSgst = round2(targetBuckets.reduce((s, m) => s + m.outputSgst, 0));
    const outputIgst = round2(targetBuckets.reduce((s, m) => s + m.outputIgst, 0));
    const outputGst = round2(outputCgst + outputSgst + outputIgst);

    const inputCgst = round2(targetBuckets.reduce((s, m) => s + m.inputCgst, 0));
    const inputSgst = round2(targetBuckets.reduce((s, m) => s + m.inputSgst, 0));
    const inputIgst = round2(targetBuckets.reduce((s, m) => s + m.inputIgst, 0));
    const inputGst = round2(inputCgst + inputSgst + inputIgst);

    const netGstPayable = round2(outputGst - inputGst);

    return res.json({
      financialYear: fy,
      month: monthParam,
      periodLabel: monthParam
        ? `${FY_MONTHS.find((m) => m.month === monthParam)?.label || ''} (FY ${fy})`
        : `FY ${fy} (Apr–Mar)`,
      trading: {
        salesExclGst,
        openingStock,
        purchasesExclGst,
        closingStock,
        cogs,
        grossProfit,
        expensesByCategory,
        totalExpenses,
        netProfit,
      },
      gstSummary: {
        outputCgst,
        outputSgst,
        outputIgst,
        outputGst,
        inputCgst,
        inputSgst,
        inputIgst,
        inputGst,
        netCgst: round2(outputCgst - inputCgst),
        netSgst: round2(outputSgst - inputSgst),
        netIgst: round2(outputIgst - inputIgst),
        netGstPayable,
      },
      monthlySeries,
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to calculate P&L', error: error.message });
  }
});

// ==================== AUDIT HISTORY ====================

// GET /api/accounts/audit-logs?entityType=&limit=100
router.get('/audit-logs', protect, async (req, res) => {
  try {
    const { entityType = '', limit = '150' } = req.query;
    const filter = {};
    if (entityType) filter.entityType = entityType;

    const logs = await AuditLog.find(filter)
      .sort({ createdAt: -1 })
      .limit(Math.min(500, Math.max(1, parseInt(limit, 10) || 150)));
    return res.json(logs);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load audit logs', error: error.message });
  }
});

// DELETE /api/accounts/audit-logs (clears all change log history)
router.delete('/audit-logs', protect, requireAdmin, async (req, res) => {
  try {
    const result = await AuditLog.deleteMany({});
    return res.json({
      message: 'All change log history cleared',
      deletedCount: result.deletedCount || 0,
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to clear audit history', error: error.message });
  }
});

export default router;
