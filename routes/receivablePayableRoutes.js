import express from 'express';
import ReceivablePayable from '../models/ReceivablePayable.js';
import { protect, requireSuperAdmin } from '../middleware/auth.js';
import { diffDaysYmd, normalizeYmd, todayYmd } from '../utils/dateUtils.js';

const router = express.Router();

// Strictly restricted to authenticated super_admin only (blocks staff, admin, and AI assistant)
router.use(protect, requireSuperAdmin);

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function computeStatusAndBalances(record) {
  const originalAmount = round2(Math.max(0, Number(record.originalAmount) || 0));
  const history = Array.isArray(record.paymentHistory) ? record.paymentHistory : [];
  const paidAmount = round2(
    history.reduce((sum, entry) => sum + Math.max(0, Number(entry.amount) || 0), 0)
  );
  const balanceAmount = round2(Math.max(0, originalAmount - paidAmount));

  let status = 'Pending';
  if (balanceAmount <= 0.005) {
    status = 'Settled';
  } else {
    const dueYmd = normalizeYmd(record.dueDate);
    const today = todayYmd();
    if (dueYmd && diffDaysYmd(dueYmd, today) > 0) {
      status = 'Overdue';
    } else if (paidAmount > 0.005) {
      status = 'Partly Paid';
    }
  }

  return {
    originalAmount,
    paidAmount,
    balanceAmount: balanceAmount <= 0.005 ? 0 : balanceAmount,
    status,
  };
}

// GET /api/receivables-payables?type=receivable|payable&status=&q=
router.get('/', async (req, res) => {
  try {
    const { type = '', status = '', q = '' } = req.query;
    const filter = { isDeleted: false };
    if (type === 'receivable' || type === 'payable') {
      filter.recordType = type;
    }
    if (q && String(q).trim()) {
      const escaped = String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { partyName: { $regex: escaped, $options: 'i' } },
        { referenceNo: { $regex: escaped, $options: 'i' } },
        { notes: { $regex: escaped, $options: 'i' } },
      ];
    }

    const docs = await ReceivablePayable.find(filter).sort({
      dueDate: 1,
      recordDate: -1,
      createdAt: -1,
    });

    const summary = {
      totalReceivable: 0,
      receivablePaid: 0,
      receivableBalance: 0,
      totalPayable: 0,
      payablePaid: 0,
      payableBalance: 0,
      netBalance: 0,
      overdueReceivable: 0,
      overduePayable: 0,
    };

    const records = [];
    for (const doc of docs) {
      const obj = doc.toObject();
      const calc = computeStatusAndBalances(obj);
      obj.paidAmount = calc.paidAmount;
      obj.balanceAmount = calc.balanceAmount;
      obj.status = calc.status;
      obj.recordDate = normalizeYmd(obj.recordDate) || obj.recordDate;
      if (obj.dueDate) obj.dueDate = normalizeYmd(obj.dueDate);

      if (obj.recordType === 'receivable') {
        summary.totalReceivable = round2(summary.totalReceivable + calc.originalAmount);
        summary.receivablePaid = round2(summary.receivablePaid + calc.paidAmount);
        summary.receivableBalance = round2(summary.receivableBalance + calc.balanceAmount);
        if (calc.status === 'Overdue') {
          summary.overdueReceivable = round2(summary.overdueReceivable + calc.balanceAmount);
        }
      } else {
        summary.totalPayable = round2(summary.totalPayable + calc.originalAmount);
        summary.payablePaid = round2(summary.payablePaid + calc.paidAmount);
        summary.payableBalance = round2(summary.payableBalance + calc.balanceAmount);
        if (calc.status === 'Overdue') {
          summary.overduePayable = round2(summary.overduePayable + calc.balanceAmount);
        }
      }

      if (status && obj.status !== status) {
        continue;
      }
      records.push(obj);
    }

    summary.netBalance = round2(summary.receivableBalance - summary.payableBalance);

    return res.json({ records, summary });
  } catch (error) {
    return res.status(500).json({
      message: 'Failed to load receivables & payables',
      error: error.message,
    });
  }
});

// POST /api/receivables-payables
router.post('/', async (req, res) => {
  try {
    const recordType = req.body.recordType === 'payable' ? 'payable' : 'receivable';
    const partyName = String(req.body.partyName || '').trim();
    const originalAmount = round2(Number(req.body.originalAmount) || 0);

    if (!partyName) {
      return res.status(400).json({ message: 'Party name is required' });
    }
    if (originalAmount <= 0) {
      return res.status(400).json({ message: 'Amount must be greater than zero' });
    }

    const recordDate = normalizeYmd(req.body.recordDate) || todayYmd();
    const dueDate = req.body.dueDate ? normalizeYmd(req.body.dueDate) : null;

    const initialPaymentAmount = round2(Number(req.body.initialPaymentAmount) || 0);
    const paymentHistory = [];
    if (initialPaymentAmount > 0) {
      if (initialPaymentAmount > originalAmount + 0.01) {
        return res.status(400).json({
          message: 'Initial payment cannot exceed total amount',
        });
      }
      paymentHistory.push({
        date: normalizeYmd(req.body.initialPaymentDate) || recordDate,
        amount: initialPaymentAmount,
        mode: req.body.initialPaymentMode || 'Cash',
        reference: String(req.body.initialPaymentReference || '').trim(),
        note: 'Initial payment',
        recordedBy: req.user._id,
      });
    }

    const calc = computeStatusAndBalances({
      originalAmount,
      dueDate,
      paymentHistory,
    });

    const created = await ReceivablePayable.create({
      recordType,
      partyName,
      partyPhone: String(req.body.partyPhone || '').trim(),
      referenceNo: String(req.body.referenceNo || '').trim(),
      recordDate,
      dueDate,
      originalAmount,
      paidAmount: calc.paidAmount,
      balanceAmount: calc.balanceAmount,
      status: calc.status,
      notes: String(req.body.notes || '').trim(),
      paymentHistory,
      createdBy: req.user._id,
    });

    return res.status(201).json(created);
  } catch (error) {
    return res.status(400).json({
      message: 'Failed to create record',
      error: error.message,
    });
  }
});

