import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import Settings from '../models/Settings.js';
import {
  authRateLimiter,
  clearAuthFailures,
  getJwtSecret,
  protect,
  recordAuthFailure,
  requireOwner,
} from '../middleware/auth.js';

const router = express.Router();

function signToken(user) {
  return jwt.sign(
    { id: user._id, tv: user.tokenVersion ?? 0 },
    getJwtSecret(),
    { expiresIn: '7d' }
  );
}

function signOwnerToken(userId, ownerPinVersion = 0) {
  return jwt.sign(
    { id: userId, owner: true, ov: ownerPinVersion },
    getJwtSecret(),
    { expiresIn: '4h' }
  );
}

// POST /api/auth/login
router.post('/login', authRateLimiter('login'), async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
      return res.status(400).json({ message: 'Email and password are required' });
    }

    const user = await User.findOne({ email: email.toLowerCase().trim() });
    if (!user) {
      recordAuthFailure(req, 'login');
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      recordAuthFailure(req, 'login');
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    clearAuthFailures(req, 'login');
    const token = signToken(user);
    return res.json({
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
    });
  } catch (error) {
    return res.status(500).json({ message: 'Login failed', error: error.message });
  }
});

// GET /api/auth/me
router.get('/me', protect, (req, res) => {
  return res.json({
    user: {
      id: req.user._id,
      name: req.user.name,
      email: req.user.email,
      role: req.user.role,
    },
  });
});

// PUT /api/auth/change-password
router.put('/change-password', protect, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (
      typeof currentPassword !== 'string' ||
      typeof newPassword !== 'string' ||
      !currentPassword ||
      newPassword.length < 6
    ) {
      return res.status(400).json({
        message: 'Current password and a new password (min 6 chars) are required',
      });
    }

    const user = await User.findById(req.user._id);
    const isMatch = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!isMatch) {
      return res.status(400).json({ message: 'Current password is incorrect' });
    }

    user.passwordHash = await bcrypt.hash(newPassword, 12);
    user.tokenVersion = (user.tokenVersion ?? 0) + 1;
    await user.save();

    const token = signToken(user);
    return res.json({ message: 'Password updated successfully', token });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to update password', error: error.message });
  }
});

// POST /api/auth/register (admin/super_admin + owner unlocked only)
router.post('/register', protect, requireOwner, async (req, res) => {
  try {
    if (!['admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Admin privileges required' });
    }
    const { name, email, password, role } = req.body || {};
    if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || password.length < 6) {
      return res.status(400).json({ message: 'Valid email and password (min 6 chars) required' });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const existing = await User.findOne({ email: normalizedEmail });
    if (existing) {
      return res.status(409).json({ message: 'An account with this email already exists' });
    }

    let nextRole = role === 'staff' ? 'staff' : 'admin';
    if (role === 'super_admin' && req.user.role === 'super_admin') {
      nextRole = 'super_admin';
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const created = await User.create({
      name: typeof name === 'string' && name.trim() ? name.trim() : 'Staff User',
      email: normalizedEmail,
      passwordHash,
      role: nextRole,
    });

    return res.status(201).json({
      user: {
        id: created._id,
        name: created.name,
        email: created.email,
        role: created.role,
      },
    });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to create user', error: error.message });
  }
});

// GET /api/auth/owner-status
router.get('/owner-status', protect, async (req, res) => {
  try {
    const settings = await Settings.findOne({ key: 'company_settings' }).select('ownerPinHash').lean();
    return res.json({ hasOwnerPin: Boolean(settings?.ownerPinHash) });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to check owner lock status', error: error.message });
  }
});

// POST /api/auth/owner-setup (first-time setup by admin/super_admin when no Owner PIN is configured yet)
router.post('/owner-setup', protect, async (req, res) => {
  try {
    if (!['admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only admin can configure the Owner password' });
    }
    const cleanPin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    if (cleanPin.length < 4) {
      return res.status(400).json({ message: 'Owner password / PIN must be at least 4 characters' });
    }

    let settings = await Settings.findOne({ key: 'company_settings' });
    if (!settings) {
      settings = await Settings.create({ key: 'company_settings' });
    }
    if (settings.ownerPinHash) {
      return res.status(403).json({
        message: 'Owner password is already configured. Please unlock using it.',
      });
    }

    settings.ownerPinHash = await bcrypt.hash(cleanPin, 12);
    settings.ownerPinVersion = (settings.ownerPinVersion ?? 0) + 1;
    await settings.save();

    const ownerToken = signOwnerToken(req.user._id, settings.ownerPinVersion);
    return res.json({ ownerToken, hasOwnerPin: true });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to configure owner lock', error: error.message });
  }
});

// POST /api/auth/owner-unlock
router.post('/owner-unlock', protect, authRateLimiter('owner_unlock'), async (req, res) => {
  try {
    const cleanPin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    if (!cleanPin) {
      return res.status(400).json({ message: 'Owner password / PIN is required' });
    }

    const settings = await Settings.findOne({ key: 'company_settings' })
      .select('ownerPinHash ownerPinVersion')
      .lean();
    if (!settings?.ownerPinHash) {
      return res.status(400).json({
        message: 'Owner password is not set yet. Set it up first.',
        needsSetup: true,
      });
    }

    const isMatch = await bcrypt.compare(cleanPin, settings.ownerPinHash);
    if (!isMatch) {
      recordAuthFailure(req, 'owner_unlock');
      return res.status(401).json({ message: 'Incorrect Owner password / PIN' });
    }

    clearAuthFailures(req, 'owner_unlock');
    const ownerToken = signOwnerToken(req.user._id, settings.ownerPinVersion ?? 0);
    return res.json({ ownerToken, hasOwnerPin: true });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to unlock owner access', error: error.message });
  }
});

// PUT /api/auth/owner-pin (change Owner PIN/password while already unlocked)
router.put('/owner-pin', protect, requireOwner, authRateLimiter('owner_pin'), async (req, res) => {
  try {
    const currentPin = typeof req.body?.currentPin === 'string' ? req.body.currentPin.trim() : '';
    const newPin = typeof req.body?.newPin === 'string' ? req.body.newPin.trim() : '';
    if (!currentPin || newPin.length < 4) {
      return res.status(400).json({
        message: 'Current Owner password and a new password/PIN (min 4 chars) are required',
      });
    }

    const settings = await Settings.findOne({ key: 'company_settings' });
    if (!settings?.ownerPinHash) {
      return res.status(400).json({ message: 'Owner password is not configured yet' });
    }

    const isMatch = await bcrypt.compare(currentPin, settings.ownerPinHash);
    if (!isMatch) {
      recordAuthFailure(req, 'owner_pin');
      return res.status(400).json({ message: 'Current Owner password / PIN is incorrect' });
    }

    clearAuthFailures(req, 'owner_pin');
    settings.ownerPinHash = await bcrypt.hash(newPin, 12);
    settings.ownerPinVersion = (settings.ownerPinVersion ?? 0) + 1;
    await settings.save();

    const ownerToken = signOwnerToken(req.user._id, settings.ownerPinVersion);
    return res.json({ message: 'Owner password / PIN updated successfully', ownerToken });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to update owner password', error: error.message });
  }
});

export default router;
