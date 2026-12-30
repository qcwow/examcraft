import crypto from 'node:crypto';

export const DEFAULT_ADMIN_ID = 'admin-default';

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.startsWith('scrypt$')) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  const actualBuf = crypto.scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function getInitialAdminPassword(): string {
  const explicitAdminPwd = (process.env.ADMIN_PASSWORD || '').trim();
  if (explicitAdminPwd) {
    if (process.env.NODE_ENV === 'production' && explicitAdminPwd.length < 10) {
      console.warn('[Security] WARNING: ADMIN_PASSWORD in production is shorter than 10 characters.');
    }
    return explicitAdminPwd;
  }
  const legacyAccessPwd = (process.env.ACCESS_PASSWORD || '').trim();
  if (legacyAccessPwd) {
    if (process.env.NODE_ENV === 'production') {
      console.warn('[Security] WARNING: Using ACCESS_PASSWORD for initial admin bootstrap. Configure a dedicated ADMIN_PASSWORD.');
    }
    return legacyAccessPwd;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      '[Security] Refuse to initialize admin account in production without ADMIN_PASSWORD (or ACCESS_PASSWORD). Set a strong ADMIN_PASSWORD env var.'
    );
  }
  return 'admin123456';
}