// PUT /api/receivables-payables/:id
router.put('/:id', async (req, res) => {
  try {
    const existing = await ReceivablePayable.findById(req.params.id);
    if (!existing || existing.isDeleted) {
      return res.status(404).json({ message: 'Record not found' });
    }

    if (req.body.recordType === 'receivable' || req.body.recordType === 'payable') {
      existing.recordType = req.body.recordType;
    }
    if (req.body.partyName !== undefined) {
      const name = String(req.body.partyName).trim();
      if (!name) return res.status(400).json({ message: 'Party name is required' });
      existing.partyName = name;
    }
    if (req.body.partyPhone !== undefined) {
      existing.partyPhone = String(req.body.partyPhone || '').trim();
    }
    if (req.body.referenceNo !== undefined) {
      existing.referenceNo = String(req.body.referenceNo || '').trim();
    }
    if (req.body.recordDate !== undefined) {
      existing.recordDate = normalizeYmd(req.body.recordDate) || existing.recordDate;
    }
    if (req.body.dueDate !== undefined) {
      existing.dueDate = req.body.dueDate ? normalizeYmd(req.body.dueDate) : null;
    }
    if (req.body.originalAmount !== undefined) {
      const nextAmt = round2(Number(req.body.originalAmount) || 0);
      if (nextAmt <= 0) {
        return res.status(400).json({ message: 'Amount must be greater than zero' });
      }
      existing.originalAmount = nextAmt;
    }
    if (req.body.notes !== undefined) {
      existing.notes = String(req.body.notes || '').trim();
    }

    const calc = computeStatusAndBalances(existing);
    existing.paidAmount = calc.paidAmount;
    existing.balanceAmount = calc.balanceAmount;
    existing.status = calc.status;
    await existing.save();

    return res.json(existing);
  } catch (error) {
    return res.status(400).json({
      message: 'Failed to update record',
      error: error.message,
    });
  }
});

// POST /api/receivables-payables/:id/payments
router.post('/:id/payments', async (req, res) => {
  try {
    const record = await ReceivablePayable.findById(req.params.id);
    if (!record || record.isDeleted) {
      return res.status(404).json({ message: 'Record not found' });
    }

    const amount = round2(Number(req.body.amount) || 0);
    if (amount <= 0) {
      return res.status(400).json({ message: 'Payment amount must be greater than zero' });
    }

    const currentCalc = computeStatusAndBalances(record);
    if (amount > currentCalc.balanceAmount + 0.01) {
      return res.status(400).json({
        message: `Payment exceeds remaining balance (₹${currentCalc.balanceAmount.toFixed(2)})`,
      });
    }

    record.paymentHistory.push({
      date: normalizeYmd(req.body.date) || todayYmd(),
      amount,
      mode: req.body.mode || 'Cash',
      reference: String(req.body.reference || '').trim(),
      note: String(req.body.note || '').trim(),
      recordedBy: req.user._id,
    });

    const nextCalc = computeStatusAndBalances(record);
    record.paidAmount = nextCalc.paidAmount;
    record.balanceAmount = nextCalc.balanceAmount;
    record.status = nextCalc.status;
    await record.save();

    return res.status(201).json(record);
  } catch (error) {
    return res.status(400).json({
      message: 'Failed to record payment',
      error: error.message,
    });
  }
});

// DELETE /api/receivables-payables/:id/payments/:paymentId
router.delete('/:id/payments/:paymentId', async (req, res) => {
  try {
    const record = await ReceivablePayable.findById(req.params.id);
    if (!record || record.isDeleted) {
      return res.status(404).json({ message: 'Record not found' });
    }

    const beforeLen = record.paymentHistory.length;
    record.paymentHistory = record.paymentHistory.filter(
      (p) => String(p._id) !== String(req.params.paymentId)
    );
    if (record.paymentHistory.length === beforeLen) {
      return res.status(404).json({ message: 'Payment entry not found' });
    }

    const nextCalc = computeStatusAndBalances(record);
    record.paidAmount = nextCalc.paidAmount;
    record.balanceAmount = nextCalc.balanceAmount;
    record.status = nextCalc.status;
    await record.save();

    return res.json(record);
  } catch (error) {
    return res.status(500).json({
      message: 'Failed to remove payment entry',
      error: error.message,
    });
  }
});

// DELETE /api/receivables-payables/:id
router.delete('/:id', async (req, res) => {
  try {
    const record = await ReceivablePayable.findByIdAndUpdate(
      req.params.id,
      { $set: { isDeleted: true } },
      { new: true }
    );
    if (!record) {
      return res.status(404).json({ message: 'Record not found' });
    }
    return res.json({ message: 'Record deleted' });
  } catch (error) {
    return res.status(500).json({
      message: 'Failed to delete record',
      error: error.message,
    });
  }
});

export default router;
