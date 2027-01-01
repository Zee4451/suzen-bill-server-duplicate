import express from 'express';
import Product from '../models/Product.js';
import { protect } from '../middleware/auth.js';
import { logAudit } from '../utils/auditLogger.js';
import { normalizeUnit } from '../utils/unitHelpers.js';

const router = express.Router();

function sanitizeUnitConversions(rawConversions, baseUnit) {
  if (!Array.isArray(rawConversions)) return [];
  const base = normalizeUnit(baseUnit, 'LTR');
  const map = new Map();
  for (const conv of rawConversions) {
    const unit = normalizeUnit(conv?.unit, '');
    const factor = Number(conv?.factorToBase);
    if (!unit || unit === base || !Number.isFinite(factor) || factor <= 0) continue;
    map.set(unit, { unit, factorToBase: factor });
  }
  return Array.from(map.values());
}

// GET /api/products?q=
router.get('/', protect, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const filter = q
      ? {
          $or: [
            { name: { $regex: q, $options: 'i' } },
            { hsnCode: { $regex: q, $options: 'i' } },
          ],
        }
      : {};

    const products = await Product.find(filter).sort({ updatedAt: -1 }).limit(200);
    return res.json(products);
  } catch (error) {
    return res.status(500).json({ message: 'Failed to fetch products', error: error.message });
  }
});

// POST /api/products
router.post('/', protect, async (req, res) => {
  try {
    const {
      name,
      packingNote,
      usageNote,
      hsnCode,
      unit,
      unitConversions,
      defaultRate,
      costRate,
      openingQty,
      openingRate,
      minStockLevel,
    } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ message: 'Product name is required' });
    }

    const baseUnit = normalizeUnit(unit, 'LTR');
    const product = await Product.create({
      name: String(name).trim(),
      packingNote: packingNote || '',
      usageNote: usageNote || '',
      hsnCode: hsnCode || '',
      unit: baseUnit,
      unitConversions: sanitizeUnitConversions(unitConversions, baseUnit),
      defaultRate: Number(defaultRate) || 0,
      costRate: Number(costRate) || 0,
      openingQty: Math.max(0, Number(openingQty) || 0),
      openingRate: Math.max(0, Number(openingRate) || 0),
      minStockLevel: minStockLevel !== undefined ? Math.max(0, Number(minStockLevel) || 0) : 50,
    });

    await logAudit({
      user: req.user,
      action: 'CREATE',
      entityType: 'Product',
      entityId: product._id,
      entityLabel: product.name,
      summary: `Added product ${product.name}`,
    });

    return res.status(201).json(product);
  } catch (error) {
    return res.status(400).json({ message: 'Failed to create product', error: error.message });
  }
});

// PUT /api/products/:id
router.put('/:id', protect, async (req, res) => {
  try {
    const baseUnit = normalizeUnit(req.body.unit, 'LTR');
    const updates = {
      name: req.body.name,
      packingNote: req.body.packingNote,
      usageNote: req.body.usageNote,
      hsnCode: req.body.hsnCode,
      unit: baseUnit,
      defaultRate: Number(req.body.defaultRate) || 0,
    };
    if (req.body.unitConversions !== undefined) {
      updates.unitConversions = sanitizeUnitConversions(req.body.unitConversions, baseUnit);
    }
    if (req.body.costRate !== undefined) updates.costRate = Number(req.body.costRate) || 0;
    if (req.body.openingQty !== undefined)
      updates.openingQty = Math.max(0, Number(req.body.openingQty) || 0);
    if (req.body.openingRate !== undefined)
      updates.openingRate = Math.max(0, Number(req.body.openingRate) || 0);
    if (req.body.minStockLevel !== undefined)
      updates.minStockLevel = Math.max(0, Number(req.body.minStockLevel) || 0);

    const product = await Product.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );

    if (!product) {
      return res.status(404).json({ message: 'Product not found' });
    }

    await logAudit({
      user: req.user,
      action: 'UPDATE',
      entityType: 'Product',
      entityId: product._id,
      entityLabel: product.name,
      summary: `Updated product ${product.name}`,
    });

    return res.json(product);
  } catch (error) {
    return res.status(400).json({ message: 'Failed to update product', error: error.message });
  }
});

// DELETE /api/products/:id
router.delete('/:id', protect, async (req, res) => {
  try {
    const deleted = await Product.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ message: 'Product not found' });
    }
    return res.json({ message: 'Product deleted' });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to delete product', error: error.message });
  }
});

export default router;
