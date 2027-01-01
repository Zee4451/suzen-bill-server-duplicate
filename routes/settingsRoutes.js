import express from 'express';
import Settings from '../models/Settings.js';
import { protect, requireAdmin, requireOwner } from '../middleware/auth.js';

const router = express.Router();

function sanitizeSettings(settings) {
  const obj = settings.toObject ? settings.toObject() : { ...settings };
  const hasOwnerPin = Boolean(obj.ownerPinHash);
  delete obj.ownerPinHash;
  return { ...obj, hasOwnerPin };
}

// GET /api/settings
router.get('/', protect, async (req, res) => {
  try {
    let settings = await Settings.findOne({ key: 'company_settings' });
    if (!settings) {
      settings = await Settings.create({ key: 'company_settings' });
    }
    return res.json(sanitizeSettings(settings));
  } catch (error) {
    return res.status(500).json({ message: 'Failed to load settings', error: error.message });
  }
});

// PUT /api/settings (admin + owner-unlocked only)
router.put('/', protect, requireAdmin, requireOwner, async (req, res) => {
  try {
    const allowedFields = [
      'companyName',
      'address',
      'phones',
      'logoUrl',
      'signatureUrl',
      'stampUrl',
      'gstin',
      'state',
      'stateCode',
      'bankName',
      'bankBranch',
      'accountNumber',
      'ifscCode',
      'terms',
      'startingSerialNumber',
      'defaultCgstRate',
      'defaultSgstRate',
      'defaultIgstRate',
      'lowStockDefault',
      'allowDuplicateBills',
      'allowRepeatedSerialNumbers',
    ];

    const updates = {};
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        updates[field] =
          field === 'allowDuplicateBills' || field === 'allowRepeatedSerialNumbers'
            ? Boolean(req.body[field])
            : req.body[field];
      }
    }

    if (updates.terms && Array.isArray(updates.terms)) {
      updates.terms = updates.terms
        .map((t) => String(t).trim())
        .filter(Boolean);
    }

    const settings = await Settings.findOneAndUpdate(
      { key: 'company_settings' },
      { $set: updates },
      { new: true, upsert: true, runValidators: true }
    );

    return res.json(sanitizeSettings(settings));
  } catch (error) {
    return res.status(400).json({ message: 'Failed to update settings', error: error.message });
  }
});

export default router;
