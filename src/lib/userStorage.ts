/**
 * Per-user namespaced browser storage & cross-tab auth synchronization.
 * Ensures localStorage keys for personal preferences, drafts, and cursors
 * never leak across different user accounts.
 */

const AUTH_USER_SIGNAL_KEY = 'ec_auth_user_id';
const LEGACY_KEYS_TO_CLEAN = ['ec_courseId', 'ec_tab'];

function scopedKey(userId: string, key: string): string {
  return `ec_u_${userId}_${key}`;
}

export function getUserStorageItem(userId: string | null | undefined, key: string): string | null {
  if (!userId) return null;
  try {
    return localStorage.getItem(scopedKey(userId, key));
  } catch {
    return null;
  }
}

export function setUserStorageItem(userId: string | null | undefined, key: string, value: string): void {
  if (!userId) return;
  try {
    localStorage.setItem(scopedKey(userId, key), value);
  } catch {
    // ignore storage quota errors
  }
}

export function removeUserStorageItem(userId: string | null | undefined, key: string): void {
  if (!userId) return;
  try {
    localStorage.removeItem(scopedKey(userId, key));
  } catch {
    // ignore
  }
}

export function clearLegacyUnscopedKeys(): void {
  try {
    for (const k of LEGACY_KEYS_TO_CLEAN) {
      localStorage.removeItem(k);
    }
  } catch {
    // ignore
  }
}

/**
 * Broadcast active user change across browser tabs via localStorage `storage` event.
 */
export function broadcastAuthUser(userId: string | null): void {
  try {
    if (userId) {
      localStorage.setItem(AUTH_USER_SIGNAL_KEY, userId);
    } else {
      localStorage.removeItem(AUTH_USER_SIGNAL_KEY);
    }
  } catch {
    // ignore
  }
}

export function getBroadcastAuthUserKey(): string {
  return AUTH_USER_SIGNAL_KEY;
}
