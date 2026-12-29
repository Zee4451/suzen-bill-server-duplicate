import express from 'express';
import Supplier from '../models/Supplier.js';
import { protect } from '../middleware/auth.js';
import { logAudit } from '../utils/auditLogger.js';

const router = express.Router();

// GET /api/suppliers?q=
router.get('/', protect, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const filter = q
      ? {
          $or: [
            { name: { $regex: q, $options: 'i' } },
            { gstin: { $regex: q, $options: 'i' } },
          ],
        }
      : {};
    const suppliers = await Supplier.find(filter).sort({ updatedAt: -1 }).limit(200);
    return res.json(suppliers);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to fetch suppliers', error: error.message });
  }
});

// POST /api/suppliers
router.post('/', protect, async (req, res) => {
  try {
    const {
      name,
      address,
      gstin,
      state,
      stateCode,
      phone,
      creditDays,
      openingBalance,
      openingBalanceType,
      notes,
    } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({ message: 'Supplier name is required' });
    }

    const supplier = await Supplier.create({
      name: String(name).trim(),
      address: address || '',
      gstin: String(gstin || '').toUpperCase().trim(),
      state: state || '',
      stateCode: stateCode || '',
      phone: phone || '',
      creditDays: creditDays !== undefined ? Math.max(0, Number(creditDays) || 0) : 30,
      openingBalance: Math.max(0, Number(openingBalance) || 0),
      openingBalanceType: openingBalanceType === 'Dr' ? 'Dr' : 'Cr',
      notes: notes || '',
    });

    await logAudit({
      user: req.user,
      action: 'CREATE',
      entityType: 'Supplier',
      entityId: supplier._id,
      entityLabel: supplier.name,
      summary: `Added supplier ${supplier.name}`,
    });

    return res.status(201).json(supplier);
  } catch (error) {
    return res.status(400).json({ message: 'Failed to create supplier', error: error.message });
  }
});

// PUT /api/suppliers/:id
router.put('/:id', protect, async (req, res) => {
  try {
    const updates = {
      name: req.body.name,
      address: req.body.address,
      gstin: String(req.body.gstin || '').toUpperCase().trim(),
      state: req.body.state,
      stateCode: req.body.stateCode,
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
      updates.openingBalanceType = req.body.openingBalanceType === 'Dr' ? 'Dr' : 'Cr';
    }

    const supplier = await Supplier.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );
    if (!supplier) {
      return res.status(404).json({ message: 'Supplier not found' });
    }

    await logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'Supplier',
      entityId: supplier._id,
      entityLabel: supplier.name,
      summary: `Updated supplier ${supplier.name}`,
    });

    return res.json(supplier);
  } catch (error) {
    return res.status(400).json({ message: 'Failed to update supplier', error: error.message });
  }
});

// DELETE /api/suppliers/:id
router.delete('/:id', protect, async (req, res) => {
  try {
    const deleted = await Supplier.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ message: 'Supplier not found' });
    }
    await logAudit({
      user: req.user,
      action: 'DELETE',
      entityType: 'Supplier',
      entityId: deleted._id,
      entityLabel: deleted.name,
      summary: `Deleted supplier ${deleted.name}`,
    });
    return res.json({ message: 'Supplier deleted' });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to delete supplier', error: error.message });
  }
});

export default router;
