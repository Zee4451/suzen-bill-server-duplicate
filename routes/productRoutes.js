import express from 'express';
import Product from '../models/Product.js';
import { protect } from '../middleware/auth.js';
import { logAudit } from '../utils/auditLogger.js';

const router = express.Router();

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
      defaultRate,
      costRate,
      openingQty,
      openingRate,
    } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ message: 'Product name is required' });
    }

    const product = await Product.create({
      name: String(name).trim(),
      packingNote: packingNote || '',
      usageNote: usageNote || '',
      hsnCode: hsnCode || '',
      unit: String(unit || 'LTR').toUpperCase().trim(),
      defaultRate: Number(defaultRate) || 0,
      costRate: Number(costRate) || 0,
      openingQty: Math.max(0, Number(openingQty) || 0),
      openingRate: Math.max(0, Number(openingRate) || 0),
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
    const updates = {
      name: req.body.name,
      packingNote: req.body.packingNote,
      usageNote: req.body.usageNote,
      hsnCode: req.body.hsnCode,
      unit: String(req.body.unit || 'LTR').toUpperCase().trim(),
      defaultRate: Number(req.body.defaultRate) || 0,
    };
    if (req.body.costRate !== undefined) updates.costRate = Number(req.body.costRate) || 0;
    if (req.body.openingQty !== undefined)
      updates.openingQty = Math.max(0, Number(req.body.openingQty) || 0);
    if (req.body.openingRate !== undefined)
      updates.openingRate = Math.max(0, Number(req.body.openingRate) || 0);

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
