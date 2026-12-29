import crypto from 'node:crypto';

const MAGIC_HEADER = 'SUZEN_ENCRYPTED_BACKUP_V1';

/**
 * Encrypts a JSON-serializable backup object with AES-256-GCM using a user passphrase.
 * Runs 100% locally using Node's built-in crypto module.
 */
export function encryptBackupPayload(dataObj, passphrase) {
  const pass = String(passphrase || '');
  if (pass.length < 6) {
    throw new Error('Backup passphrase must be at least 6 characters');
  }

  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(pass, salt, 32);

  const plaintext = Buffer.from(JSON.stringify(dataObj), 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    format: MAGIC_HEADER,
    createdAt: new Date().toISOString(),
    kdf: 'scrypt',
    cipher: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

/**
 * Decrypts and verifies an encrypted .suzenbak JSON payload.
 */
export function decryptBackupPayload(envelope, passphrase) {
  if (!envelope || envelope.format !== MAGIC_HEADER) {
    throw new Error('Invalid backup file format');
  }
  const pass = String(passphrase || '');
  if (!pass) {
    throw new Error('Backup passphrase is required');
  }

  const salt = Buffer.from(envelope.salt, 'base64');
  const iv = Buffer.from(envelope.iv, 'base64');
  const authTag = Buffer.from(envelope.authTag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');

  const key = crypto.scryptSync(pass, salt, 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);

  try {
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(decrypted.toString('utf8'));
  } catch {
    throw new Error('Wrong passphrase or corrupted backup file');
  }
}

