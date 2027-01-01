import express from 'express';
import Customer from '../models/Customer.js';
import Invoice from '../models/Invoice.js';
import { protect } from '../middleware/auth.js';
import { logAudit } from '../utils/auditLogger.js';
import { normalizeUnit } from '../utils/unitHelpers.js';

const router = express.Router();

function sanitizeAddresses(rawAddresses, fallback = {}) {
  const list = Array.isArray(rawAddresses)
    ? rawAddresses
        .map((a, idx) => ({
          ...(a._id ? { _id: a._id } : {}),
          label: String(a.label || (idx === 0 ? 'Main Address' : `Address ${idx + 1}`)).trim(),
          address: String(a.address || '').trim(),
          gstin: String(a.gstin || '').toUpperCase().trim(),
          state: String(a.state || '').trim(),
          stateCode: String(a.stateCode || '').trim(),
          placeOfSupply: String(a.placeOfSupply || '').trim(),
          isDefault: Boolean(a.isDefault),
        }))
        .filter((a) => a.label || a.address || a.placeOfSupply || a.gstin)
    : [];

  if (list.length === 0 && (fallback.address || fallback.placeOfSupply || fallback.gstin)) {
    list.push({
      label: 'Main Address',
      address: String(fallback.address || '').trim(),
      gstin: String(fallback.gstin || '').toUpperCase().trim(),
      state: String(fallback.state || '').trim(),
      stateCode: String(fallback.stateCode || '').trim(),
      placeOfSupply: String(fallback.placeOfSupply || '').trim(),
      isDefault: true,
    });
  }

  if (list.length > 0 && !list.some((a) => a.isDefault)) {
    list[0].isDefault = true;
  } else if (list.filter((a) => a.isDefault).length > 1) {
    let found = false;
    for (const a of list) {
      if (a.isDefault && !found) found = true;
      else a.isDefault = false;
    }
  }

  return list;
}

function sanitizeCustomRates(rawRates) {
  if (!Array.isArray(rawRates)) return [];
  const map = new Map();
  for (const r of rawRates) {
    const productName = String(r.productName || r.name || '').trim();
    if (!productName) continue;
    const unit = normalizeUnit(r.unit, 'LTR');
    const rate = Math.max(0, Number(r.rate) || 0);
    const key = `${r.productId ? String(r.productId) : productName.toLowerCase()}__${unit}`;
    map.set(key, {
      productId: r.productId || null,
      productName,
      unit,
      rate,
      updatedAt: r.updatedAt ? new Date(r.updatedAt) : new Date(),
    });
  }
  return Array.from(map.values());
}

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
      addresses,
      customRates,
      phone,
      notes,
      creditDays,
      openingBalance,
      openingBalanceType,
    } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ message: 'Customer name is required' });
    }

    const cleanAddresses = sanitizeAddresses(addresses, {
      address,
      gstin,
      state,
      stateCode,
      placeOfSupply,
    });
    const defaultAddr = cleanAddresses.find((a) => a.isDefault) || cleanAddresses[0] || {};
    const cleanRates = sanitizeCustomRates(customRates);

    const customer = await Customer.create({
      name: String(name).trim(),
      address: defaultAddr.address ?? address ?? '',
      gstin: String(defaultAddr.gstin || gstin || '').toUpperCase().trim(),
      state: defaultAddr.state || state || '',
      stateCode: defaultAddr.stateCode || stateCode || '',
      placeOfSupply: defaultAddr.placeOfSupply || placeOfSupply || '',
      addresses: cleanAddresses,
      customRates: cleanRates,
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
    const existing = await Customer.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ message: 'Customer not found' });
    }

    const updates = {
      name: req.body.name !== undefined ? String(req.body.name).trim() : existing.name,
      address: req.body.address !== undefined ? req.body.address : existing.address,
      gstin:
        req.body.gstin !== undefined
          ? String(req.body.gstin || '').toUpperCase().trim()
          : existing.gstin,
      state: req.body.state !== undefined ? req.body.state : existing.state,
      stateCode: req.body.stateCode !== undefined ? req.body.stateCode : existing.stateCode,
      placeOfSupply:
        req.body.placeOfSupply !== undefined ? req.body.placeOfSupply : existing.placeOfSupply,
      phone: req.body.phone !== undefined ? req.body.phone : existing.phone,
      notes: req.body.notes !== undefined ? req.body.notes : existing.notes,
    };

    if (req.body.addresses !== undefined) {
      const cleanAddresses = sanitizeAddresses(req.body.addresses, {
        address: updates.address,
        gstin: updates.gstin,
        state: updates.state,
        stateCode: updates.stateCode,
        placeOfSupply: updates.placeOfSupply,
      });
      updates.addresses = cleanAddresses;
      const defaultAddr = cleanAddresses.find((a) => a.isDefault) || cleanAddresses[0];
      if (defaultAddr) {
        updates.address = defaultAddr.address;
        updates.gstin = defaultAddr.gstin || updates.gstin;
        updates.state = defaultAddr.state || updates.state;
        updates.stateCode = defaultAddr.stateCode || updates.stateCode;
        updates.placeOfSupply = defaultAddr.placeOfSupply || updates.placeOfSupply;
      }
    }

    if (req.body.customRates !== undefined) {
      updates.customRates = sanitizeCustomRates(req.body.customRates);
    }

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
