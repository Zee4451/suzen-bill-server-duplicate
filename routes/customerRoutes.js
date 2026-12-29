import express from 'express';
import Customer from '../models/Customer.js';
import Invoice from '../models/Invoice.js';
import { protect } from '../middleware/auth.js';
import { logAudit } from '../utils/auditLogger.js';

const router = express.Router();

// GET /api/customers?q=
router.get('/', protect, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const filter = q
      ? {
          $or: [
            { name: { $regex: q, $options: 'i' } },
            { gstin: { $regex: q, $options: 'i' } },
            { placeOfSupply: { $regex: q, $options: 'i' } },
          ],
        }
      : {};

    const customers = await Customer.find(filter).sort({ updatedAt: -1 }).limit(100);
    return res.json(customers);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to fetch customers', error: error.message });
  }
});

// GET /api/customers/:id/autofill
router.get('/:id/autofill', protect, async (req, res) => {
  try {
    const customer = await Customer.findById(req.params.id);
    if (!customer) {
      return res.status(404).json({ message: 'Customer not found' });
    }

    let lastBill = null;
    if (customer.lastBillId) {
      lastBill = await Invoice.findOne({
        _id: customer.lastBillId,
        isDeleted: false,
        isCancelled: { $ne: true },
      });
    }

    if (!lastBill) {
      lastBill = await Invoice.findOne({
        isDeleted: false,
        isCancelled: { $ne: true },
        $or: [
          { customerId: customer._id },
          { 'customer.name': new RegExp(`^${customer.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        ],
      }).sort({ invoiceDate: -1, createdAt: -1 });
    }

    return res.json({
      customer,
      lastBill: lastBill
        ? {
            items: lastBill.items,
            hammaliFreight: lastBill.hammaliFreight,
            taxType: lastBill.taxType,
            cgstRate: lastBill.cgstRate,
            sgstRate: lastBill.sgstRate,
            igstRate: lastBill.igstRate,
          }
        : null,
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load customer autofill', error: error.message });
  }
});

// POST /api/customers
router.post('/', protect, async (req, res) => {
  try {
    const {
      name,
      address,
      gstin,
      state,
      stateCode,
      placeOfSupply,
      phone,
      notes,
      creditDays,
      openingBalance,
      openingBalanceType,
    } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ message: 'Customer name is required' });
    }

    const customer = await Customer.create({
      name: String(name).trim(),
      address: address || '',
      gstin: String(gstin || '').toUpperCase().trim(),
      state: state || '',
      stateCode: stateCode || '',
      placeOfSupply: placeOfSupply || '',
      phone: phone || '',
      notes: notes || '',
      creditDays: creditDays !== undefined ? Math.max(0, Number(creditDays) || 0) : 30,
      openingBalance: Math.max(0, Number(openingBalance) || 0),
      openingBalanceType: openingBalanceType === 'Cr' ? 'Cr' : 'Dr',
    });

    await logAudit({
      user: req.user,
      action: 'CREATE',
      entityType: 'Customer',
      entityId: customer._id,
      entityLabel: customer.name,
      summary: `Added customer ${customer.name} (credit: ${customer.creditDays} days)`,
    });

    return res.status(201).json(customer);
  } catch (error) {
    return res.status(400).json({ message: 'Failed to create customer', error: error.message });
  }
});

// PUT /api/customers/:id
router.put('/:id', protect, async (req, res) => {
  try {
    const updates = {
      name: req.body.name,
      address: req.body.address,
      gstin: String(req.body.gstin || '').toUpperCase().trim(),
      state: req.body.state,
      stateCode: req.body.stateCode,
      placeOfSupply: req.body.placeOfSupply,
      phone: req.body.phone,
      notes: req.body.notes,
    };
    if (req.body.creditDays !== undefined) {
      updates.creditDays = Math.max(0, Number(req.body.creditDays) || 0);
    }
    if (req.body.openingBalance !== undefined) {
      updates.openingBalance = Math.max(0, Number(req.body.openingBalance) || 0);
    }
    if (req.body.openingBalanceType !== undefined) {
      updates.openingBalanceType = req.body.openingBalanceType === 'Cr' ? 'Cr' : 'Dr';
    }

    const customer = await Customer.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );

    if (!customer) {
      return res.status(404).json({ message: 'Customer not found' });
    }

    await logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'Customer',
      entityId: customer._id,
      entityLabel: customer.name,
      summary: `Updated customer ${customer.name}`,
    });

    return res.json(customer);
  } catch (error) {
    return res.status(400).json({ message: 'Failed to update customer', error: error.message });
  }
});

// DELETE /api/customers/:id
router.delete('/:id', protect, async (req, res) => {
  try {
    const deleted = await Customer.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ message: 'Customer not found' });
    }
    return res.json({ message: 'Customer deleted' });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to delete customer', error: error.message });
  }
});

export default router;
