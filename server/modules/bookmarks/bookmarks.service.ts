import { db, nowIso, runInTransaction, safeJsonParse, uid, withDbRetry } from '../../db.ts';
import { HttpError } from '../../services/permissions.ts';
import { getShanghaiDate } from '../../services/time.ts';

export type BookmarkTargetType = 'chapter' | 'question' | 'kp';
export type NoteWriteMode = 'replace' | 'append';

export interface BookmarkRecordView {
  id: string;
  userId: string;
  courseId: string;
  targetType: BookmarkTargetType;
  targetId: string;
  isBookmarked: boolean;
  noteMarkdown: string;
  /** True iff there is non-whitespace text, media/formula/code blocks, or non-blank handwriting ink */
  hasNote?: boolean;
  noteKind?: 'text' | 'handwriting' | 'hybrid' | null;
  personalNoteId?: string | null;
  personalNoteRevision?: number;
  nonBlankPageCount?: number;
  updatedAt: string;
}

function countNonBlankHwPagesFromJson(rawJson: unknown): number {
  if (!rawJson) return 0;
  const doc = safeJsonParse<{ pages?: Array<{ strokes?: Array<{ tool?: string; points?: unknown[] }>; shapes?: unknown[]; texts?: unknown[] }> } | null>(
    String(rawJson),
    null
  );
  if (!doc || !Array.isArray(doc.pages)) return 0;
  let count = 0;
  for (const p of doc.pages) {
    if (!p) continue;
    const realStrokes = Array.isArray(p.strokes)
      ? p.strokes.filter((s) => s && s.tool !== 'eraser_pixel' && Array.isArray(s.points) && s.points.length > 0)
      : [];
    const shapes = Array.isArray(p.shapes) ? p.shapes.length : 0;
    const texts = Array.isArray(p.texts) ? p.texts.length : 0;
    if (realStrokes.length > 0 || shapes > 0 || texts > 0) count += 1;
  }
  return count;
}

function hasNonEmptyContentBlocksFromJson(rawJson: unknown): boolean {
  if (!rawJson) return false;
  const blocks = safeJsonParse<Array<Record<string, unknown>>>(String(rawJson), []);
  if (!Array.isArray(blocks)) return false;
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    const type = String(b.type || '');
    if (type === 'heading' && String(b.text || '').trim().length > 0) return true;
    if (type === 'text' && String(b.markdown || '').trim().length > 0) return true;
    if (type === 'formula' && String(b.latex || '').trim().length > 0) return true;
    if (type === 'code' && String(b.code || '').trim().length > 0) return true;
    if (type === 'image' && String(b.dataUrl || '').trim().length > 0) return true;
    if (type === 'question_ref' && String(b.stemPreview || '').trim().length > 0) return true;
    if (type === 'ai_quote' && String(b.markdown || '').trim().length > 0) return true;
  }
  return false;
}

function computePersonalNotePresence(row: Record<string, unknown> | undefined): {
  hasNote: boolean;
  noteKind: 'text' | 'handwriting' | 'hybrid' | null;
  personalNoteId: string | null;
  personalNoteRevision: number;
  nonBlankPageCount: number;
  isStarred: boolean;
  plainText: string;
  updatedAt: string;
} | null {
  if (!row) return null;
  const nonBlankPageCount = countNonBlankHwPagesFromJson(row.handwriting_doc_json);
  const plainText = String(row.plain_text || '');
  const hasRichTextOrMedia = hasNonEmptyContentBlocksFromJson(row.content_blocks_json) || plainText.trim().length > 0;
  const hasNote = nonBlankPageCount > 0 || hasRichTextOrMedia;
  let noteKind: 'text' | 'handwriting' | 'hybrid' | null = null;
  if (nonBlankPageCount > 0 && hasRichTextOrMedia) noteKind = 'hybrid';
  else if (nonBlankPageCount > 0) noteKind = 'handwriting';
  else if (hasRichTextOrMedia) noteKind = 'text';
  return {
    hasNote,
    noteKind,
    personalNoteId: String(row.id),
    personalNoteRevision: Number(row.revision || 1),
    nonBlankPageCount,
    isStarred: Boolean(row.is_starred),
    plainText,
    updatedAt: String(row.updated_at || ''),
  };
}

