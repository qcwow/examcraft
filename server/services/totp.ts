import crypto from 'node:crypto';
import { getSetting, setSetting } from '../db.ts';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function buildOtpAuthUri(username: string, secret: string, issuer = 'ExamCraft'): string {
  const label = encodeURIComponent(`${issuer}:${username}`);
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_SECONDS}`;
}

export function generateTotpCode(secret: string, timestampMs = Date.now()): string {
  const key = base32Decode(secret);
  const counter = Math.floor(timestampMs / 1000 / TOTP_STEP_SECONDS);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  counterBuf.writeUInt32BE(counter >>> 0, 4);

  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const codeInt =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  return String(codeInt % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

export function verifyTotpCode(secret: string, code: string, timestampMs = Date.now(), windowSteps = 1): boolean {
  const clean = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean) || !secret) return false;
  const cleanBuf = Buffer.from(clean, 'utf8');
  for (let delta = -windowSteps; delta <= windowSteps; delta += 1) {
    const candidate = generateTotpCode(secret, timestampMs + delta * TOTP_STEP_SECONDS * 1000);
    const candBuf = Buffer.from(candidate, 'utf8');
    if (candBuf.length === cleanBuf.length && crypto.timingSafeEqual(candBuf, cleanBuf)) {
      return true;
    }
  }
  return false;
}

function getTotpEncryptionKey(): Buffer {
  const envSeed = (process.env.TOTP_ENCRYPTION_KEY || process.env.SESSION_SECRET || '').trim();
  if (envSeed) {
    return crypto.createHash('sha256').update(`examcraft-totp:${envSeed}`).digest();
  }
  let stored = getSetting('security_totp_key', '').trim();
  if (!stored) {
    stored = crypto.randomBytes(32).toString('hex');
    setSetting('security_totp_key', stored);
  }
  return crypto.createHash('sha256').update(`examcraft-totp:${stored}`).digest();
}

export function encryptTotpSecret(secret: string): string {
  const key = getTotpEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

export function decryptTotpSecret(payload: string): string {
  if (!payload) return '';
  if (!payload.startsWith('v1:')) return payload;
  const parts = payload.split(':');
  if (parts.length !== 4) return '';
  const [, ivHex, tagHex, dataHex] = parts;
  const key = getTotpEncryptionKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const dec = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
  return dec.toString('utf8');
}

function hashRecoveryCode(code: string): string {
  const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return crypto.createHash('sha256').update(`examcraft-recovery:${normalized}`).digest('hex');
}

export function generateRecoveryCodes(count = 8): { plainCodes: string[]; hashes: string[] } {
  const plainCodes: string[] = [];
  const hashes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const raw = crypto.randomBytes(5).toString('hex').toUpperCase();
    const formatted = `${raw.slice(0, 5)}-${raw.slice(5, 10)}`;
    plainCodes.push(formatted);
    hashes.push(hashRecoveryCode(formatted));
  }
  return { plainCodes, hashes };
}

export function consumeRecoveryCode(
  inputCode: string,
  hashesJson: string
): { valid: boolean; remainingHashesJson: string; remainingCount: number } {
  const clean = String(inputCode || '').trim();
  if (!clean) {
    return { valid: false, remainingHashesJson: hashesJson, remainingCount: 0 };
  }
  let hashes: string[] = [];
  try {
    const parsed = JSON.parse(hashesJson || '[]');
    if (Array.isArray(parsed)) hashes = parsed.map(String);
  } catch {
    hashes = [];
  }
  const targetHash = hashRecoveryCode(clean);
  const targetBuf = Buffer.from(targetHash, 'utf8');
  let matchIndex = -1;
  for (let i = 0; i < hashes.length; i += 1) {
    const candBuf = Buffer.from(hashes[i], 'utf8');
    if (candBuf.length === targetBuf.length && crypto.timingSafeEqual(candBuf, targetBuf)) {
      matchIndex = i;
      break;
    }
  }
  if (matchIndex === -1) {
    return { valid: false, remainingHashesJson: JSON.stringify(hashes), remainingCount: hashes.length };
  }
  const remaining = hashes.filter((_, idx) => idx !== matchIndex);
  return {
    valid: true,
    remainingHashesJson: JSON.stringify(remaining),
    remainingCount: remaining.length,
  };
}
