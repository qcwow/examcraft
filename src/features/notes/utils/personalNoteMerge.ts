import type {
  PersonalNoteBlock,
  PersonalNoteDetail,
} from '../../../../shared/contracts/index.ts';
import {
  analyzeAndMergeHandwritingDocs,
  documentsStructurallyEqual,
} from '../../handwriting/utils/handwritingMerge.ts';

export interface PersonalNoteMergeAnalysis {
  canSafeMerge: boolean;
  mergedNote: PersonalNoteDetail | null;
  reasons: string[];
  identical: boolean;
}

function stableBlockSig(b: PersonalNoteBlock): string {
  return JSON.stringify(b);
}

function blocksStructurallyEqual(a: PersonalNoteBlock[], b: PersonalNoteBlock[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (stableBlockSig(a[i]) !== stableBlockSig(b[i])) return false;
  }
  return true;
}

function stringArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function notesStructurallyEqual(
  a: PersonalNoteDetail | null | undefined,
  b: PersonalNoteDetail | null | undefined
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.title !== b.title) return false;
  if ((a.courseId || null) !== (b.courseId || null)) return false;
  if ((a.chapterId || null) !== (b.chapterId || null)) return false;
  if (Boolean(a.isStarred) !== Boolean(b.isStarred)) return false;
  if (Boolean(a.isExamFocus) !== Boolean(b.isExamFocus)) return false;
  if (!stringArraysEqual(a.kpIds || [], b.kpIds || [])) return false;
  if (!blocksStructurallyEqual(a.contentBlocks || [], b.contentBlocks || [])) return false;
  if (!documentsStructurallyEqual(a.handwritingDoc, b.handwritingDoc)) return false;
  return true;
}

function extractPlainTextPreview(blocks: PersonalNoteBlock[]): { plainText: string; preview: string } {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === 'text' || b.type === 'ai_quote') {
      if (b.markdown.trim()) parts.push(b.markdown.trim());
    } else if (b.type === 'heading') {
      if (b.text.trim()) parts.push(b.text.trim());
    } else if (b.type === 'formula') {
      if (b.latex.trim()) parts.push(b.latex.trim());
    } else if (b.type === 'code') {
      if (b.code.trim()) parts.push(b.code.trim());
    } else if (b.type === 'question_ref') {
      if (b.stemPreview.trim()) parts.push(b.stemPreview.trim());
    }
  }
  const plainText = parts.join('\n\n').trim();
  const preview = plainText.replace(/\s+/g, ' ').slice(0, 140);
  return { plainText, preview };
}

/**
 * 3-way conflict analyzer and safe merger for hybrid Personal Notes (text blocks + handwriting pages + AI appends).
 * - Safely merges independent block edits, AI-appended `ai_quote` / `text` blocks, and independent handwriting pages/strokes.
 * - Flags conflict whenever both sides edit the same text/code/formula block differently, delete vs edit a block,
 *   modify title/metadata differently, or produce a handwriting page/erase/undo conflict.
 */