export interface ResolvedBookmarkTarget {
  targetType: BookmarkTargetType;
  targetId: string;
  courseId: string;
  resolvedFromExamItemId?: string;
}

/**
 * Resolve and validate the canonical target entity (`question`, `chapter`, or `kp`) for a user.
 * - Maps an `exam_items.id` (belonging to the user) automatically to its canonical `questions.id`.
 * - Enforces private question ownership isolation (user cannot write/read notes on another user's private question).
 * - Resolves the authoritative `course_id` from the real entity row so courseId drift never hides a saved note.
 */
export function resolveCanonicalBookmarkTarget(
  userId: string,
  targetType: BookmarkTargetType,
  rawTargetId: string,
  fallbackCourseId?: string
): ResolvedBookmarkTarget {
  const cleanId = String(rawTargetId || '').trim();
  if (!cleanId) {
    throw new HttpError(400, '缺少目标 targetId', 'BAD_REQUEST');
  }

  const userRow = db.prepare('SELECT role FROM users WHERE id = ?').get(userId) as { role?: string } | undefined;
  const isAdmin = userRow?.role === 'admin';

  if (targetType === 'question') {
    let qRow = db
      .prepare('SELECT id, course_id, owner_user_id FROM questions WHERE id = ?')
      .get(cleanId) as { id: string; course_id: string; owner_user_id: string | null } | undefined;

    let resolvedFromExamItemId: string | undefined;
    if (!qRow) {
      // Check if caller/AI passed an exam_items.id instead of the canonical questions.id
      const itemRow = db
        .prepare(`
          SELECT ei.id AS exam_item_id, ei.question_id, e.user_id
          FROM exam_items ei
          JOIN exams e ON e.id = ei.exam_id
          WHERE ei.id = ?
        `)
        .get(cleanId) as { exam_item_id: string; question_id: string; user_id: string } | undefined;
      if (itemRow && (itemRow.user_id === userId || isAdmin)) {
        qRow = db
          .prepare('SELECT id, course_id, owner_user_id FROM questions WHERE id = ?')
          .get(itemRow.question_id) as { id: string; course_id: string; owner_user_id: string | null } | undefined;
        if (qRow) resolvedFromExamItemId = itemRow.exam_item_id;
      }
    }

    if (qRow) {
      if (qRow.owner_user_id && qRow.owner_user_id !== userId && !isAdmin) {
        throw new HttpError(403, '无权访问或修改其他用户的私有题目笔记', 'FORBIDDEN');
      }
      return {
        targetType: 'question',
        targetId: qRow.id,
        courseId: qRow.course_id,
        ...(resolvedFromExamItemId ? { resolvedFromExamItemId } : {}),
      };
    }

    // Preserve compatibility for non-DB test/general targetIds only when fallbackCourseId is provided and valid
    if (fallbackCourseId) {
      const courseExists = db.prepare('SELECT id FROM courses WHERE id = ?').get(fallbackCourseId);
      if (courseExists) {
        return { targetType: 'question', targetId: cleanId, courseId: fallbackCourseId };
      }
    }
    throw new HttpError(404, '目标题目不存在或已被删除', 'NOT_FOUND');
  }

  if (targetType === 'chapter') {
    const chRow = db.prepare('SELECT id, course_id FROM chapters WHERE id = ?').get(cleanId) as
      | { id: string; course_id: string }
      | undefined;
    if (chRow) {
      return { targetType: 'chapter', targetId: chRow.id, courseId: chRow.course_id };
    }
    if (fallbackCourseId) {
      const courseExists = db.prepare('SELECT id FROM courses WHERE id = ?').get(fallbackCourseId);
      if (courseExists) return { targetType: 'chapter', targetId: cleanId, courseId: fallbackCourseId };
    }
    throw new HttpError(404, '目标章节不存在', 'NOT_FOUND');
  }

  if (targetType === 'kp') {
    const kpRow = db.prepare('SELECT id, course_id FROM knowledge_points WHERE id = ?').get(cleanId) as
      | { id: string; course_id: string }
      | undefined;
    if (kpRow) {
      return { targetType: 'kp', targetId: kpRow.id, courseId: kpRow.course_id };
    }
    if (fallbackCourseId) {
      const courseExists = db.prepare('SELECT id FROM courses WHERE id = ?').get(fallbackCourseId);
      if (courseExists) return { targetType: 'kp', targetId: cleanId, courseId: fallbackCourseId };
    }
    throw new HttpError(404, '目标知识点不存在', 'NOT_FOUND');
  }

  throw new HttpError(400, '不支持的 targetType', 'BAD_REQUEST');
}

