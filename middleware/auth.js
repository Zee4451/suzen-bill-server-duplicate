import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import Settings from '../models/Settings.js';

const RUNTIME_FALLBACK_SECRET = crypto.randomBytes(48).toString('hex');

export function getJwtSecret() {
  if (process.env.JWT_SECRET) {
    return process.env.JWT_SECRET;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET environment variable must be set in production');
  }
  return RUNTIME_FALLBACK_SECRET;
}

// In-memory brute-force protection for login and owner unlock routes
const authAttempts = new Map();
const MAX_ATTEMPTS = 5;
const LOCK_WINDOW_MS = 15 * 60 * 1000;
const MAX_RATE_ENTRIES = 500;

function sweepExpiredAttempts(now = Date.now()) {
  if (authAttempts.size <= MAX_RATE_ENTRIES) return;
  for (const [k, entry] of authAttempts.entries()) {
    const expiredLock = entry.lockedUntil && entry.lockedUntil <= now;
    const staleWindow = !entry.lockedUntil && now - entry.firstAt > LOCK_WINDOW_MS;
    if (expiredLock || staleWindow) {
      authAttempts.delete(k);
    }
  }
}

export function getRateKey(req, bucket) {
  const ip = req.ip || req.socket?.remoteAddress || 'local';
  const email =
    bucket === 'login' && req.body?.email
      ? String(req.body.email).trim().toLowerCase()
      : '';
  return email ? `${bucket}:${ip}:${email}` : `${bucket}:${ip}`;
}

export function authRateLimiter(bucket = 'login') {
  return (req, res, next) => {
    const now = Date.now();
    sweepExpiredAttempts(now);
    const key = getRateKey(req, bucket);
    const entry = authAttempts.get(key);
    if (entry && entry.lockedUntil && entry.lockedUntil > now) {
      const waitMins = Math.ceil((entry.lockedUntil - now) / 60000);
      return res.status(429).json({
        message: `Too many failed attempts. Try again in ${waitMins} minute(s).`,
      });
    }
    if (entry && entry.lockedUntil && entry.lockedUntil <= now) {
      authAttempts.delete(key);
    }
    return next();
  };
}

export function recordAuthFailure(req, bucket = 'login') {
  const key = getRateKey(req, bucket);
  const now = Date.now();
  sweepExpiredAttempts(now);
  const prev = authAttempts.get(key);
  const count = !prev || now - prev.firstAt > LOCK_WINDOW_MS ? 1 : prev.count + 1;
  const firstAt = !prev || now - prev.firstAt > LOCK_WINDOW_MS ? now : prev.firstAt;
  const lockedUntil = count >= MAX_ATTEMPTS ? now + LOCK_WINDOW_MS : null;
  authAttempts.set(key, { count, firstAt, lockedUntil });
}

export function clearAuthFailures(req, bucket = 'login') {
  authAttempts.delete(getRateKey(req, bucket));
}

export const protect = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : null;

    if (!token) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const decoded = jwt.verify(token, getJwtSecret());

    const user = await User.findById(decoded.id).select('-passwordHash');
    if (!user) {
      return res.status(401).json({ message: 'User no longer exists' });
    }

    if ((decoded.tv ?? 0) !== (user.tokenVersion ?? 0)) {
      return res.status(401).json({ message: 'Session expired. Please sign in again.' });
    }

    req.user = user;
    next();
  } catch {
    return res.status(401).json({ message: 'Invalid or expired session token' });
  }
};

export const requireOwner = async (req, res, next) => {
  try {
    const ownerToken = String(req.headers['x-owner-token'] || '').trim();
    if (!ownerToken) {
      return res.status(403).json({
        message: 'Owner login required to access Accounts & Dashboard',
        ownerLocked: true,
      });
    }

    const decoded = jwt.verify(ownerToken, getJwtSecret());
    if (!decoded?.owner || String(decoded.id) !== String(req.user?._id)) {
      return res.status(403).json({
        message: 'Owner session expired. Please unlock again.',
        ownerLocked: true,
      });
    }

    const settings = await Settings.findOne({ key: 'company_settings' })
      .select('ownerPinVersion')
      .lean();
    if ((decoded.ov ?? 0) !== (settings?.ownerPinVersion ?? 0)) {
      return res.status(403).json({
        message: 'Owner session expired after PIN change. Please unlock again.',
        ownerLocked: true,
      });
    }

    return next();
  } catch {
    return res.status(403).json({
      message: 'Owner session expired. Please unlock again.',
      ownerLocked: true,
    });
  }
};

export const requireAdmin = (req, res, next) => {
  if (!req.user || !['admin', 'super_admin'].includes(req.user.role)) {
    return res.status(403).json({ message: 'Access denied: Admin role required' });
  }
  return next();
};

export const requireSuperAdmin = (req, res, next) => {
  if (
    req.isAiAssistant ||
    req.headers['x-ai-assistant'] ||
    req.headers['x-assistant-request']
  ) {
    return res.status(403).json({ message: 'Access denied for AI assistant' });
  }
  if (!req.user || req.user.role !== 'super_admin') {
    return res.status(403).json({ message: 'Access denied: Super Admin role required' });
  }
  return next();
};
