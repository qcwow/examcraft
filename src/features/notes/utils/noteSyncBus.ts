import type { PersonalNoteDetail, PersonalNoteSummary } from '../../../../shared/contracts/index.ts';
import {
  clearPersonalNotePresenceInStore,
  syncPersonalNotePresenceToStore,
} from '../../../shared/stores/personalNotesStore';
import { hasMeaningfulNoteDetail, getNonBlankHandwritingPages } from './noteContentUtils';

export interface PersonalNoteChangedEvent {
  userId: string;
  noteId?: string | null;
  targetType?: 'question' | 'chapter' | 'kp' | 'standalone';
  targetId?: string | null;
  courseId?: string | null;
  note?: PersonalNoteDetail | null;
  deleted?: boolean;
  reason?: 'save' | 'transfer' | 'delete' | 'ai_append' | 'sync';
}

interface TargetCacheEntry {
  note: PersonalNoteDetail | null;
  relatedNotes: PersonalNoteSummary[];
  cachedAt: number;
}

const MAX_CACHE_ENTRIES = 60;
let activeCacheUserId: string | null = null;
const targetCache = new Map<string, TargetCacheEntry>();
const listeners = new Set<(ev: PersonalNoteChangedEvent) => void>();

function ensureCacheUser(userId: string | null) {
  if (activeCacheUserId === userId) return;
  activeCacheUserId = userId;
  targetCache.clear();
}

function makeTargetCacheKey(targetType: string, targetId: string): string {
  return `${targetType}:${targetId}`;
}

export function clearPersonalNoteSidebarCache(userId: string | null = null): void {
  activeCacheUserId = userId;
  targetCache.clear();
}

export function getCachedTargetNote(
  userId: string,
  targetType: 'question' | 'chapter' | 'kp',
  targetId: string
): TargetCacheEntry | null {
  ensureCacheUser(userId);
  const key = makeTargetCacheKey(targetType, targetId);
  const found = targetCache.get(key);
  if (!found) return null;
  // Refresh LRU recency
  targetCache.delete(key);
  targetCache.set(key, found);
  return found;
}

export function setCachedTargetNote(
  userId: string,
  targetType: 'question' | 'chapter' | 'kp',
  targetId: string,
  note: PersonalNoteDetail | null,
  relatedNotes: PersonalNoteSummary[] = []
): void {
  if (!userId || !targetId) return;
  ensureCacheUser(userId);
  const key = makeTargetCacheKey(targetType, targetId);
  if (targetCache.has(key)) targetCache.delete(key);
  targetCache.set(key, { note, relatedNotes, cachedAt: Date.now() });
  if (targetCache.size > MAX_CACHE_ENTRIES) {
    const oldest = targetCache.keys().next().value;
    if (oldest) targetCache.delete(oldest);
  }
}

export function invalidateCachedTargetNote(
  userId: string,
  targetType: 'question' | 'chapter' | 'kp',
  targetId: string
): void {
  if (!userId || !targetId) return;
  ensureCacheUser(userId);
  targetCache.delete(makeTargetCacheKey(targetType, targetId));
}

export function subscribePersonalNoteChanges(
  listener: (ev: PersonalNoteChangedEvent) => void
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Broadcasts a personal note save, transfer, AI append, or deletion across ALL open surfaces
 * (DrillView sidebar, dot indicators, MyNotesView, NoteStudioModal, HandwritingWorkbenchModal)
 * with strict per-user isolation and instant cache update.
 */
export function emitPersonalNoteChanged(ev: PersonalNoteChangedEvent): void {
  if (!ev.userId) return;
  ensureCacheUser(ev.userId);

  if (ev.deleted && ev.targetType && ev.targetType !== 'standalone' && ev.targetId) {
    invalidateCachedTargetNote(ev.userId, ev.targetType, ev.targetId);
    clearPersonalNotePresenceInStore(ev.userId, ev.targetType, ev.targetId);
  } else if (ev.note) {
    const n = ev.note;
    const meaningful = hasMeaningfulNoteDetail(n);
    const nonBlankCount = getNonBlankHandwritingPages(n.handwritingDoc).length;
    if (n.targetType !== 'standalone' && n.targetId) {
      const existing = targetCache.get(makeTargetCacheKey(n.targetType, n.targetId));
      setCachedTargetNote(ev.userId, n.targetType, n.targetId, n, existing?.relatedNotes || []);
      syncPersonalNotePresenceToStore(ev.userId, {
        id: n.id,
        courseId: n.courseId,
        targetType: n.targetType,
        targetId: n.targetId,
        noteKind: n.noteKind,
        plainText: n.plainText,
        hasMeaningfulContent: meaningful,
        nonBlankPageCount: nonBlankCount,
        isStarred: n.isStarred,
        revision: n.revision,
        updatedAt: n.updatedAt,
      });
    }
  } else if (ev.targetType && ev.targetType !== 'standalone' && ev.targetId) {
    invalidateCachedTargetNote(ev.userId, ev.targetType, ev.targetId);
  }

  for (const l of listeners) {
    try {
      l(ev);
    } catch {
      // keep bus resilient
    }
  }
}