export function listBookmarksForUser(userId: string, courseId: string, targetType?: string): BookmarkRecordView[] {
  const conds = ['user_id = ?', 'course_id = ?'];
  const params: string[] = [userId, courseId];
  if (targetType) {
    conds.push('target_type = ?');
    params.push(targetType);
  }
  const rows = db
    .prepare(`SELECT * FROM user_notes_bookmarks WHERE ${conds.join(' AND ')} ORDER BY updated_at DESC`)
    .all(...params) as Array<Record<string, unknown>>;

  // Merge rich personal_notes (including pure handwriting / image / formula notes that have no text in user_notes_bookmarks!)
  const pnConds = ['user_id = ?', 'course_id = ?', "target_type != 'standalone'", 'target_id IS NOT NULL'];
  const pnParams: string[] = [userId, courseId];
  if (targetType) {
    pnConds.push('target_type = ?');
    pnParams.push(targetType);
  }
  const pnRows = db
    .prepare(
      `SELECT id, course_id, target_type, target_id, content_blocks_json, plain_text, handwriting_doc_json, is_starred, revision, updated_at
       FROM personal_notes WHERE ${pnConds.join(' AND ')}`
    )
    .all(...pnParams) as Array<Record<string, unknown>>;

  const pnMap = new Map<string, Record<string, unknown>>();
  for (const pr of pnRows) {
    pnMap.set(`${String(pr.target_type)}:${String(pr.target_id)}`, pr);
  }

  const out: BookmarkRecordView[] = [];
  const seenKeys = new Set<string>();

  for (const r of rows) {
    const tType = String(r.target_type) as BookmarkTargetType;
    const tId = String(r.target_id);
    const key = `${tType}:${tId}`;
    seenKeys.add(key);
    const noteMd = String(r.note_markdown || '');
    const pn = computePersonalNotePresence(pnMap.get(key));
    const hasLegacyText = noteMd.trim().length > 0;
    const hasNote = pn ? pn.hasNote || hasLegacyText : hasLegacyText;
    const noteKind = pn?.noteKind || (hasLegacyText ? 'text' : null);

    out.push({
      id: String(r.id),
      userId: String(r.user_id),
      courseId: String(r.course_id),
      targetType: tType,
      targetId: tId,
      isBookmarked: Boolean(r.is_bookmarked) || Boolean(pn?.isStarred),
      noteMarkdown: noteMd,
      hasNote,
      noteKind,
      personalNoteId: pn?.personalNoteId ?? null,
      personalNoteRevision: pn?.personalNoteRevision,
      nonBlankPageCount: pn?.nonBlankPageCount ?? 0,
      updatedAt: pn && pn.updatedAt > String(r.updated_at || '') ? pn.updatedAt : String(r.updated_at),
    });
  }

  // Include targets that exist ONLY in personal_notes (e.g., pure handwriting notes never saved to user_notes_bookmarks)
  for (const [key, pr] of pnMap.entries()) {
    if (seenKeys.has(key)) continue;
    const pn = computePersonalNotePresence(pr);
    if (!pn || (!pn.hasNote && !pn.isStarred)) continue;
    out.push({
      id: pn.personalNoteId || `pn_${key}`,
      userId,
      courseId: String(pr.course_id || courseId),
      targetType: String(pr.target_type) as BookmarkTargetType,
      targetId: String(pr.target_id),
      isBookmarked: pn.isStarred,
      noteMarkdown: pn.plainText,
      hasNote: pn.hasNote,
      noteKind: pn.noteKind,
      personalNoteId: pn.personalNoteId,
      personalNoteRevision: pn.personalNoteRevision,
      nonBlankPageCount: pn.nonBlankPageCount,
      updatedAt: pn.updatedAt,
    });
  }

  out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return out;
}

