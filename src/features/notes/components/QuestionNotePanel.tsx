import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  CloudOff,
  ImagePlus,
  Loader2,
  Maximize2,
  MoreHorizontal,
  PenTool,
  RefreshCw,
  Star,
  Trash2,
  Type,
} from 'lucide-react';
import type {
  PersonalNoteBlock,
  PersonalNoteConflictInfo,
  PersonalNoteDetail,
  PersonalNoteSummary,
} from '../../../../shared/contracts/index.ts';
import { ApiHttpError } from '../../../shared/api/client';
import {
  getUserStorageItem,
  setUserStorageItem,
} from '../../../shared/storage/userStorage';
import {
  acceptServerNoteUpdate,
  makeNoteKey,
  togglePersonalBookmark,
  usePersonalNotesStore,
} from '../../../shared/stores/personalNotesStore';
import { makeLocalId } from '../../handwriting/storage/handwritingStorage';
import { personalNotesApi } from '../api';
import {
  deleteQuestionQuickDraft,
  loadQuestionQuickDraft,
  saveQuestionQuickDraft,
} from '../storage/personalNoteStorage';
import { analyzeAndMergePersonalNotes } from '../utils/personalNoteMerge';
import {
  classifyNoteDisplayMode,
  getNonBlankHandwritingPages,
  getPreferredNonBlankPageIndex,
  hasMeaningfulHandwritingPage,
  hasMeaningfulNoteDetail,
} from '../utils/noteContentUtils';
import { renderFirstNonBlankNoteThumbnail } from '../utils/noteExporter';
import {
  emitPersonalNoteChanged,
  getCachedTargetNote,
  invalidateCachedTargetNote,
  setCachedTargetNote,
  subscribePersonalNoteChanges,
} from '../utils/noteSyncBus';
import { HandwritingPagePreview } from './HandwritingPagePreview';
import { NoteAppendBar } from './NoteAppendBar';
import { NoteContentPreview } from './NoteContentPreview';
import { NoteQuickEditor } from './NoteQuickEditor';

export interface QuestionNotePanelProps {
  userId: string;
  courseId: string;
  questionId: string;
  questionIndex: number;
  questionTitle?: string;
  /** Opens the full split-screen / studio editor directly on this question's note */
  onOpenStudio: (opts: {
    noteId?: string | null;
    mode: 'handwriting' | 'hybrid';
    pageIndex?: number | null;
    appendBlankPage?: boolean;
  }) => void;
}

type PanelSaveState = 'idle' | 'local_saved' | 'saving' | 'saved' | 'offline' | 'error' | 'conflict';

const AUTO_SAVE_DEBOUNCE_MS = 850;
const MAX_AUTO_MERGE_RETRIES = 2;

function pageIndexStorageKey(noteKey: string): string {
  return `qnote_pageidx_v1_${noteKey}`;
}

function makeSyntheticLocalNote(
  userId: string,
  courseId: string,
  questionId: string,
  blocks: PersonalNoteBlock[],
  base: PersonalNoteDetail | null,
  revision: number
): PersonalNoteDetail {
  if (base) {
    return { ...base, contentBlocks: blocks, revision };
  }
  const now = new Date().toISOString();
  return {
    id: `draft:${questionId}`,
    userId,
    courseId,
    courseName: '',
    title: '题目笔记',
    targetType: 'question',
    targetId: questionId,
    chapterId: null,
    chapterTitle: '',
    kpIds: [],
    kpNames: [],
    noteKind: 'text',
    plainTextPreview: '',
    plainText: blocks.map((b) => (b.type === 'text' ? b.markdown : '')).join('\n\n'),
    thumbnailDataUrl: null,
    pageCount: 0,
    nonBlankPageCount: 0,
    hasMeaningfulContent: blocks.length > 0,
    lastPageIndex: 0,
    isStarred: false,
    isExamFocus: false,
    revision,
    contentBlocks: blocks,
    handwritingDoc: null,
    createdAt: now,
    updatedAt: now,
  };
}

async function compressImageFileToDataUrl(file: File, maxEdge = 1280): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.onload = () => {
      const src = String(reader.result || '');
      const img = new Image();
      img.onerror = () => resolve(src);
      img.onload = () => {
        const ratio = Math.min(1, maxEdge / Math.max(img.width || 1, img.height || 1));
        const w = Math.max(1, Math.round(img.width * ratio));
        const h = Math.max(1, Math.round(img.height * ratio));
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d');
        if (!ctx) return resolve(src);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(c.toDataURL('image/jpeg', 0.82));
      };
      img.src = src;
    };
    reader.readAsDataURL(file);
  });
}