export function analyzeAndMergePersonalNotes(
  baseNote: PersonalNoteDetail | null,
  localNote: PersonalNoteDetail,
  serverNote: PersonalNoteDetail
): PersonalNoteMergeAnalysis {
  if (notesStructurallyEqual(localNote, serverNote)) {
    return {
      canSafeMerge: true,
      identical: true,
      reasons: [],
      mergedNote: structuredClone(serverNote),
    };
  }

  const reasons: string[] = [];

  // 1. Metadata 3-way merge
  const mergeScalar = <T>(
    label: string,
    baseVal: T | undefined,
    localVal: T,
    serverVal: T,
    eq: (x: T, y: T) => boolean = (x, y) => x === y
  ): T => {
    if (eq(localVal, serverVal)) return serverVal;
    if (baseNote && baseVal !== undefined) {
      if (eq(localVal, baseVal)) return serverVal;
      if (eq(serverVal, baseVal)) return localVal;
    }
    reasons.push(`${label}在多端同时被修改`);
    return localVal;
  };

  const mergedTitle = mergeScalar('笔记标题', baseNote?.title, localNote.title, serverNote.title);
  const mergedCourseId = mergeScalar(
    '所属课程',
    baseNote ? baseNote.courseId || null : undefined,
    localNote.courseId || null,
    serverNote.courseId || null
  );
  const mergedChapterId = mergeScalar(
    '所属章节',
    baseNote ? baseNote.chapterId || null : undefined,
    localNote.chapterId || null,
    serverNote.chapterId || null
  );
  const mergedStarred = mergeScalar(
    '收藏状态',
    baseNote ? Boolean(baseNote.isStarred) : undefined,
    Boolean(localNote.isStarred),
    Boolean(serverNote.isStarred)
  );
  const mergedExamFocus = mergeScalar(
    '考前重点标记',
    baseNote ? Boolean(baseNote.isExamFocus) : undefined,
    Boolean(localNote.isExamFocus),
    Boolean(serverNote.isExamFocus)
  );
  const mergedKpIds = mergeScalar(
    '关联知识点',
    baseNote ? baseNote.kpIds || [] : undefined,
    localNote.kpIds || [],
    serverNote.kpIds || [],
    stringArraysEqual
  );

  // 2. Content Blocks 3-way merge
  let mergedBlocks: PersonalNoteBlock[] = [];
  if (!baseNote) {
    // No common base: allow safe merge if overlapping block IDs are identical (e.g., AI appended new block while local added/kept distinct blocks)
    const serverById = new Map(serverNote.contentBlocks.map((b) => [b.id, b]));
    const localById = new Map(localNote.contentBlocks.map((b) => [b.id, b]));
    const merged: PersonalNoteBlock[] = [];
    const seen = new Set<string>();

    // Preserve local order first, then append server-only blocks (such as AI appended quotes or transferred scratchpad pages)
    for (const lb of localNote.contentBlocks) {
      seen.add(lb.id);
      const sb = serverById.get(lb.id);
      if (!sb) {
        merged.push(structuredClone(lb));
      } else if (stableBlockSig(lb) === stableBlockSig(sb)) {
        merged.push(structuredClone(sb));
      } else {
        reasons.push('同一段文字内容在多端被同时修改且缺少共同基线版本');
      }
    }
    for (const sb of serverNote.contentBlocks) {
      if (!seen.has(sb.id)) {
        seen.add(sb.id);
        merged.push(structuredClone(sb));
      }
    }
    // Check if local and server both created different brand-new text blocks without base (possible duplicate text editing on two devices)
    if (
      reasons.length === 0 &&
      localNote.contentBlocks.length > 0 &&
      serverNote.contentBlocks.length > 0 &&
      !localNote.contentBlocks.some((b) => serverById.has(b.id)) &&
      !serverNote.contentBlocks.every((b) => b.type === 'ai_quote' || b.type === 'handwriting') &&
      !localNote.contentBlocks.every((b) => b.type === 'handwriting')
    ) {
      // Allow safe append if one side is purely AI-appended or handwriting; otherwise if both have independent free text with no common base, preserve both cleanly ONLY if server ends with AI quote, else flag conflict!
      const serverHasAiQuote = serverNote.contentBlocks.some((b) => b.type === 'ai_quote');
      if (!serverHasAiQuote) {
        reasons.push('两台设备分别编辑了同一篇笔记的文字内容，需确认保留或合并');
      }
    }
    // Silence unused var warning
    void localById;
    mergedBlocks = merged;
  } else {
    const baseMap = new Map(baseNote.contentBlocks.map((b) => [b.id, b]));
    const localMap = new Map(localNote.contentBlocks.map((b) => [b.id, b]));
    const serverMap = new Map(serverNote.contentBlocks.map((b) => [b.id, b]));

    const orderedIds: string[] = [];
    const seen = new Set<string>();
    const addId = (id: string) => {
      if (!seen.has(id)) {
        seen.add(id);
        orderedIds.push(id);
      }
    };
    // Keep base/local ordering, then append server-only additions (e.g., AI appended quotes / scratchpad transfers!) at the tail
    for (const b of localNote.contentBlocks) addId(b.id);
    for (const b of serverNote.contentBlocks) addId(b.id);
    for (const b of baseNote.contentBlocks) addId(b.id);

    for (const id of orderedIds) {
      const bb = baseMap.get(id);
      const lb = localMap.get(id);
      const sb = serverMap.get(id);

      if (!bb) {
        if (lb && !sb) {
          mergedBlocks.push(structuredClone(lb));
        } else if (!lb && sb) {
          mergedBlocks.push(structuredClone(sb));
        } else if (lb && sb) {
          if (stableBlockSig(lb) === stableBlockSig(sb)) {
            mergedBlocks.push(structuredClone(sb));
          } else {
            reasons.push('新增内容块在多端存在冲突');
          }
        }
        continue;
      }

      if (!lb && sb) {
        if (stableBlockSig(bb) === stableBlockSig(sb)) continue; // cleanly deleted locally
        reasons.push('本地删除的段落已在另一设备被修改');
        continue;
      }

      if (lb && !sb) {
        if (stableBlockSig(bb) === stableBlockSig(lb)) continue; // cleanly deleted on server
        reasons.push('另一设备删除的段落已在本地被修改');
        continue;
      }

      if (!lb && !sb) continue;

      const lSig = stableBlockSig(lb!);
      const sSig = stableBlockSig(sb!);
      const bSig = stableBlockSig(bb);

      if (lSig === sSig) {
        mergedBlocks.push(structuredClone(sb!));
      } else if (lSig === bSig) {
        mergedBlocks.push(structuredClone(sb!));
      } else if (sSig === bSig) {
        mergedBlocks.push(structuredClone(lb!));
      } else {
        reasons.push('同一段落文字在多台设备上同时被修改，需手动选择保留版本');
      }
    }
  }

  // 3. Handwriting Document 3-way merge
  let mergedHw = serverNote.handwritingDoc ? structuredClone(serverNote.handwritingDoc) : null;
  const baseHw = baseNote?.handwritingDoc ?? null;
  const localHw = localNote.handwritingDoc ?? null;
  const serverHw = serverNote.handwritingDoc ?? null;

  if (localHw && serverHw) {
    const hwRes = analyzeAndMergeHandwritingDocs(baseHw, localHw, serverHw);
    if (hwRes.canSafeMerge && hwRes.mergedDoc) {
      mergedHw = hwRes.mergedDoc;
    } else {
      reasons.push(...hwRes.reasons);
    }
  } else if (localHw && !serverHw) {
    if (!baseHw || documentsStructurallyEqual(baseHw, localHw)) {
      // If baseHw existed and local didn't change it while server deleted it, respect server deletion;
      // If baseHw did not exist, local newly added handwriting pages -> keep localHw!
      mergedHw = baseHw ? null : structuredClone(localHw);
    } else {
      reasons.push('另一设备删除了手写页面，但本地有未同步的手写修改');
    }
  } else if (!localHw && serverHw) {
    if (!baseHw || documentsStructurallyEqual(baseHw, serverHw)) {
      mergedHw = baseHw ? null : structuredClone(serverHw);
    } else {
      reasons.push('本地删除了手写页面，但另一设备有新的手写修改');
    }
  } else {
    mergedHw = null;
  }

  if (reasons.length > 0) {
    return {
      canSafeMerge: false,
      mergedNote: null,
      reasons: Array.from(new Set(reasons)),
      identical: false,
    };
  }

  // Ensure handwriting blocks stay consistent with merged handwriting pages
  const validPageIds = new Set((mergedHw?.pages || []).map((p) => p.id));
  const cleanedBlocks = mergedBlocks.filter((b) => b.type !== 'handwriting' || validPageIds.has(b.pageId));
  const { plainText, preview } = extractPlainTextPreview(cleanedBlocks);
  const pageCount = mergedHw?.pages?.length || 0;

  return {
    canSafeMerge: true,
    identical: false,
    reasons: [],
    mergedNote: {
      ...structuredClone(serverNote),
      title: mergedTitle,
      courseId: mergedCourseId,
      chapterId: mergedChapterId,
      kpIds: mergedKpIds,
      isStarred: mergedStarred,
      isExamFocus: mergedExamFocus,
      contentBlocks: cleanedBlocks,
      handwritingDoc: mergedHw,
      plainText,
      plainTextPreview: preview,
      pageCount,
      lastPageIndex: Math.max(0, Math.min(Math.max(0, pageCount - 1), localNote.lastPageIndex || 0)),
      updatedAt: new Date().toISOString(),
    },
  };
}