export function getBookmarkForUser(
  userId: string,
  targetType: BookmarkTargetType,
  rawTargetId: string
): BookmarkRecordView | null {
  let targetId = String(rawTargetId || '').trim();
  if (!targetId) throw new HttpError(400, '缺少 targetId', 'BAD_REQUEST');

  try {
    const resolved = resolveCanonicalBookmarkTarget(userId, targetType, targetId);
    targetId = resolved.targetId;
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 403) throw err;
    // If target row doesn't exist, still query exact key cleanly and return null if absent
  }

  const row = db
    .prepare('SELECT * FROM user_notes_bookmarks WHERE user_id = ? AND target_type = ? AND target_id = ?')
    .get(userId, targetType, targetId) as Record<string, unknown> | undefined;
  const pnRow = db
    .prepare(
      `SELECT id, course_id, target_type, target_id, content_blocks_json, plain_text, handwriting_doc_json, is_starred, revision, updated_at
       FROM personal_notes WHERE user_id = ? AND target_type = ? AND target_id = ?`
    )
    .get(userId, targetType, targetId) as Record<string, unknown> | undefined;
  const pn = computePersonalNotePresence(pnRow);

  if (!row && (!pn || (!pn.hasNote && !pn.isStarred))) return null;

  const noteMd = String(row?.note_markdown || pn?.plainText || '');
  const hasLegacyText = noteMd.trim().length > 0;
  const hasNote = pn ? pn.hasNote || hasLegacyText : hasLegacyText;

  return {
    id: String(row?.id || pn?.personalNoteId || ''),
    userId,
    courseId: String(row?.course_id || pnRow?.course_id || ''),
    targetType,
    targetId,
    isBookmarked: Boolean(row?.is_bookmarked) || Boolean(pn?.isStarred),
    noteMarkdown: noteMd,
    hasNote,
    noteKind: pn?.noteKind || (hasLegacyText ? 'text' : null),
    personalNoteId: pn?.personalNoteId ?? null,
    personalNoteRevision: pn?.personalNoteRevision,
    nonBlankPageCount: pn?.nonBlankPageCount ?? 0,
    updatedAt: String(
      pn && pn.updatedAt > String(row?.updated_at || '') ? pn.updatedAt : row?.updated_at || pn?.updatedAt || ''
    ),
  };
}