export const QuestionNotePanel: React.FC<QuestionNotePanelProps> = ({
  userId,
  courseId,
  questionId,
  questionIndex,
  questionTitle,
  onOpenStudio,
}) => {
  const notesStore = usePersonalNotesStore(userId);
  const bmKey = makeNoteKey('question', questionId);
  const bmEntry = notesStore.entries[bmKey];
  const isBookmarked = Boolean(bmEntry?.isBookmarked);
  const pendingLegacyServerUpdate = notesStore.serverUpdatePending[bmKey];

  const [primaryNote, setPrimaryNote] = useState<PersonalNoteDetail | null>(null);
  const [relatedNotes, setRelatedNotes] = useState<PersonalNoteSummary[]>([]);
  const [selectedRelatedId, setSelectedRelatedId] = useState<string | null>(null);
  const [relatedNoteDetail, setRelatedNoteDetail] = useState<PersonalNoteDetail | null>(null);

  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [saveState, setSaveState] = useState<PanelSaveState>('idle');
  const [saveError, setSaveError] = useState('');
  const [storageWarning, setStorageWarning] = useState('');
  const [conflictInfo, setConflictInfo] = useState<PersonalNoteConflictInfo | null>(null);

  // Empty-state quick draft & inline block editing state
  const [quickDraft, setQuickDraft] = useState('');
  const [editingBlockId, setEditingBlockId] = useState<string | null>(null);
  const [addingAppendText, setAddingAppendText] = useState(false);
  const [appendTextDraft, setAppendTextDraft] = useState('');
  const [pendingInsertAfterId, setPendingInsertAfterId] = useState<string | null>(null);
  const [hwPageIdx, setHwPageIdx] = useState(0);
  const emptyQuickWrapperRef = useRef<HTMLDivElement | null>(null);

  // More menu portal popover
  const [moreOpen, setMoreOpen] = useState(false);
  const [morePos, setMorePos] = useState({ top: 0, left: 0 });
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const imgInputRef = useRef<HTMLInputElement | null>(null);

  // Monotonic editSeq/savedSeq + single-flight serialized save queue per question
  const loadSeqRef = useRef(0);
  const editSeqRef = useRef(0);
  const savedSeqRef = useRef(0);
  const baseRevisionRef = useRef(0);
  const baseNoteRef = useRef<PersonalNoteDetail | null>(null);
  const composingRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirtyRef = useRef(false);
  const loadedRef = useRef(false);
  const activeQuestionIdRef = useRef(questionId);
  const activeNoteRef = useRef<PersonalNoteDetail | null>(null);
  const quickDraftRef = useRef('');
  quickDraftRef.current = quickDraft;
  const quickDraftBlockIdRef = useRef(makeLocalId('blk'));

  interface PendingQuestionSave {
    snapshotNote: PersonalNoteDetail | null;
    blocks: PersonalNoteBlock[];
    seq: number;
    baseNote: PersonalNoteDetail | null;
    baseRevision: number;
  }
  const inFlightByQuestionRef = useRef<Map<string, Promise<PersonalNoteDetail | null>>>(new Map());
  const pendingByQuestionRef = useRef<Map<string, PendingQuestionSave>>(new Map());
  const autoMergeRetriesRef = useRef<Map<string, number>>(new Map());

  const displayedNote = selectedRelatedId ? relatedNoteDetail : primaryNote;
  activeNoteRef.current = displayedNote;

  // Persist a local offline draft copy in unified per-user IndexedDB (truthfully reporting quota/write failures!)
  const persistOfflineDraft = useCallback(
    async (
      qId: string,
      payload: {
        noteId: string | null;
        blocks: PersonalNoteBlock[];
        baseRevision: number;
        baseNote: PersonalNoteDetail | null;
        dirty: boolean;
        editSeq: number;
        savedSeq: number;
        conflictServerNote?: PersonalNoteDetail | null;
        conflictReasons?: string[];
      } | null
    ) => {
      if (!userId || !qId) return;
      if (!payload) {
        await deleteQuestionQuickDraft(userId, qId);
        if (qId === activeQuestionIdRef.current) setStorageWarning('');
        return;
      }
      const res = await saveQuestionQuickDraft(userId, qId, payload);
      if (qId === activeQuestionIdRef.current) {
        if (!res.ok) setStorageWarning(res.error || '本地离线草稿保存失败');
        else setStorageWarning('');
      }
    },
    [userId]
  );

  // Single-flight serialized save per question:
  // - Captures `sentSeq` so an older 200 response NEVER overwrites newer keystrokes typed during a 3s slow save!
  // - Only marks `saved` when `editSeqRef.current === sentSeq`!
  // - On 409 conflict, attempts safe 3-way merge (e.g. concurrent AI append) or shows conflict resolution without force-overwriting!
  const commitSave = useCallback(
    async (
      targetQId: string,
      snapshotNote: PersonalNoteDetail | null,
      blocksToSave: PersonalNoteBlock[],
      options?: {
        force?: boolean;
        createConflictCopy?: boolean;
        sentSeq?: number;
        baseRevisionOverride?: number;
        baseNoteOverride?: PersonalNoteDetail | null;
      }
    ): Promise<PersonalNoteDetail | null> => {
      if (!userId || !targetQId) return null;
      if (!loadedRef.current && targetQId === activeQuestionIdRef.current && !options?.force && !options?.createConflictCopy) {
        return null;
      }

      const seq = options?.sentSeq ?? (targetQId === activeQuestionIdRef.current ? editSeqRef.current : 1);
      const baseRev =
        options?.baseRevisionOverride ??
        (targetQId === activeQuestionIdRef.current ? baseRevisionRef.current : snapshotNote?.revision || 0);
      const baseSnap =
        options?.baseNoteOverride !== undefined
          ? options.baseNoteOverride
          : targetQId === activeQuestionIdRef.current
            ? baseNoteRef.current
            : snapshotNote;

      // Single-flight serialization per question unless explicit conflict resolution
      if (inFlightByQuestionRef.current.has(targetQId) && !options?.force && !options?.createConflictCopy) {
        pendingByQuestionRef.current.set(targetQId, {
          snapshotNote,
          blocks: structuredClone(blocksToSave),
          seq,
          baseNote: baseSnap,
          baseRevision: baseRev,
        });
        return inFlightByQuestionRef.current.get(targetQId) || null;
      }

      const executeLoop = async (): Promise<PersonalNoteDetail | null> => {
        let curNote = snapshotNote;
        let curBlocks = structuredClone(blocksToSave);
        let curSeq = seq;
        let curBaseRev = baseRev;
        let curBaseNote = baseSnap;
        let curForce = Boolean(options?.force);
        let curCopy = Boolean(options?.createConflictCopy);
        let lastSaved: PersonalNoteDetail | null = null;

        while (true) {
          pendingByQuestionRef.current.delete(targetQId);

          const hasAnyNonEmpty =
            curBlocks.some((b) => {
              if (b.type === 'text') return b.markdown.trim().length > 0;
              if (b.type === 'heading') return b.text.trim().length > 0;
              if (b.type === 'formula') return b.latex.trim().length > 0;
              if (b.type === 'code') return b.code.trim().length > 0;
              if (b.type === 'image') return b.dataUrl.length > 0;
              if (b.type === 'handwriting') return true;
              if (b.type === 'ai_quote') return b.markdown.trim().length > 0;
              if (b.type === 'question_ref') return b.stemPreview.trim().length > 0;
              return false;
            }) || Boolean(curNote?.handwritingDoc && getNonBlankHandwritingPages(curNote.handwritingDoc).length > 0);

          if (!curNote && !hasAnyNonEmpty) {
            if (targetQId === activeQuestionIdRef.current) {
              dirtyRef.current = false;
              savedSeqRef.current = Math.max(savedSeqRef.current, curSeq);
              setSaveState('idle');
            }
            await persistOfflineDraft(targetQId, null);
            break;
          }

          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            await persistOfflineDraft(targetQId, {
              noteId: curNote && !curNote.id.startsWith('legacy:') ? curNote.id : null,
              blocks: curBlocks,
              baseRevision: curBaseRev,
              baseNote: curBaseNote,
              dirty: true,
              editSeq: curSeq,
              savedSeq: targetQId === activeQuestionIdRef.current ? savedSeqRef.current : 0,
            });
            if (targetQId === activeQuestionIdRef.current) setSaveState('offline');
            break;
          }

          if (targetQId === activeQuestionIdRef.current) {
            setSaveState('saving');
            setSaveError('');
          }

          try {
            let noteId = curNote?.id || '';
            let expectedRevision: number | undefined = curBaseRev > 0 ? curBaseRev : curNote?.revision;

            // Materialize real DB row lazily if blank or virtual legacy bookmark
            if (!noteId || noteId.startsWith('legacy:')) {
              const ensured = await personalNotesApi.getByTarget({
                targetType: 'question',
                targetId: targetQId,
                courseId,
                title: questionTitle,
                ensureHandwritingPage: false,
                createIfMissing: true,
              });
              if (!ensured.note) throw new Error('无法创建笔记记录');
              noteId = ensured.note.id;
              expectedRevision = ensured.note.revision;
              // If the server already had content (e.g. AI appended right before first local save), merge cleanly!
              if (ensured.note.contentBlocks.length > 0 && !curNote) {
                const localSynth = makeSyntheticLocalNote(userId, courseId, targetQId, curBlocks, null, ensured.note.revision);
                const mergedCheck = analyzeAndMergePersonalNotes(null, localSynth, ensured.note);
                if (mergedCheck.canSafeMerge && mergedCheck.mergedNote) {
                  curBlocks = mergedCheck.mergedNote.contentBlocks;
                  curNote = ensured.note;
                }
              }
            }

            const thumb =
              renderFirstNonBlankNoteThumbnail(curNote?.handwritingDoc) ??
              curNote?.thumbnailDataUrl ??
              null;

            const res = await personalNotesApi.save(noteId, {
              contentBlocks: curBlocks,
              handwritingDoc: curNote?.handwritingDoc ?? undefined,
              thumbnailDataUrl: thumb,
              expectedRevision: curForce ? undefined : expectedRevision,
              force: curForce,
              createConflictCopy: curCopy,
            });

            autoMergeRetriesRef.current.set(targetQId, 0);
            lastSaved = res.note;
            curForce = false;
            curCopy = false;

            const isStillActive = targetQId === activeQuestionIdRef.current;

            if (isStillActive) {
              baseRevisionRef.current = res.note.revision;
              baseNoteRef.current = {
                ...res.note,
                contentBlocks: structuredClone(curBlocks),
                handwritingDoc: curNote?.handwritingDoc ?? res.note.handwritingDoc,
              };
              savedSeqRef.current = Math.max(savedSeqRef.current, curSeq);

              const hasNewerLocalEdits = editSeqRef.current > curSeq;
              if (hasNewerLocalEdits) {
                // User kept typing during a slow save! NEVER overwrite their newer text/blocks with older res.note!
                const latestPending = pendingByQuestionRef.current.get(targetQId);
                const latestNote = activeNoteRef.current;
                const latestBlocks = latestPending?.blocks
                  ? latestPending.blocks
                  : latestNote
                    ? latestNote.contentBlocks
                    : [{ id: quickDraftBlockIdRef.current, type: 'text' as const, markdown: quickDraftRef.current }];

                const patchedActive: PersonalNoteDetail = {
                  ...(latestNote || res.note),
                  id: res.note.id,
                  revision: res.note.revision,
                  contentBlocks: latestBlocks,
                };
                if (selectedRelatedId && res.note.id === selectedRelatedId) {
                  setRelatedNoteDetail(patchedActive);
                } else {
                  setPrimaryNote(patchedActive);
                  setQuickDraft('');
                }
                setSaveState('local_saved');
                await persistOfflineDraft(targetQId, {
                  noteId: res.note.id,
                  blocks: latestBlocks,
                  baseRevision: res.note.revision,
                  baseNote: baseNoteRef.current,
                  dirty: true,
                  editSeq: editSeqRef.current,
                  savedSeq: savedSeqRef.current,
                });

                // Immediately drain the newer edits in the next serialized iteration!
                curNote = patchedActive;
                curBlocks = structuredClone(latestBlocks);
                curSeq = editSeqRef.current;
                curBaseRev = res.note.revision;
                curBaseNote = baseNoteRef.current;
                continue;
              }

              // Latest edit sequence is now confirmed saved on server!
              dirtyRef.current = false;
              await persistOfflineDraft(targetQId, null);
              if (selectedRelatedId && res.note.id === selectedRelatedId) {
                setRelatedNoteDetail(res.note);
              } else {
                setPrimaryNote(res.note);
                setQuickDraft('');
              }
              setConflictInfo(null);
              setSaveState('saved');
              setSaveError('');
            } else {
              // Outgoing question flushed in background: check if another queued edit exists for it
              const queued = pendingByQuestionRef.current.get(targetQId);
              if (queued) {
                curNote = { ...(queued.snapshotNote || res.note), id: res.note.id, revision: res.note.revision };
                curBlocks = queued.blocks;
                curSeq = queued.seq;
                curBaseRev = res.note.revision;
                curBaseNote = res.note;
                continue;
              }
              await persistOfflineDraft(targetQId, null);
            }

            emitPersonalNoteChanged({
              userId,
              note: res.note,
              reason: 'save',
            });
            break;
          } catch (err) {
            if (err instanceof ApiHttpError && err.status === 409) {
              const srv = (err.payload as { serverNote?: PersonalNoteDetail } | undefined)?.serverNote || null;
              if (srv) {
                const isStillActive = targetQId === activeQuestionIdRef.current;
                const latestBlocks = isStillActive
                  ? activeNoteRef.current?.contentBlocks ||
                    (quickDraftRef.current
                      ? [{ id: quickDraftBlockIdRef.current, type: 'text' as const, markdown: quickDraftRef.current }]
                      : curBlocks)
                  : curBlocks;
                const localCandidate = makeSyntheticLocalNote(
                  userId,
                  courseId,
                  targetQId,
                  latestBlocks,
                  isStillActive ? activeNoteRef.current || curNote : curNote,
                  curBaseRev
                );
                const analysis = analyzeAndMergePersonalNotes(curBaseNote, localCandidate, srv);
                const retries = autoMergeRetriesRef.current.get(targetQId) || 0;

                if (analysis.canSafeMerge && analysis.mergedNote && retries < MAX_AUTO_MERGE_RETRIES) {
                  autoMergeRetriesRef.current.set(targetQId, retries + 1);
                  curNote = analysis.mergedNote;
                  curBlocks = structuredClone(analysis.mergedNote.contentBlocks);
                  curBaseRev = srv.revision;
                  curBaseNote = structuredClone(srv);
                  if (isStillActive) {
                    baseRevisionRef.current = srv.revision;
                    baseNoteRef.current = structuredClone(srv);
                    editSeqRef.current += 1;
                    curSeq = editSeqRef.current;
                    if (selectedRelatedId && srv.id === selectedRelatedId) {
                      setRelatedNoteDetail(analysis.mergedNote);
                    } else {
                      setPrimaryNote(analysis.mergedNote);
                      setQuickDraft('');
                    }
                  }
                  continue;
                }

                // True conflict: NEVER auto-force overwrite! Persist conflict state to IDB!
                await persistOfflineDraft(targetQId, {
                  noteId: srv.id,
                  blocks: latestBlocks,
                  baseRevision: curBaseRev,
                  baseNote: curBaseNote,
                  dirty: true,
                  editSeq: isStillActive ? editSeqRef.current : curSeq,
                  savedSeq: isStillActive ? savedSeqRef.current : 0,
                  conflictServerNote: srv,
                  conflictReasons: analysis.reasons,
                });
                if (isStillActive) {
                  setConflictInfo({
                    localNote: localCandidate,
                    serverNote: srv,
                    baseNote: curBaseNote,
                    canSafeMerge: analysis.canSafeMerge,
                    mergedNote: analysis.mergedNote,
                    reasons: analysis.reasons.length ? analysis.reasons : ['其他设备已更新该笔记'],
                    detectedAt: new Date().toISOString(),
                  });
                  setSaveState('conflict');
                  setSaveError('其他设备已更新该笔记');
                }
                break;
              }
            }

            const isStillActive = targetQId === activeQuestionIdRef.current;
            await persistOfflineDraft(targetQId, {
              noteId: curNote && !curNote.id.startsWith('legacy:') ? curNote.id : null,
              blocks: curBlocks,
              baseRevision: curBaseRev,
              baseNote: curBaseNote,
              dirty: true,
              editSeq: isStillActive ? editSeqRef.current : curSeq,
              savedSeq: isStillActive ? savedSeqRef.current : 0,
            });
            if (isStillActive) {
              if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                setSaveState('offline');
                setSaveError('');
              } else {
                setSaveState('error');
                setSaveError((err as Error).message || '保存失败');
              }
            }
            break;
          }
        }
        return lastSaved;
      };

      const promise = executeLoop().finally(() => {
        if (inFlightByQuestionRef.current.get(targetQId) === promise) {
          inFlightByQuestionRef.current.delete(targetQId);
        }
      });
      inFlightByQuestionRef.current.set(targetQId, promise);
      return promise;
    },
    [userId, courseId, questionTitle, selectedRelatedId, persistOfflineDraft]
  );

  // Flush any pending debounced edit immediately for the current question
  const flushPendingSave = useCallback(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (!dirtyRef.current && editSeqRef.current <= savedSeqRef.current) return;
    const qId = activeQuestionIdRef.current;
    const curNote = activeNoteRef.current;
    const seq = editSeqRef.current;
    if (curNote) {
      void commitSave(qId, curNote, curNote.contentBlocks, { sentSeq: seq });
    } else if (quickDraftRef.current.trim()) {
      const blocks: PersonalNoteBlock[] = [
        { id: quickDraftBlockIdRef.current, type: 'text', markdown: quickDraftRef.current },
      ];
      void commitSave(qId, null, blocks, { sentSeq: seq });
    }
  }, [commitSave]);

  const scheduleAutoSave = useCallback(
    (nextNote: PersonalNoteDetail | null, nextBlocks: PersonalNoteBlock[], qId: string) => {
      dirtyRef.current = true;
      editSeqRef.current += 1;
      const seq = editSeqRef.current;

      if (qId === activeQuestionIdRef.current) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          setSaveState('offline');
        } else if (saveState !== 'saving' && !conflictInfo) {
          setSaveState('local_saved');
        }
      }

      void persistOfflineDraft(qId, {
        noteId: nextNote && !nextNote.id.startsWith('legacy:') ? nextNote.id : null,
        blocks: nextBlocks,
        baseRevision: baseRevisionRef.current,
        baseNote: baseNoteRef.current,
        dirty: true,
        editSeq: seq,
        savedSeq: savedSeqRef.current,
        conflictServerNote: conflictInfo?.serverNote ?? null,
        conflictReasons: conflictInfo?.reasons,
      });

      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      if (composingRef.current || conflictInfo) return;
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        if (!composingRef.current && activeQuestionIdRef.current === qId) {
          void commitSave(qId, activeNoteRef.current || nextNote, activeNoteRef.current?.contentBlocks || nextBlocks, {
            sentSeq: editSeqRef.current,
          });
        }
      }, AUTO_SAVE_DEBOUNCE_MS);
    },
    [commitSave, persistOfflineDraft, conflictInfo, saveState]
  );

  // Load question note cleanly (read-only lookup — NEVER creates empty rows!)
  const fetchQuestionNote = useCallback(
    async (qId: string, opts?: { forceNetwork?: boolean }) => {
      if (!userId || !qId) return;
      const seq = ++loadSeqRef.current;

      // Check local IndexedDB draft first (strictly userId-scoped!)
      const localDraft = await loadQuestionQuickDraft(userId, qId).catch(() => null);
      if (loadSeqRef.current !== seq || activeQuestionIdRef.current !== qId) return;

      // Instant render from per-user LRU cache while revalidating (skip if local offline draft exists so we check revision cleanly!)
      const cached = !opts?.forceNetwork && !localDraft ? getCachedTargetNote(userId, 'question', qId) : null;
      if (cached) {
        setPrimaryNote(cached.note);
        setRelatedNotes(cached.relatedNotes);
        baseRevisionRef.current = cached.note?.revision || 0;
        baseNoteRef.current = cached.note ? structuredClone(cached.note) : null;
        loadedRef.current = true;
        setLoading(false);
        setLoadError('');
        if (cached.note?.handwritingDoc) {
          const savedIdxRaw = getUserStorageItem(userId, pageIndexStorageKey(cached.note.id));
          const preferred = savedIdxRaw !== null ? Number(savedIdxRaw) : cached.note.lastPageIndex;
          setHwPageIdx(getPreferredNonBlankPageIndex(cached.note.handwritingDoc, preferred));
        }
        const storeRev = bmEntry?.personalNoteRevision;
        const revMatches = !storeRev || !cached.note || cached.note.revision >= storeRev;
        if (revMatches && Date.now() - cached.cachedAt < 12000) {
          return;
        }
      } else {
        setLoading(true);
        setLoadError('');
      }

      try {
        const res = await personalNotesApi.getByTarget({
          targetType: 'question',
          targetId: qId,
          courseId,
          title: questionTitle,
          createIfMissing: false,
        });
        if (loadSeqRef.current !== seq || activeQuestionIdRef.current !== qId) return;

        let resolvedNote = res.note;
        const rel = res.relatedNotes || [];
        let shouldAutoSyncUp = false;

        if (localDraft?.dirty && Array.isArray(localDraft.blocks) && localDraft.blocks.length > 0) {
          if (localDraft.conflictServerNote && resolvedNote) {
            const localCand = makeSyntheticLocalNote(
              userId,
              courseId,
              qId,
              localDraft.blocks,
              resolvedNote,
              localDraft.baseRevision
            );
            const analysis = analyzeAndMergePersonalNotes(localDraft.baseNote, localCand, resolvedNote);
            resolvedNote = { ...resolvedNote, contentBlocks: localDraft.blocks };
            baseRevisionRef.current = localDraft.baseRevision;
            baseNoteRef.current = localDraft.baseNote;
            editSeqRef.current = Math.max(1, localDraft.editSeq);
            savedSeqRef.current = 0;
            dirtyRef.current = true;
            setConflictInfo({
              localNote: localCand,
              serverNote: res.note!,
              baseNote: localDraft.baseNote,
              canSafeMerge: analysis.canSafeMerge,
              mergedNote: analysis.mergedNote,
              reasons: analysis.reasons.length ? analysis.reasons : localDraft.conflictReasons || ['存在未处理的多端冲突'],
              detectedAt: localDraft.savedAt,
            });
            setSaveState('conflict');
          } else if (resolvedNote) {
            // Compare baseRevision (NEVER local clock timestamps!)
            if (localDraft.baseRevision === resolvedNote.revision || localDraft.baseRevision === 0) {
              resolvedNote = { ...resolvedNote, contentBlocks: localDraft.blocks };
              baseRevisionRef.current = res.note!.revision;
              baseNoteRef.current = localDraft.baseNote || structuredClone(res.note!);
              editSeqRef.current = Math.max(1, localDraft.editSeq);
              savedSeqRef.current = 0;
              dirtyRef.current = true;
              setSaveState('local_saved');
              shouldAutoSyncUp = true;
            } else {
              const localCand = makeSyntheticLocalNote(
                userId,
                courseId,
                qId,
                localDraft.blocks,
                resolvedNote,
                localDraft.baseRevision
              );
              const analysis = analyzeAndMergePersonalNotes(localDraft.baseNote, localCand, resolvedNote);
              if (analysis.canSafeMerge && analysis.mergedNote) {
                resolvedNote = analysis.mergedNote;
                baseRevisionRef.current = res.note!.revision;
                baseNoteRef.current = structuredClone(res.note!);
                editSeqRef.current = Math.max(1, localDraft.editSeq) + 1;
                savedSeqRef.current = 0;
                dirtyRef.current = true;
                setSaveState('local_saved');
                shouldAutoSyncUp = true;
              } else {
                resolvedNote = { ...resolvedNote, contentBlocks: localDraft.blocks };
                baseRevisionRef.current = localDraft.baseRevision;
                baseNoteRef.current = localDraft.baseNote;
                editSeqRef.current = Math.max(1, localDraft.editSeq);
                savedSeqRef.current = 0;
                dirtyRef.current = true;
                setConflictInfo({
                  localNote: localCand,
                  serverNote: res.note!,
                  baseNote: localDraft.baseNote,
                  canSafeMerge: false,
                  mergedNote: null,
                  reasons: analysis.reasons,
                  detectedAt: new Date().toISOString(),
                });
                setSaveState('conflict');
              }
            }
          } else {
            const txt = localDraft.blocks
              .map((b) => (b.type === 'text' ? b.markdown : ''))
              .filter(Boolean)
              .join('\n\n');
            if (txt.trim()) {
              setQuickDraft(txt);
              quickDraftBlockIdRef.current = localDraft.blocks[0]?.id || makeLocalId('blk');
              baseRevisionRef.current = 0;
              baseNoteRef.current = null;
              editSeqRef.current = Math.max(1, localDraft.editSeq);
              savedSeqRef.current = 0;
              dirtyRef.current = true;
              setSaveState('local_saved');
              shouldAutoSyncUp = true;
            }
          }
        } else {
          baseRevisionRef.current = resolvedNote?.revision || 0;
          baseNoteRef.current = resolvedNote ? structuredClone(resolvedNote) : null;
          editSeqRef.current = 0;
          savedSeqRef.current = 0;
          dirtyRef.current = false;
        }

        setCachedTargetNote(userId, 'question', qId, resolvedNote, rel);
        setPrimaryNote(resolvedNote);
        setRelatedNotes(rel);
        loadedRef.current = true;
        setLoading(false);
        setLoadError('');

        if (resolvedNote?.handwritingDoc) {
          const savedIdxRaw = getUserStorageItem(userId, pageIndexStorageKey(resolvedNote.id));
          const preferred = savedIdxRaw !== null ? Number(savedIdxRaw) : resolvedNote.lastPageIndex;
          setHwPageIdx(getPreferredNonBlankPageIndex(resolvedNote.handwritingDoc, preferred));
        } else {
          setHwPageIdx(0);
        }

        if (shouldAutoSyncUp) {
          const blocksToPush = resolvedNote
            ? resolvedNote.contentBlocks
            : localDraft?.blocks || [];
          if (blocksToPush.length > 0) {
            void commitSave(qId, resolvedNote, blocksToPush, { sentSeq: editSeqRef.current });
          }
        }
      } catch (err) {
        if (loadSeqRef.current !== seq || activeQuestionIdRef.current !== qId) return;
        setLoading(false);
        // Offline recovery from unified IndexedDB draft!
        if (localDraft && localDraft.blocks.length > 0) {
          const offlineNote = makeSyntheticLocalNote(
            userId,
            courseId,
            qId,
            localDraft.blocks,
            localDraft.baseNote,
            localDraft.baseRevision
          );
          if (localDraft.baseNote) {
            setPrimaryNote(offlineNote);
          } else {
            const txt = localDraft.blocks
              .map((b) => (b.type === 'text' ? b.markdown : ''))
              .filter(Boolean)
              .join('\n\n');
            setQuickDraft(txt);
          }
          baseRevisionRef.current = localDraft.baseRevision;
          baseNoteRef.current = localDraft.baseNote;
          editSeqRef.current = Math.max(1, localDraft.editSeq);
          savedSeqRef.current = 0;
          dirtyRef.current = true;
          loadedRef.current = true;
          setSaveState('offline');
          return;
        }
        if (!cached) {
          setLoadError((err as Error).message || '加载失败');
        }
      }
    },
    [userId, courseId, questionTitle, bmEntry?.personalNoteRevision, commitSave]
  );

  // Switch question cleanly: flush old question's pending edit BEFORE resetting state!
  useEffect(() => {
    const prevQId = activeQuestionIdRef.current;
    if (prevQId && prevQId !== questionId) {
      flushPendingSave();
    }
    activeQuestionIdRef.current = questionId;
    loadedRef.current = false;
    dirtyRef.current = false;
    editSeqRef.current = 0;
    savedSeqRef.current = 0;
    baseRevisionRef.current = 0;
    baseNoteRef.current = null;
    quickDraftBlockIdRef.current = makeLocalId('blk');
    setSelectedRelatedId(null);
    setRelatedNoteDetail(null);
    setEditingBlockId(null);
    setAddingAppendText(false);
    setAppendTextDraft('');
    setQuickDraft('');
    setConflictInfo(null);
    setStorageWarning('');
    setSaveState('idle');
    setSaveError('');
    setMoreOpen(false);

    void fetchQuestionNote(questionId);

    return () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [questionId, userId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Flush on unmount & page hide so closing the right panel or refreshing never loses the last typed sentence!
  useEffect(() => {
    const onHide = () => {
      flushPendingSave();
    };
    window.addEventListener('pagehide', onHide);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      document.removeEventListener('visibilitychange', onHide);
      flushPendingSave();
    };
  }, [flushPendingSave]);

  // Auto-retry offline draft when browser reconnects
  useEffect(() => {
    const onOnline = () => {
      if ((dirtyRef.current || editSeqRef.current > savedSeqRef.current) && !conflictInfo) {
        flushPendingSave();
      }
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [flushPendingSave, conflictInfo]);

  // Instant cross-surface sync (Scratchpad transfer, NoteStudioModal edit, HandwritingWorkbench tab, AI append, MyNotes edit/delete)
  useEffect(() => {
    return subscribePersonalNoteChanges((ev) => {
      if (ev.userId !== userId) return;
      const matchesPrimary =
        (ev.targetType === 'question' && ev.targetId === questionId) ||
        (ev.noteId && primaryNote?.id && ev.noteId === primaryNote.id);
      const matchesRelated = Boolean(selectedRelatedId && ev.noteId === selectedRelatedId);

      if (!matchesPrimary && !matchesRelated) return;

      if (ev.deleted) {
        if (matchesRelated) {
          setSelectedRelatedId(null);
          setRelatedNoteDetail(null);
          setRelatedNotes((prev) => prev.filter((r) => r.id !== ev.noteId));
        } else {
          setPrimaryNote(null);
          setQuickDraft('');
          setEditingBlockId(null);
          setConflictInfo(null);
          dirtyRef.current = false;
          editSeqRef.current = 0;
          savedSeqRef.current = 0;
          setSaveState('idle');
        }
        return;
      }

      const handleIncomingNote = (incoming: PersonalNoteDetail) => {
        if (activeQuestionIdRef.current !== questionId) return;
        const isEditingDirty = dirtyRef.current || editSeqRef.current > savedSeqRef.current;

        if (!isEditingDirty) {
          baseRevisionRef.current = incoming.revision;
          baseNoteRef.current = structuredClone(incoming);
          if (matchesRelated) {
            setRelatedNoteDetail(incoming);
          } else {
            setPrimaryNote(incoming);
            setQuickDraft('');
            if (incoming.handwritingDoc) {
              setHwPageIdx(getPreferredNonBlankPageIndex(incoming.handwritingDoc, incoming.lastPageIndex));
            }
          }
          setConflictInfo(null);
          setSaveState('saved');
          return;
        }

        // User is actively typing while AI appended or another surface updated the note!
        // Run 3-way safe merge so BOTH user's manual text AND AI's appended block are preserved!
        const curBlocks =
          activeNoteRef.current?.contentBlocks ||
          (quickDraftRef.current
            ? [{ id: quickDraftBlockIdRef.current, type: 'text' as const, markdown: quickDraftRef.current }]
            : []);
        const localCand = makeSyntheticLocalNote(
          userId,
          courseId,
          questionId,
          curBlocks,
          activeNoteRef.current,
          baseRevisionRef.current
        );
        const analysis = analyzeAndMergePersonalNotes(baseNoteRef.current, localCand, incoming);

        if (analysis.canSafeMerge && analysis.mergedNote) {
          baseRevisionRef.current = incoming.revision;
          baseNoteRef.current = structuredClone(incoming);
          editSeqRef.current += 1;
          if (matchesRelated) {
            setRelatedNoteDetail(analysis.mergedNote);
          } else {
            setPrimaryNote(analysis.mergedNote);
            setQuickDraft('');
          }
          setConflictInfo(null);
          setSaveState('local_saved');
          void commitSave(questionId, analysis.mergedNote, analysis.mergedNote.contentBlocks, {
            sentSeq: editSeqRef.current,
            baseRevisionOverride: incoming.revision,
            baseNoteOverride: structuredClone(incoming),
          });
        } else {
          setConflictInfo({
            localNote: localCand,
            serverNote: incoming,
            baseNote: baseNoteRef.current,
            canSafeMerge: false,
            mergedNote: null,
            reasons: analysis.reasons,
            detectedAt: new Date().toISOString(),
          });
          setSaveState('conflict');
        }
      };

      if (ev.note) {
        handleIncomingNote(ev.note);
      } else {
        // e.g. Global AI appended via /api/bookmarks and emitted without full note payload -> fetch & merge without losing unsaved typing!
        invalidateCachedTargetNote(userId, 'question', questionId);
        if (dirtyRef.current || editSeqRef.current > savedSeqRef.current) {
          void personalNotesApi
            .getByTarget({
              targetType: 'question',
              targetId: questionId,
              courseId,
              title: questionTitle,
              createIfMissing: false,
            })
            .then((res) => {
              if (res.note) handleIncomingNote(res.note);
            })
            .catch(() => {});
        } else {
          void fetchQuestionNote(questionId, { forceNetwork: true });
        }
      }
    });
  }, [userId, courseId, questionId, questionTitle, primaryNote?.id, selectedRelatedId, fetchQuestionNote, commitSave]);

  // Load selected related note when user switches pill
  useEffect(() => {
    if (!selectedRelatedId) {
      setRelatedNoteDetail(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    personalNotesApi
      .get(selectedRelatedId)
      .then((res) => {
        if (cancelled) return;
        setRelatedNoteDetail(res.note);
        setLoading(false);
        if (res.note.handwritingDoc) {
          setHwPageIdx(getPreferredNonBlankPageIndex(res.note.handwritingDoc, res.note.lastPageIndex));
        }
      })
      .catch(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedRelatedId]);

  // Close More popover on outside click
  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (moreBtnRef.current?.contains(target) || moreMenuRef.current?.contains(target)) return;
      setMoreOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [moreOpen]);

  const displayMode = useMemo(() => classifyNoteDisplayMode(displayedNote), [displayedNote]);

  // Handle typing in empty quick input
  const handleQuickDraftChange = (val: string) => {
    setQuickDraft(val);
    const blocks: PersonalNoteBlock[] = val.trim()
      ? [{ id: quickDraftBlockIdRef.current, type: 'text', markdown: val }]
      : [];
    scheduleAutoSave(displayedNote, blocks, questionId);
  };

  // Handle inline edit of a specific block inside text_only or hybrid note (preserves ALL other blocks & handwriting!)
  const handleUpdateBlock = (blockId: string, updater: (prev: PersonalNoteBlock) => PersonalNoteBlock) => {
    const cur = activeNoteRef.current;
    if (!cur) return;
    const nextBlocks = cur.contentBlocks.map((b) => (b.id === blockId ? updater(b) : b));
    const nextNote: PersonalNoteDetail = { ...cur, contentBlocks: nextBlocks };
    if (selectedRelatedId) setRelatedNoteDetail(nextNote);
    else setPrimaryNote(nextNote);
    scheduleAutoSave(nextNote, nextBlocks, questionId);
  };

  // Ensure every non-blank handwriting page has an explicit ordered block BEFORE appending/inserting text or images!
  const normalizeBlocksWithHandwritingPages = useCallback(
    (cur: PersonalNoteDetail | null): PersonalNoteBlock[] => {
      const blocks = [...(cur?.contentBlocks || [])];
      if (!cur?.handwritingDoc?.pages?.length) return blocks;
      const referencedIds = new Set(
        blocks
          .filter((b): b is Extract<PersonalNoteBlock, { type: 'handwriting' }> => b.type === 'handwriting')
          .map((b) => b.pageId)
      );
      for (const pg of cur.handwritingDoc.pages) {
        if (!referencedIds.has(pg.id) && hasMeaningfulHandwritingPage(pg)) {
          blocks.push({ id: makeLocalId('blk'), type: 'handwriting', pageId: pg.id });
          referencedIds.add(pg.id);
        }
      }
      return blocks;
    },
    []
  );

  // Append or insert a new text block into ANY note state (pure handwriting, text-only, hybrid, or legacy!)
  const handleCommitAppendText = () => {
    const trimmed = appendTextDraft.trim();
    const insertAfterId = pendingInsertAfterId;
    setAddingAppendText(false);
    setAppendTextDraft('');
    setPendingInsertAfterId(null);
    if (!trimmed) return;
    const cur = activeNoteRef.current;
    const baseBlocks = normalizeBlocksWithHandwritingPages(cur);
    const newBlk: PersonalNoteBlock = { id: makeLocalId('blk'), type: 'text', markdown: trimmed };
    let nextBlocks: PersonalNoteBlock[];
    if (insertAfterId) {
      const idx = baseBlocks.findIndex((b) => b.id === insertAfterId);
      nextBlocks =
        idx >= 0
          ? [...baseBlocks.slice(0, idx + 1), newBlk, ...baseBlocks.slice(idx + 1)]
          : [...baseBlocks, newBlk];
    } else {
      nextBlocks = [...baseBlocks, newBlk];
    }
    if (cur) {
      const nextNote: PersonalNoteDetail = { ...cur, contentBlocks: nextBlocks };
      if (selectedRelatedId) setRelatedNoteDetail(nextNote);
      else setPrimaryNote(nextNote);
      void commitSave(questionId, nextNote, nextBlocks);
    } else {
      void commitSave(questionId, null, nextBlocks);
    }
  };

  // Insert an image block directly from the sidebar (preserving all existing handwriting pages & exact block order!)
  const handlePickImageFile = async (file: File | undefined) => {
    if (!file) return;
    const insertAfterId = pendingInsertAfterId;
    setPendingInsertAfterId(null);
    try {
      const dataUrl = await compressImageFileToDataUrl(file);
      const cur = activeNoteRef.current;
      const baseBlocks = normalizeBlocksWithHandwritingPages(cur);
      if (!cur && quickDraftRef.current.trim()) {
        baseBlocks.push({ id: makeLocalId('blk'), type: 'text', markdown: quickDraftRef.current.trim() });
        setQuickDraft('');
      }
      const newImgBlk: PersonalNoteBlock = { id: makeLocalId('blk'), type: 'image', dataUrl };
      let nextBlocks: PersonalNoteBlock[];
      if (insertAfterId) {
        const idx = baseBlocks.findIndex((b) => b.id === insertAfterId);
        nextBlocks =
          idx >= 0
            ? [...baseBlocks.slice(0, idx + 1), newImgBlk, ...baseBlocks.slice(idx + 1)]
            : [...baseBlocks, newImgBlk];
      } else {
        nextBlocks = [...baseBlocks, newImgBlk];
      }
      if (cur) {
        const nextNote: PersonalNoteDetail = { ...cur, contentBlocks: nextBlocks };
        if (selectedRelatedId) setRelatedNoteDetail(nextNote);
        else setPrimaryNote(nextNote);
        await commitSave(questionId, nextNote, nextBlocks);
      } else {
        await commitSave(questionId, null, nextBlocks);
      }
    } catch (err) {
      setSaveState('error');
      setSaveError((err as Error).message || '图片插入失败');
    }
  };

  // Delete ONLY one handwriting page without touching other pages or text/image blocks
  const handleDeleteHandwritingPage = async (pageId: string) => {
    const cur = activeNoteRef.current;
    if (!cur?.handwritingDoc) return;
    if (!window.confirm('确定仅删除这一页手写内容吗？（不会影响其他页面与文字内容）')) return;
    const remainingPages = cur.handwritingDoc.pages
      .filter((p) => p.id !== pageId)
      .map((p, idx) => ({ ...p, order: idx }));
    const nextHwDoc =
      remainingPages.length > 0
        ? {
            ...cur.handwritingDoc,
            pages: remainingPages,
            activePageId: remainingPages[Math.min(hwPageIdx, remainingPages.length - 1)].id,
            updatedAt: new Date().toISOString(),
          }
        : null;
    const nextBlocks = cur.contentBlocks.filter((b) => !(b.type === 'handwriting' && b.pageId === pageId));
    const nextNote: PersonalNoteDetail = {
      ...cur,
      handwritingDoc: nextHwDoc,
      contentBlocks: nextBlocks,
      pageCount: remainingPages.length,
    };
    if (selectedRelatedId) setRelatedNoteDetail(nextNote);
    else setPrimaryNote(nextNote);
    await commitSave(questionId, nextNote, nextBlocks);
  };

  const handleInsertAfterBlock = (afterBlockId: string, kind: 'text' | 'image') => {
    setPendingInsertAfterId(afterBlockId);
    if (kind === 'text') {
      setAddingAppendText(true);
    } else {
      imgInputRef.current?.click();
    }
  };

  const handleOpenHandwriting = (opts?: { pageIndex?: number; appendBlankPage?: boolean }) => {
    flushPendingSave();
    onOpenStudio({
      noteId: displayedNote && !displayedNote.id.startsWith('legacy:') ? displayedNote.id : null,
      mode: 'handwriting',
      pageIndex: opts?.pageIndex ?? null,
      appendBlankPage: opts?.appendBlankPage ?? false,
    });
  };

  const handleExpandFullStudio = () => {
    flushPendingSave();
    const targetMode = displayMode === 'handwriting_only' ? 'handwriting' : 'hybrid';
    onOpenStudio({
      noteId: displayedNote && !displayedNote.id.startsWith('legacy:') ? displayedNote.id : null,
      mode: targetMode,
      pageIndex: displayMode === 'handwriting_only' ? hwPageIdx : null,
    });
  };

  const handleClearNote = async () => {
    setMoreOpen(false);
    const cur = activeNoteRef.current;
    if (!cur || !hasMeaningfulNoteDetail(cur)) return;
    if (!window.confirm('确定清空本题笔记吗？（含文字与手写页面，清空后无法恢复）')) return;
    if (cur.id.startsWith('legacy:')) {
      await commitSave(questionId, cur, [], { force: true });
      return;
    }
    try {
      await personalNotesApi.remove(cur.id);
      persistOfflineDraft(questionId, null);
      emitPersonalNoteChanged({
        userId,
        noteId: cur.id,
        targetType: cur.targetType,
        targetId: cur.targetId,
        courseId: cur.courseId,
        deleted: true,
        reason: 'delete',
      });
      setPrimaryNote(null);
      setQuickDraft('');
      setSaveState('idle');
    } catch (err) {
      setSaveState('error');
      setSaveError((err as Error).message || '清空失败');
    }
  };

  const handleToggleStar = async () => {
    try {
      await togglePersonalBookmark(userId, {
        courseId,
        targetType: 'question',
        targetId: questionId,
      });
    } catch (err) {
      setSaveState('error');
      setSaveError((err as Error).message || '收藏失败');
    }
  };

  const handleResolveConflict = async (strategy: 'keep_server' | 'overwrite_server' | 'safe_merge' | 'save_copy') => {
    const cur = activeNoteRef.current;
    if (strategy === 'keep_server' && conflictInfo?.serverNote) {
      await persistOfflineDraft(questionId, null);
      dirtyRef.current = false;
      baseRevisionRef.current = conflictInfo.serverNote.revision;
      baseNoteRef.current = structuredClone(conflictInfo.serverNote);
      savedSeqRef.current = editSeqRef.current;
      setPrimaryNote(conflictInfo.serverNote);
      setQuickDraft('');
      setConflictInfo(null);
      setSaveState('saved');
      return;
    }
    if (strategy === 'safe_merge' && conflictInfo?.canSafeMerge && conflictInfo.mergedNote) {
      const merged = conflictInfo.mergedNote;
      baseRevisionRef.current = conflictInfo.serverNote.revision;
      baseNoteRef.current = structuredClone(conflictInfo.serverNote);
      editSeqRef.current += 1;
      setPrimaryNote(merged);
      setConflictInfo(null);
      await commitSave(questionId, merged, merged.contentBlocks, {
        sentSeq: editSeqRef.current,
        baseRevisionOverride: conflictInfo.serverNote.revision,
        baseNoteOverride: structuredClone(conflictInfo.serverNote),
      });
      return;
    }
    const targetNote = cur || conflictInfo?.localNote || null;
    if (!targetNote) return;
    if (strategy === 'overwrite_server') {
      if (!window.confirm('确认使用本机笔记覆盖云端最新版本吗？')) return;
      editSeqRef.current += 1;
      await commitSave(questionId, targetNote, targetNote.contentBlocks, {
        force: true,
        sentSeq: editSeqRef.current,
      });
    } else {
      await commitSave(questionId, targetNote, targetNote.contentBlocks, {
        createConflictCopy: true,
        sentSeq: editSeqRef.current,
      });
      void fetchQuestionNote(questionId, { forceNetwork: true });
    }
  };

  return (
    <div className="p-3.5 space-y-3 text-xs" data-testid="question-note-panel" data-display-mode={displayMode}>
      {/* Hidden image uploader */}
      <input
        ref={imgInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          void handlePickImageFile(f);
        }}
      />

      {/* Minimal Header: 第N题笔记 + Compact Sync Icon | Star, Expand, More */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <h4 className="font-bold text-slate-800 dark:text-slate-100 truncate" data-testid="qnote-header-title">
            第{questionIndex + 1}题笔记
          </h4>

          {/* Compact non-intrusive sync status */}
          {saveState === 'saving' && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500 shrink-0" aria-label="保存中" />
          )}
          {saveState === 'saved' && (
            <span
              data-testid="qnote-saved-icon"
              title="已保存"
              className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-emerald-50 text-emerald-600 shrink-0"
            >
              <Check className="h-2.5 w-2.5" />
            </span>
          )}
          {saveState === 'offline' && (
            <span
              data-testid="qnote-offline-badge"
              className="inline-flex items-center gap-0.5 rounded-md bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 shrink-0 whitespace-nowrap"
            >
              <CloudOff className="h-3 w-3" /> 已保存在本机
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            data-testid="qnote-star-btn"
            onClick={() => void handleToggleStar()}
            className={`inline-flex h-7 w-7 items-center justify-center rounded-lg transition ${
              isBookmarked
                ? 'text-amber-500 bg-amber-50 dark:bg-amber-950/50'
                : 'text-slate-400 hover:bg-slate-100 hover:text-amber-500'
            }`}
            title={isBookmarked ? '已收藏（点击取消）' : '收藏本题'}
            aria-label={isBookmarked ? '取消收藏' : '收藏本题'}
          >
            <Star className={`h-3.5 w-3.5 ${isBookmarked ? 'fill-amber-400 text-amber-500' : ''}`} />
          </button>

          <button
            type="button"
            data-testid="qnote-expand-btn"
            onClick={handleExpandFullStudio}
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-indigo-600 transition"
            title="展开完整笔记编辑器"
            aria-label="展开完整笔记编辑器"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>

          <button
            ref={moreBtnRef}
            type="button"
            data-testid="qnote-more-btn"
            onClick={() => {
              setMoreOpen((prev) => {
                const next = !prev;
                if (next && moreBtnRef.current) {
                  const r = moreBtnRef.current.getBoundingClientRect();
                  const w = 168;
                  setMorePos({
                    top: Math.min(r.bottom + 6, window.innerHeight - 210),
                    left: Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)),
                  });
                }
                return next;
              });
            }}
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition"
            title="更多笔记操作"
            aria-label="更多笔记操作"
          >
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Compact related-notes switcher (shown ONLY when this question links to >1 note) */}
      {relatedNotes.length > 0 && (
        <div className="flex items-center gap-1 overflow-x-auto pb-0.5" data-testid="qnote-related-switcher">
          <button
            type="button"
            onClick={() => setSelectedRelatedId(null)}
            className={`shrink-0 rounded-md px-2 py-0.5 text-[11px] font-semibold transition ${
              !selectedRelatedId
                ? 'bg-indigo-50 text-indigo-700'
                : 'text-slate-500 hover:bg-slate-100'
            }`}
          >
            主笔记
          </button>
          {relatedNotes.map((rn) => (
            <button
              key={rn.id}
              type="button"
              onClick={() => setSelectedRelatedId(rn.id)}
              className={`shrink-0 max-w-[120px] truncate rounded-md px-2 py-0.5 text-[11px] font-semibold transition ${
                selectedRelatedId === rn.id
                  ? 'bg-indigo-50 text-indigo-700'
                  : 'text-slate-500 hover:bg-slate-100'
              }`}
              title={rn.title}
            >
              {rn.title}
            </button>
          ))}
        </div>
      )}

      {/* Local Storage Quota / Persistence Warning */}
      {storageWarning && (
        <div
          data-testid="qnote-storage-warning"
          className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] font-semibold text-rose-700"
        >
          {storageWarning}
        </div>
      )}

      {/* Actionable Save Failure Retry Banner (only shown when actually failed!) */}
      {saveState === 'error' && (
        <button
          type="button"
          data-testid="qnote-retry-save-btn"
          onClick={flushPendingSave}
          className="flex w-full items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-left text-[11px] font-semibold text-rose-700 hover:bg-rose-100 transition"
        >
          <span className="inline-flex items-center gap-1.5 min-w-0">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">保存失败，点击重试{saveError ? `（${saveError}）` : ''}</span>
          </span>
          <RefreshCw className="h-3 w-3 shrink-0" />
        </button>
      )}

      {/* Actionable Version Conflict Banner */}
      {saveState === 'conflict' && conflictInfo && (
        <div
          data-testid="qnote-conflict-banner"
          className="rounded-xl border border-amber-300 bg-amber-50 p-2.5 space-y-2 text-[11px] text-amber-900"
        >
          <div className="font-bold">检测到其他设备已更新该笔记（v{conflictInfo.serverNote.revision}）</div>
          {conflictInfo.reasons.length > 0 && (
            <div className="text-[10px] text-amber-800">{conflictInfo.reasons.join('；')}</div>
          )}
          <div className="flex flex-wrap gap-1.5">
            {conflictInfo.canSafeMerge && (
              <button
                type="button"
                data-testid="qnote-conflict-merge-btn"
                onClick={() => void handleResolveConflict('safe_merge')}
                className="rounded-lg bg-emerald-600 px-2 py-1 font-semibold text-white hover:bg-emerald-700"
              >
                安全合并
              </button>
            )}
            <button
              type="button"
              data-testid="qnote-conflict-copy-btn"
              onClick={() => void handleResolveConflict('save_copy')}
              className="rounded-lg bg-amber-200/80 px-2 py-1 font-semibold text-amber-950 hover:bg-amber-300"
            >
              另存副本
            </button>
            <button
              type="button"
              data-testid="qnote-conflict-server-btn"
              onClick={() => void handleResolveConflict('keep_server')}
              className="rounded-lg bg-white border border-amber-300 px-2 py-1 font-semibold hover:bg-amber-100"
            >
              采用云端
            </button>
            <button
              type="button"
              data-testid="qnote-conflict-overwrite-btn"
              onClick={() => void handleResolveConflict('overwrite_server')}
              className="rounded-lg bg-indigo-600 px-2 py-1 font-semibold text-white hover:bg-indigo-700"
            >
              保留本机（覆盖）
            </button>
          </div>
        </div>
      )}

      {/* Legacy store conflict protection (e.g. Global AI appended while editing) */}
      {pendingLegacyServerUpdate !== undefined && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-2.5 space-y-1.5 text-[11px] text-amber-900">
          <div className="font-bold">AI 助教已追加新内容到本题笔记</div>
          <div className="flex gap-1.5">
            <button
              type="button"
              onClick={() => {
                acceptServerNoteUpdate(userId, 'question', questionId, 'replace_draft');
                void fetchQuestionNote(questionId, { forceNetwork: true });
              }}
              className="rounded-lg bg-indigo-600 px-2 py-1 font-semibold text-white"
            >
              刷新显示
            </button>
          </div>
        </div>
      )}

      {/* Loading / Load Error States */}
      {loading && !displayedNote ? (
        <div className="flex items-center justify-center gap-2 py-8 text-slate-400">
          <Loader2 className="h-4 w-4 animate-spin" /> 加载笔记...
        </div>
      ) : loadError && !displayedNote ? (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 space-y-2 text-rose-700">
          <div className="font-semibold">加载失败：{loadError}</div>
          <button
            type="button"
            onClick={() => void fetchQuestionNote(questionId, { forceNetwork: true })}
            className="rounded-lg bg-rose-600 px-3 py-1 text-[11px] font-bold text-white hover:bg-rose-700"
          >
            重试加载
          </button>
        </div>
      ) : (
        <>
          {/* 4.1 EMPTY STATE: Compact quick input + Unified Append Bar (ZERO DB write until action!) */}
          {displayMode === 'empty' && (
            <div ref={emptyQuickWrapperRef} className="space-y-2" data-testid="qnote-state-empty">
              <NoteQuickEditor
                value={quickDraft}
                onChange={handleQuickDraftChange}
                onBlur={flushPendingSave}
                onCompositionChange={(c) => {
                  composingRef.current = c;
                }}
                minRows={3}
                showActions={false}
                placeholder="记录你的想法……"
              />
              <NoteAppendBar
                bordered={false}
                onAddText={() => {
                  const ta = emptyQuickWrapperRef.current?.querySelector('textarea');
                  ta?.focus();
                }}
                onAddHandwriting={() => handleOpenHandwriting()}
                onAddImage={() => imgInputRef.current?.click()}
              />
            </div>
          )}

          {/* 4.2 TEXT-ONLY STATE: Clean formatted Markdown/LaTeX/code reader + Unified Append Bar */}
          {displayMode === 'text_only' && displayedNote && (
            <div className="space-y-2.5" data-testid="qnote-state-text">
              <NoteContentPreview
                blocks={displayedNote.contentBlocks}
                handwritingDoc={null}
                revision={displayedNote.revision}
                editingBlockId={editingBlockId}
                onStartEditBlock={setEditingBlockId}
                onUpdateBlock={handleUpdateBlock}
                onFlushEdit={flushPendingSave}
                onCompositionChange={(c) => {
                  composingRef.current = c;
                }}
              />

              {addingAppendText ? (
                <div className="space-y-1.5" data-testid="qnote-inline-append-box">
                  <NoteQuickEditor
                    value={appendTextDraft}
                    onChange={setAppendTextDraft}
                    onCompositionChange={(c) => {
                      composingRef.current = c;
                    }}
                    onBlur={() => {
                      if (!composingRef.current && appendTextDraft.trim()) handleCommitAppendText();
                    }}
                    autoFocus
                    minRows={2}
                    showActions={false}
                    placeholder="追加文字、Markdown 或公式……"
                    testId="qnote-append-textarea"
                  />
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setAddingAppendText(false);
                        setAppendTextDraft('');
                        setPendingInsertAfterId(null);
                      }}
                      className="rounded-lg px-2 py-1 text-[11px] text-slate-500 hover:bg-slate-100"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      data-testid="qnote-append-confirm-btn"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={handleCommitAppendText}
                      className="rounded-lg bg-[#5546F5] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700"
                    >
                      保存
                    </button>
                  </div>
                </div>
              ) : (
                <NoteAppendBar
                  onAddText={() => {
                    setPendingInsertAfterId(null);
                    setAddingAppendText(true);
                  }}
                  onAddHandwriting={() => handleOpenHandwriting()}
                  onAddImage={() => {
                    setPendingInsertAfterId(null);
                    imgInputRef.current?.click();
                  }}
                />
              )}
            </div>
          )}

          {/* 4.3 HANDWRITING-ONLY STATE: Crisp vector handwriting preview + Unified Append Bar (freely append text/image/pages!) */}
          {displayMode === 'handwriting_only' && displayedNote?.handwritingDoc && (
            <div className="space-y-2.5" data-testid="qnote-state-handwriting">
              <HandwritingPagePreview
                doc={displayedNote.handwritingDoc}
                activePageIndex={hwPageIdx}
                onActivePageIndexChange={(idx) => {
                  setHwPageIdx(idx);
                  setUserStorageItem(userId, pageIndexStorageKey(displayedNote.id), String(idx));
                }}
                revision={displayedNote.revision}
                onEditPage={(idx) => handleOpenHandwriting({ pageIndex: idx })}
              />

              {addingAppendText ? (
                <div className="space-y-1.5" data-testid="qnote-inline-append-box">
                  <NoteQuickEditor
                    value={appendTextDraft}
                    onChange={setAppendTextDraft}
                    onCompositionChange={(c) => {
                      composingRef.current = c;
                    }}
                    onBlur={() => {
                      if (!composingRef.current && appendTextDraft.trim()) handleCommitAppendText();
                    }}
                    autoFocus
                    minRows={2}
                    showActions={false}
                    placeholder="在手写下方追加文字、Markdown 或公式……"
                    testId="qnote-append-textarea"
                  />
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setAddingAppendText(false);
                        setAppendTextDraft('');
                        setPendingInsertAfterId(null);
                      }}
                      className="rounded-lg px-2 py-1 text-[11px] text-slate-500 hover:bg-slate-100"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      data-testid="qnote-append-confirm-btn"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={handleCommitAppendText}
                      className="rounded-lg bg-[#5546F5] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700"
                    >
                      保存
                    </button>
                  </div>
                </div>
              ) : (
                <NoteAppendBar
                  onAddText={() => {
                    setPendingInsertAfterId(null);
                    setAddingAppendText(true);
                  }}
                  onAddHandwriting={() => handleOpenHandwriting({ appendBlankPage: true })}
                  onAddImage={() => {
                    setPendingInsertAfterId(null);
                    imgInputRef.current?.click();
                  }}
                />
              )}
            </div>
          )}

          {/* 4.4 HYBRID STATE: Ordered stream of text, handwriting previews, formulas, code, images & quotes + Unified Append Bar */}
          {displayMode === 'hybrid' && displayedNote && (
            <div className="space-y-2.5" data-testid="qnote-state-hybrid">
              <NoteContentPreview
                blocks={displayedNote.contentBlocks}
                handwritingDoc={displayedNote.handwritingDoc}
                revision={displayedNote.revision}
                editingBlockId={editingBlockId}
                onStartEditBlock={setEditingBlockId}
                onUpdateBlock={handleUpdateBlock}
                onFlushEdit={flushPendingSave}
                onCompositionChange={(c) => {
                  composingRef.current = c;
                }}
                onEditHandwritingPage={(idx) => handleOpenHandwriting({ pageIndex: idx })}
                onDeleteHandwritingPage={(pid) => void handleDeleteHandwritingPage(pid)}
                onInsertAfterBlock={handleInsertAfterBlock}
              />

              {addingAppendText ? (
                <div className="space-y-1.5" data-testid="qnote-inline-append-box">
                  <NoteQuickEditor
                    value={appendTextDraft}
                    onChange={setAppendTextDraft}
                    onCompositionChange={(c) => {
                      composingRef.current = c;
                    }}
                    onBlur={() => {
                      if (!composingRef.current && appendTextDraft.trim()) handleCommitAppendText();
                    }}
                    autoFocus
                    minRows={2}
                    showActions={false}
                    placeholder={pendingInsertAfterId ? '在此处插入文字或公式……' : '追加文字、Markdown 或公式……'}
                    testId="qnote-append-textarea"
                  />
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setAddingAppendText(false);
                        setAppendTextDraft('');
                        setPendingInsertAfterId(null);
                      }}
                      className="rounded-lg px-2 py-1 text-[11px] text-slate-500 hover:bg-slate-100"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      data-testid="qnote-append-confirm-btn"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={handleCommitAppendText}
                      className="rounded-lg bg-[#5546F5] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700"
                    >
                      保存
                    </button>
                  </div>
                </div>
              ) : (
                <NoteAppendBar
                  onAddText={() => {
                    setPendingInsertAfterId(null);
                    setAddingAppendText(true);
                  }}
                  onAddHandwriting={() => handleOpenHandwriting({ appendBlankPage: true })}
                  onAddImage={() => {
                    setPendingInsertAfterId(null);
                    imgInputRef.current?.click();
                  }}
                />
              )}
            </div>
          )}
        </>
      )}

      {/* Low-Frequency Actions Portal Popover */}
      {moreOpen &&
        createPortal(
          <div
            ref={moreMenuRef}
            data-testid="qnote-more-menu"
            style={{ top: morePos.top, left: morePos.left, width: 168 }}
            className="fixed z-[90] rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 py-1 shadow-xl text-xs"
          >
            <button
              type="button"
              onClick={() => {
                setMoreOpen(false);
                invalidateCachedTargetNote(userId, 'question', questionId);
                void fetchQuestionNote(questionId, { forceNetwork: true });
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              <RefreshCw className="h-3.5 w-3.5 text-slate-400" /> 同步最新笔记
            </button>
            <button
              type="button"
              onClick={() => {
                setMoreOpen(false);
                handleOpenHandwriting({ appendBlankPage: Boolean(displayedNote?.handwritingDoc?.pages?.length) });
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              <PenTool className="h-3.5 w-3.5 text-indigo-500" /> 新建手写页
            </button>
            <button
              type="button"
              onClick={() => {
                setMoreOpen(false);
                imgInputRef.current?.click();
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              <ImagePlus className="h-3.5 w-3.5 text-slate-400" /> 插入图片
            </button>
            {displayMode === 'handwriting_only' && (
              <button
                type="button"
                onClick={() => {
                  setMoreOpen(false);
                  setPendingInsertAfterId(null);
                  setAddingAppendText(true);
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                <Type className="h-3.5 w-3.5 text-slate-400" /> 追加文字
              </button>
            )}
            {displayedNote && hasMeaningfulNoteDetail(displayedNote) && (
              <>
                <div className="my-1 border-t border-slate-100 dark:border-slate-800" />
                <button
                  type="button"
                  onClick={() => void handleClearNote()}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                >
                  <Trash2 className="h-3.5 w-3.5" /> 清空本题笔记
                </button>
              </>
            )}
          </div>,
          document.body
        )}
    </div>
  );
};
