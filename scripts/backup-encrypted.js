'use strict';
/**
 * Encrypted Clinic & Database Backup Utility (AES-256-GCM)
 * - Encrypts JSON/SQL dumps with a 32-byte key (BACKUP_ENCRYPTION_KEY)
 * - Produces authenticated ciphertext (IV + AuthTag + Ciphertext) so tampering is detected immediately
 * - Safe round-trip verify helper for automated Restore Tests
 */
const crypto = require('crypto');

function deriveKey(secret) {
  if (!secret || String(secret).trim().length < 16) {
    throw new Error('BACKUP_ENCRYPTION_KEY must be at least 16 characters');
  }
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptBackupBuffer(plainBuffer, secret) {
  const key = deriveKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainBuffer), cipher.final()]);
  const authTag = cipher.getAuthTag();
  // Format: [4B magic "DTBK"][12B iv][16B authTag][ciphertext]
  return Buffer.concat([Buffer.from('DTBK'), iv, authTag, encrypted]);
}

function decryptBackupBuffer(encryptedBuffer, secret) {
  if (!Buffer.isBuffer(encryptedBuffer) || encryptedBuffer.length < 32) {
    throw new Error('Invalid backup buffer');
  }
  const magic = encryptedBuffer.subarray(0, 4).toString('utf8');
  if (magic !== 'DTBK') throw new Error('Invalid backup header');
  const key = deriveKey(secret);
  const iv = encryptedBuffer.subarray(4, 16);
  const authTag = encryptedBuffer.subarray(16, 32);
  const ciphertext = encryptedBuffer.subarray(32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

module.exports = { encryptBackupBuffer, decryptBackupBuffer };