export function upsertBookmarkForUser(
  userId: string,
  params: {
    courseId?: string;
    targetType?: BookmarkTargetType;
    targetId?: string;
    isBookmarked?: boolean;
    noteMarkdown?: string;
    mode?: NoteWriteMode;
    confirmClear?: boolean;
    appendHeader?: string;
    source?: 'manual' | 'ai';
    /** Internal flag used when personalNotes.service syncs back to avoid circular re-rewriting */
    skipPersonalNoteSync?: boolean;
  }
) {
  const { targetType, targetId: rawTargetId, isBookmarked, noteMarkdown, mode = 'replace', confirmClear = false, appendHeader, source } = params;
  if (!targetType || !rawTargetId) {
    throw new HttpError(400, '缺少 targetType / targetId', 'BAD_REQUEST');
  }
  if (!['chapter', 'question', 'kp'].includes(targetType)) {
    throw new HttpError(400, 'targetType 必须为 chapter / question / kp', 'BAD_REQUEST');
  }

  const resolved = resolveCanonicalBookmarkTarget(userId, targetType, rawTargetId, params.courseId);
  const effectiveCourseId = resolved.courseId;
  const effectiveTargetId = resolved.targetId;

  const now = nowIso();
  const txResult = withDbRetry(() =>
    runInTransaction(() => {
      const existing = db
        .prepare(
          'SELECT id, course_id, is_bookmarked, note_markdown FROM user_notes_bookmarks WHERE user_id = ? AND target_type = ? AND target_id = ?'
        )
        .get(userId, targetType, effectiveTargetId) as
        | { id: string; course_id: string; is_bookmarked: number; note_markdown: string }
        | undefined;

      const existingNote = String(existing?.note_markdown || '');
      const nextFav = isBookmarked !== undefined ? (isBookmarked ? 1 : 0) : existing?.is_bookmarked || 0;

      let nextNote = existingNote;
      let modeApplied: NoteWriteMode | 'unchanged' = 'unchanged';

      if (noteMarkdown !== undefined) {
        const incoming = String(noteMarkdown);
        const incomingTrimmed = incoming.trim();

        if (mode === 'append') {
          modeApplied = 'append';
          if (incomingTrimmed.length > 0) {
            const block = appendHeader ? `${appendHeader}\n${incomingTrimmed}` : incomingTrimmed;
            if (!existingNote.trim()) {
              nextNote = block;
            } else if (existingNote.includes(incomingTrimmed)) {
              nextNote = existingNote;
            } else {
              nextNote = `${existingNote.trimEnd()}\n\n---\n${block}`;
            }
          }
        } else {
          if (existingNote.trim().length > 0 && incomingTrimmed.length === 0 && !confirmClear) {
            throw new HttpError(
              409,
              '当前已有个人笔记，清空保存需要明确确认（confirmClear: true），以防止误覆盖',
              'EMPTY_NOTE_OVERWRITE_BLOCKED'
            );
          }
          nextNote = incoming;
          modeApplied = 'replace';
        }
      }

      const recordId = existing?.id || uid();
      db.prepare(`
        INSERT INTO user_notes_bookmarks (id, user_id, course_id, target_type, target_id, is_bookmarked, note_markdown, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, target_type, target_id) DO UPDATE SET
          course_id = excluded.course_id,
          is_bookmarked = excluded.is_bookmarked,
          note_markdown = excluded.note_markdown,
          updated_at = excluded.updated_at
      `).run(recordId, userId, effectiveCourseId, targetType, effectiveTargetId, nextFav, nextNote, now);

      // Atomically synchronize existing `personal_notes` row WITHOUT ever clobbering handwriting pages or concurrent blocks!
      const pnRow = db
        .prepare(
          `SELECT id, content_blocks_json, plain_text, handwriting_doc_json, is_starred, revision
           FROM personal_notes WHERE user_id = ? AND target_type = ? AND target_id = ?`
        )
        .get(userId, targetType, effectiveTargetId) as
        | {
            id: string;
            content_blocks_json: string;
            plain_text: string;
            handwriting_doc_json: string | null;
            is_starred: number;
            revision: number;
          }
        | undefined;

      if (pnRow) {
        let blocks = safeJsonParse<Array<Record<string, unknown>>>(pnRow.content_blocks_json || '[]', []);
        let changedContent = false;
        if (noteMarkdown !== undefined && mode === 'append') {
          const incomingTrimmed = String(noteMarkdown).trim();
          if (incomingTrimmed.length > 0 && !String(pnRow.plain_text || '').includes(incomingTrimmed)) {
            const blockText = appendHeader ? `${appendHeader}\n${incomingTrimmed}` : incomingTrimmed;
            const isAiAppend = Boolean(appendHeader) || source === 'ai';
            const sourceLabel = appendHeader ? appendHeader.replace(/\*+/g, '').trim() : 'AI 私人老师';
            blocks = [
              ...blocks,
              isAiAppend
                ? { id: `blk_${uid().slice(0, 8)}`, type: 'ai_quote', sourceLabel, markdown: incomingTrimmed }
                : { id: `blk_${uid().slice(0, 8)}`, type: 'text', markdown: blockText },
            ];
            changedContent = true;
          }
        } else if (noteMarkdown !== undefined && mode === 'replace' && !params.skipPersonalNoteSync) {
          const incomingTrimmed = String(noteMarkdown).trim();
          const nonTextBlocks = blocks.filter((b) => b.type !== 'text');
          const firstTextIdx = blocks.findIndex((b) => b.type === 'text');
          if (incomingTrimmed.length > 0) {
            if (firstTextIdx >= 0) {
              let replaced = false;
              blocks = blocks
                .filter((b) => {
                  if (b.type !== 'text') return true;
                  if (!replaced) {
                    replaced = true;
                    return true;
                  }
                  return false;
                })
                .map((b) => (b.type === 'text' ? { ...b, markdown: String(noteMarkdown) } : b));
            } else {
              blocks = [{ id: `blk_${uid().slice(0, 8)}`, type: 'text', markdown: String(noteMarkdown) }, ...nonTextBlocks];
            }
          } else {
            blocks = nonTextBlocks;
          }
          changedContent = true;
        }

        const nonBlankPages = countNonBlankHwPagesFromJson(pnRow.handwriting_doc_json);
        const nextPlain = changedContent
          ? blocks
              .map((b) => {
                if (b.type === 'heading') return String(b.text || '').trim();
                if (b.type === 'text') return String(b.markdown || '').trim();
                if (b.type === 'formula') return b.latex ? `$$${String(b.latex).trim()}$$` : '';
                if (b.type === 'code') return b.code ? `\`\`\`${String(b.language || '')}\n${String(b.code)}\n\`\`\`` : '';
                if (b.type === 'ai_quote') return String(b.markdown || '').trim();
                if (b.type === 'question_ref') return String(b.stemPreview || '').trim();
                return '';
              })
              .filter(Boolean)
              .join('\n\n')
          : String(pnRow.plain_text || '');
        const hasRichText = hasNonEmptyContentBlocksFromJson(JSON.stringify(blocks)) || nextPlain.trim().length > 0;
        const nextKind = nonBlankPages > 0 && hasRichText ? 'hybrid' : nonBlankPages > 0 ? 'handwriting' : 'text';

        if (changedContent || nextFav !== Number(pnRow.is_starred || 0)) {
          db.prepare(
            `UPDATE personal_notes
             SET content_blocks_json = ?, plain_text = ?, note_kind = ?, is_starred = ?,
                 revision = CASE WHEN ? = 1 THEN revision + 1 ELSE revision END,
                 updated_at = ?
             WHERE id = ? AND user_id = ?`
          ).run(
            JSON.stringify(blocks),
            nextPlain,
            nextKind,
            nextFav,
            changedContent ? 1 : 0,
            now,
            pnRow.id,
            userId
          );
        }
      }

      return { recordId, nextFav, nextNote, modeApplied };
    })
  );

  const { recordId, nextFav, nextNote, modeApplied } = txResult;
  const refreshed = getBookmarkForUser(userId, targetType, effectiveTargetId);

  return {
    ok: true,
    id: recordId,
    userId,
    courseId: effectiveCourseId,
    targetType,
    targetId: effectiveTargetId,
    isBookmarked: Boolean(nextFav),
    noteMarkdown: nextNote,
    hasNote: refreshed?.hasNote ?? nextNote.trim().length > 0,
    noteKind: refreshed?.noteKind ?? (nextNote.trim().length > 0 ? 'text' : null),
    personalNoteId: refreshed?.personalNoteId ?? null,
    personalNoteRevision: refreshed?.personalNoteRevision,
    nonBlankPageCount: refreshed?.nonBlankPageCount ?? 0,
    modeApplied,
    updatedAt: now,
  };
}

export interface PersonalNoteHubItem {
  id: string;
  courseId: string;
  courseName: string;
  targetType: BookmarkTargetType;
  targetId: string;
  isBookmarked: boolean;
  noteMarkdown: string;
  updatedAt: string;
  title: string;
  subtitle: string;
  questionType: string | null;
  chapterId: string | null;
  chapterTitle: string;
  kpIds: string[];
  kpNames: string[];
}

export interface PersonalNotesHubResponse {
  summary: {
    totalItems: number;
    totalNotes: number;
    totalBookmarked: number;
  };
  filters: {
    courses: Array<{ id: string; name: string }>;
    chapters: Array<{ id: string; courseId: string; title: string }>;
    kps: Array<{ id: string; courseId: string; name: string }>;
  };
  items: PersonalNoteHubItem[];
}

/**
 * Unified "My Notes & Bookmarks" hub query strictly isolated to `userId`.
 * Supports filtering by course, chapter, knowledge point, targetType, bookmarkedOnly, hasNoteOnly, and full-text keyword.
 */
export function listPersonalNotesHubForUser(
  userId: string,
  filters: {
    courseId?: string;
    chapterId?: string;
    kpId?: string;
    targetType?: 'all' | BookmarkTargetType;
    bookmarkedOnly?: boolean;
    hasNoteOnly?: boolean;
    keyword?: string;
  } = {}
): PersonalNotesHubResponse {
  const rows = db
    .prepare(`
      SELECT
        b.id,
        b.course_id,
        COALESCE(c.name, '未知课程') AS course_name,
        b.target_type,
        b.target_id,
        b.is_bookmarked,
        COALESCE(b.note_markdown, '') AS note_markdown,
        b.updated_at,
        q.stem AS q_stem,
        q.type AS q_type,
        q.chapter_id AS q_chapter_id,
        COALESCE(qch.title, '') AS q_chapter_title,
        q.knowledge_points_json AS q_kps_json,
        ch.title AS ch_title,
        kp.name AS kp_name,
        kp.chapter_id AS kp_chapter_id,
        COALESCE(kpch.title, '') AS kp_chapter_title
      FROM user_notes_bookmarks b
      LEFT JOIN courses c ON c.id = b.course_id
      LEFT JOIN questions q ON b.target_type = 'question' AND q.id = b.target_id
      LEFT JOIN chapters qch ON qch.id = q.chapter_id
      LEFT JOIN chapters ch ON b.target_type = 'chapter' AND ch.id = b.target_id
      LEFT JOIN knowledge_points kp ON b.target_type = 'kp' AND kp.id = b.target_id
      LEFT JOIN chapters kpch ON kpch.id = kp.chapter_id
      WHERE b.user_id = ?
        AND (b.is_bookmarked = 1 OR length(trim(COALESCE(b.note_markdown, ''))) > 0)
      ORDER BY b.updated_at DESC
    `)
    .all(userId) as Array<Record<string, unknown>>;

  // Batch load confirmed KP links for all question targets
  const questionIds = Array.from(
    new Set(rows.filter((r) => r.target_type === 'question').map((r) => String(r.target_id)))
  );
  const kpMapByQ = new Map<string, Array<{ id: string; name: string }>>();
  if (questionIds.length > 0) {
    for (let i = 0; i < questionIds.length; i += 400) {
      const slice = questionIds.slice(i, i + 400);
      const qkpRows = db
        .prepare(`
          SELECT qkp.question_id, kp.id AS kp_id, kp.name AS kp_name
          FROM question_knowledge_points qkp
          JOIN knowledge_points kp ON kp.id = qkp.kp_id
          WHERE qkp.question_id IN (${slice.map(() => '?').join(',')}) AND qkp.status = 'confirmed'
        `)
        .all(...slice) as Array<{ question_id: string; kp_id: string; kp_name: string }>;
      for (const lr of qkpRows) {
        const arr = kpMapByQ.get(lr.question_id) || [];
        arr.push({ id: lr.kp_id, name: lr.kp_name });
        kpMapByQ.set(lr.question_id, arr);
      }
    }
  }

  const allItems: PersonalNoteHubItem[] = rows.map((r) => {
    const tType = String(r.target_type) as BookmarkTargetType;
    const tId = String(r.target_id);
    const noteMarkdown = String(r.note_markdown || '');
    const isBookmarked = Boolean(r.is_bookmarked);

    let title = '';
    let subtitle = '';
    let chapterId: string | null = null;
    let chapterTitle = '';
    let kpIds: string[] = [];
    let kpNames: string[] = [];

    if (tType === 'question') {
      const stem = String(r.q_stem || '').replace(/\s+/g, ' ').trim();
      title = stem ? stem.slice(0, 110) + (stem.length > 110 ? '…' : '') : `题目 ${tId.slice(0, 8)}`;
      chapterId = r.q_chapter_id ? String(r.q_chapter_id) : null;
      chapterTitle = String(r.q_chapter_title || '');
      const linked = kpMapByQ.get(tId) || [];
      kpIds = linked.map((k) => k.id);
      kpNames = linked.length > 0 ? linked.map((k) => k.name) : safeJsonParse<string[]>(String(r.q_kps_json || '[]'), []);
      subtitle = chapterTitle || (kpNames[0] ? `考点：${kpNames[0]}` : '专项刷题题目');
    } else if (tType === 'chapter') {
      title = String(r.ch_title || `章节 ${tId.slice(0, 8)}`);
      chapterId = tId;
      chapterTitle = title;
      subtitle = '课本章节笔记';
    } else {
      title = String(r.kp_name || `知识点 ${tId.slice(0, 8)}`);
      chapterId = r.kp_chapter_id ? String(r.kp_chapter_id) : null;
      chapterTitle = String(r.kp_chapter_title || '');
      kpIds = [tId];
      kpNames = [title];
      subtitle = chapterTitle ? `知识点 · ${chapterTitle}` : '核心知识点笔记';
    }

    return {
      id: String(r.id),
      courseId: String(r.course_id),
      courseName: String(r.course_name || '未知课程'),
      targetType: tType,
      targetId: tId,
      isBookmarked,
      noteMarkdown,
      updatedAt: String(r.updated_at),
      title,
      subtitle,
      questionType: tType === 'question' && r.q_type ? String(r.q_type) : null,
      chapterId,
      chapterTitle,
      kpIds,
      kpNames,
    };
  });

  // Build available filter facets from user's actual notes + courses
  const courseMap = new Map<string, string>();
  const chapterMap = new Map<string, { id: string; courseId: string; title: string }>();
  const kpFacetMap = new Map<string, { id: string; courseId: string; name: string }>();

  for (const it of allItems) {
    courseMap.set(it.courseId, it.courseName);
    if (it.chapterId && it.chapterTitle) {
      chapterMap.set(it.chapterId, { id: it.chapterId, courseId: it.courseId, title: it.chapterTitle });
    }
    it.kpIds.forEach((kid, idx) => {
      if (it.kpNames[idx]) {
        kpFacetMap.set(kid, { id: kid, courseId: it.courseId, name: it.kpNames[idx] });
      }
    });
  }

  // Apply requested filters
  const kw = String(filters.keyword || '').trim().toLowerCase();
  const filtered = allItems.filter((it) => {
    if (filters.courseId && filters.courseId !== 'all' && it.courseId !== filters.courseId) return false;
    if (filters.chapterId && filters.chapterId !== 'all' && it.chapterId !== filters.chapterId) return false;
    if (filters.kpId && filters.kpId !== 'all' && !it.kpIds.includes(filters.kpId)) return false;
    if (filters.targetType && filters.targetType !== 'all' && it.targetType !== filters.targetType) return false;
    if (filters.bookmarkedOnly && !it.isBookmarked) return false;
    if (filters.hasNoteOnly && it.noteMarkdown.trim().length === 0) return false;
    if (kw) {
      const hay = `${it.title} ${it.noteMarkdown} ${it.courseName} ${it.chapterTitle} ${it.kpNames.join(' ')}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });

  return {
    summary: {
      totalItems: allItems.length,
      totalNotes: allItems.filter((x) => x.noteMarkdown.trim().length > 0).length,
      totalBookmarked: allItems.filter((x) => x.isBookmarked).length,
    },
    filters: {
      courses: Array.from(courseMap.entries()).map(([id, name]) => ({ id, name })),
      chapters: Array.from(chapterMap.values()),
      kps: Array.from(kpFacetMap.values()),
    },
    items: filtered,
  };
}

export function formatAiNoteHeader(label = 'AI 老师笔记'): string {
  return `**[${label} · ${getShanghaiDate()}]**`;
}
